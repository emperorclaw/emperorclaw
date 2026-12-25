/**
 * Global search (roadmap 11.5): one ranked full-text query over everything a
 * signed-in person may open, read through the SQL-only `search_vector`
 * columns of migration 0064.
 *
 * Access is decided in SQL, per type, with the same rules as the pages that
 * open each result:
 * - company: every row is filtered by the viewer's company;
 * - deleted/archived rows (deleted_at, archived threads, tasks of deleted
 *   projects) never match;
 * - restricted members (lib/member-scope.ts): projects, tasks and their notes
 *   follow the project's customer (and a task held by an agent outside the
 *   scope stays hidden, as in the palette); files follow memberRecordCondition;
 *   Knowledge & Rules notes follow memberMaySeeResource; agents and customers
 *   their allow-lists; a message only when every agent on it is in scope;
 * - files: another person's private upload only for owners/admins
 *   (lib/artifact-visibility.ts);
 * - private direct chats (lib/direct-chat-mode.ts userMayUseThread): only the
 *   owner's own; an orphaned one belongs to nobody;
 * - agent pair threads (lib/groups.ts isAgentPairThread): owners/admins only,
 *   as in GET /api/chat.
 * Unknown thread types are never searched (fail closed).
 */

import { and, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { collections, records } from "@/db/schema";
import { ownRowsCondition } from "@/lib/records";
import { hiddenCollectionIds } from "@/lib/collection-access";
import { db } from "@/db";
import { directThreadLink } from "@/lib/direct-chat-mode";
import { AGENT_PAIR_DESCRIPTION } from "@/lib/groups";
import { areaIdHref } from "@/lib/area-links";
import { isRestrictedMember, type MemberScope } from "@/lib/member-scope";
import { agentsNotUsableBy } from "@/lib/agent-access-server";
import { humanArtifactCondition } from "@/lib/artifact-visibility-server";
import { recordSummaryText, type FieldDef, type RecordData } from "@/lib/record-schema";
import {
    buildTsQuery, encodeSearchCursor, HEADLINE_START, HEADLINE_STOP, parseHeadline, plainText, SEARCH_MAX_OFFSET,
    SEARCH_TYPES, SNIPPET_MAX, type SearchResponse, type SearchResult, type SearchType,
} from "@/lib/search-query";

export type SearchViewer = {
    companyId: string;
    userId: string;
    /** Owners/admins: may read agent pair threads. */
    isAdmin: boolean;
    /** null = unrestricted. */
    scope: MemberScope | null;
};

export type SearchOptions = {
    q: string;
    types?: readonly SearchType[];
    limit: number;
    offset?: number;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONFIG = sql.raw(`'emperor_search'::regconfig`);
/** Characters of a body handed to ts_headline (it re-parses the text per row). */
const HEADLINE_SOURCE_CHARS = 20_000;
const HEADLINE_OPTIONS = `StartSel=${HEADLINE_START}, StopSel=${HEADLINE_STOP}, MaxWords=28, MinWords=12, ShortWord=2, MaxFragments=2, FragmentDelimiter=" … "`;
/** The whole text with its matches marked (MaxFragments would override HighlightAll). */
const WHOLE_HEADLINE_OPTIONS = `StartSel=${HEADLINE_START}, StopSel=${HEADLINE_STOP}, HighlightAll=true`;

/** A uuid[] literal of the valid ids (an empty list matches nothing under ANY). */
function uuidArray(ids: readonly string[] | undefined): SQL {
    const valid = (ids ?? []).filter((id) => UUID_RE.test(id));
    return valid.length ? sql`ARRAY[${sql.join(valid.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[]` : sql`ARRAY[]::uuid[]`;
}

/** ts_rank (length-normalised) blended with recency: a month-old hit keeps ~75% of its weight. */
function score(vector: SQL, updatedAt: SQL): SQL {
    return sql`(ts_rank(${vector}, q.query, 1) * (0.6 + 0.4 * exp(-greatest(extract(epoch from (now() - ${updatedAt})), 0) / 2592000.0)))`;
}

type Branch = { type: SearchType; sql: SQL };

/** Every branch selects the same columns: type, id, title, body, context, a1..a3 (href parts), updated_at, score. */
function branches(viewer: SearchViewer, perBranch: number, limited: { hidden: ReadonlySet<string>; metadata: ReadonlySet<string> }, hiddenCollections: readonly string[] = [], ownRows?: SQL): Branch[] {
    const { companyId, userId, scope } = viewer;
    // Agents limited to other people (0.20): never their messages; their names
    // only for owners/admins (who see them as metadata).
    const unusable = uuidArray([...limited.hidden]);
    const unlisted = uuidArray([...limited.hidden].filter((id) => !(viewer.isAdmin && limited.metadata.has(id))));
    const agents = uuidArray(scope?.agentIds);
    const customers = uuidArray(scope?.customerIds);
    const grantedProjects = uuidArray(scope?.projectIds);
    const restricted = Boolean(scope);
    // Kept out of closed areas only (scope mode "locks"): every agent stays visible.
    const inAgents = (column: SQL) => isRestrictedMember(scope) ? sql`${column} = ANY(${agents})` : sql`TRUE`;
    const when = (condition: SQL) => (restricted ? sql`AND ${condition}` : sql``);
    // SQL twin of member-scope.memberMaySeeRecord: everything a record names must be visible.
    const filed = (project: SQL, area: SQL) => sql`((${project} IS NULL OR EXISTS (SELECT 1 FROM projects fp WHERE fp.id = ${project} AND (fp.customer_id = ANY(${customers}) OR fp.id = ANY(${grantedProjects}))))
        AND (${area} IS NULL OR ${area} = ANY(${customers}) OR EXISTS (SELECT 1 FROM projects fh WHERE fh.id = ${project} AND fh.customer_id = ${area} AND fh.id = ANY(${grantedProjects}))))`;
    const taskTitle = sql`coalesce(nullif(btrim(t.input_json->>'title'), ''), t.task_type)`;
    const taskInScope = when(sql`(p.customer_id = ANY(${customers}) OR p.id = ANY(${grantedProjects})) AND (t.assigned_agent_id IS NULL OR ${inAgents(sql`t.assigned_agent_id`)})`);
    const limit = sql`LIMIT ${perBranch}`;
    // Another person's private upload never matches (lib/artifact-visibility.ts).
    const fileVisible = humanArtifactCondition({ userId, role: viewer.isAdmin ? "admin" : "member" }, {
        id: sql`a.id`, visibility: sql`a.visibility`, createdByType: sql`a.created_by_type`, createdById: sql`a.created_by_id`,
    });

    return [
        {
            type: "task",
            sql: sql`(SELECT 'task'::text AS type, t.id::text AS id, ${taskTitle} AS title,
                    coalesce(t.input_json->>'description', '')
                        || CASE WHEN t.input_json->>'goal' IS DISTINCT FROM t.input_json->>'description' THEN ' ' || coalesce(t.input_json->>'goal', '') ELSE '' END
                        || ' ' || coalesce(t.input_json->>'brief', '') AS body,
                    p.goal AS context, t.project_id::text AS a1, t.id::text AS a2, NULL::text AS a3,
                    t.updated_at AS updated_at, ${score(sql`t.search_vector`, sql`t.updated_at`)} AS score
                FROM tasks t
                JOIN projects p ON p.id = t.project_id AND p.company_id = ${companyId}::uuid AND p.deleted_at IS NULL
                CROSS JOIN q
                WHERE t.company_id = ${companyId}::uuid AND t.deleted_at IS NULL AND t.search_vector @@ q.query ${taskInScope}
                ORDER BY score DESC ${limit})`,
        },
        {
            type: "task",
            sql: sql`(SELECT 'task'::text AS type, te.id::text AS id, 'Note on ' || ${taskTitle} AS title,
                    coalesce(te.payload_json->>'note', '') AS body,
                    p.goal AS context, t.project_id::text AS a1, t.id::text AS a2, NULL::text AS a3,
                    te.created_at AS updated_at, ${score(sql`te.search_vector`, sql`te.created_at`)} AS score
                FROM task_events te
                JOIN tasks t ON t.id = te.task_id AND t.company_id = ${companyId}::uuid AND t.deleted_at IS NULL
                JOIN projects p ON p.id = t.project_id AND p.company_id = ${companyId}::uuid AND p.deleted_at IS NULL
                CROSS JOIN q
                WHERE te.company_id = ${companyId}::uuid AND te.event_type IN ('task_note', 'task_handoff') AND te.search_vector @@ q.query ${taskInScope}
                ORDER BY score DESC ${limit})`,
        },
        {
            type: "message",
            sql: sql`(SELECT 'message'::text AS type, tm.id::text AS id,
                    CASE th.type
                        WHEN 'team' THEN 'Team chat'
                        WHEN 'direct' THEN coalesce(da.name, 'Direct chat')
                        ELSE coalesce(nullif(th.title, ''), 'Group chat')
                    END AS title,
                    tm.text AS body,
                    CASE
                        WHEN tm.sender_type = 'agent' THEN sa.name
                        WHEN tm.sender_type IN ('human', 'user') THEN coalesce(nullif(su.display_name, ''), 'A teammate')
                        ELSE NULL
                    END AS context,
                    th.type AS a1, th.id::text AS a2, th.direct_agent_id::text AS a3,
                    tm.created_at AS updated_at, ${score(sql`tm.search_vector`, sql`tm.created_at`)} AS score
                FROM thread_messages tm
                JOIN message_threads th ON th.id = tm.thread_id AND th.company_id = ${companyId}::uuid AND th.archived_at IS NULL
                LEFT JOIN agents da ON da.id = th.direct_agent_id
                LEFT JOIN agents sa ON tm.sender_type = 'agent' AND sa.id::text = tm.sender_id AND sa.company_id = ${companyId}::uuid
                LEFT JOIN users su ON tm.sender_type IN ('human', 'user') AND su.id::text = tm.sender_id
                CROSS JOIN q
                WHERE tm.company_id = ${companyId}::uuid AND tm.search_vector @@ q.query
                  AND (
                    th.type = 'team'
                    OR (th.type = 'direct' AND (NOT (th.is_private OR th.owner_user_id IS NOT NULL) OR th.owner_user_id = ${userId}::uuid))
                    OR (th.type = 'group' AND ${viewer.isAdmin ? sql`TRUE` : sql`NOT (th.description IS NOT DISTINCT FROM ${AGENT_PAIR_DESCRIPTION} AND th.created_by_type = 'system')`})
                  )
                  AND (th.direct_agent_id IS NULL OR NOT (th.direct_agent_id = ANY(${unusable})))
                  AND (tm.target_agent_id IS NULL OR NOT (tm.target_agent_id = ANY(${unusable})))
                  AND (tm.sender_type <> 'agent' OR NOT (tm.sender_id = ANY(${unusable}::text[])))
                  ${when(sql`(th.direct_agent_id IS NULL OR ${inAgents(sql`th.direct_agent_id`)})
                    AND (tm.target_agent_id IS NULL OR ${inAgents(sql`tm.target_agent_id`)})
                    AND (tm.sender_type <> 'agent' OR ${isRestrictedMember(scope) ? sql`tm.sender_id = ANY(${agents}::text[])` : sql`TRUE`})
                    AND (th.type = 'team' OR NOT EXISTS (
                        SELECT 1 FROM thread_participants tp
                        WHERE tp.thread_id = th.id AND tp.participant_type = 'agent'
                          AND (tp.participant_id IS NULL OR NOT (${inAgents(sql`tp.participant_id`)}))
                    ))`)}
                ORDER BY score DESC ${limit})`,
        },
        {
            type: "knowledge",
            sql: sql`(SELECT 'knowledge'::text AS type, sr.id::text AS id, coalesce(nullif(sr.display_name, ''), sr.name) AS title,
                    coalesce(sr.summary, '') || ' ' || sr.config_text AS body,
                    nullif(sr.path, '') AS context, NULL::text AS a1, NULL::text AS a2, NULL::text AS a3,
                    sr.updated_at AS updated_at, ${score(sql`sr.search_vector`, sql`sr.updated_at`)} AS score
                FROM scoped_resources sr
                CROSS JOIN q
                WHERE sr.company_id = ${companyId}::uuid AND sr.deleted_at IS NULL AND sr.search_vector @@ q.query
                  ${when(sql`coalesce(CASE sr.scope_type
                        WHEN 'customer' THEN sr.scope_id = ANY(${customers})
                        WHEN 'project' THEN EXISTS (SELECT 1 FROM projects sp WHERE sp.id = sr.scope_id AND sp.company_id = ${companyId}::uuid AND (sp.customer_id = ANY(${customers}) OR sp.id = ANY(${grantedProjects})))
                        WHEN 'agent' THEN ${inAgents(sql`sr.scope_id`)}
                        ELSE TRUE
                    END, FALSE)`)}
                ORDER BY score DESC ${limit})`,
        },
        {
            type: "file",
            sql: sql`(SELECT 'file'::text AS type, a.id::text AS id, coalesce(nullif(a.title, ''), nullif(a.original_filename, ''), nullif(a.path, ''), 'Untitled file') AS title,
                    coalesce(a.content_text, a.preview_text, a.path, '') AS body,
                    p.goal AS context, NULL::text AS a1, NULL::text AS a2, NULL::text AS a3,
                    a.updated_at AS updated_at, ${score(sql`a.search_vector`, sql`a.updated_at`)} AS score
                FROM artifacts a
                LEFT JOIN projects p ON p.id = a.project_id
                CROSS JOIN q
                WHERE a.company_id = ${companyId}::uuid AND a.deleted_at IS NULL AND a.search_vector @@ q.query
                  AND (a.project_id IS NULL OR p.deleted_at IS NULL)
                  ${fileVisible ? sql`AND ${fileVisible}` : sql``}
                  ${when(filed(sql`a.project_id`, sql`a.customer_id`))}
                ORDER BY score DESC ${limit})`,
        },
        {
            type: "project",
            sql: sql`(SELECT 'project'::text AS type, p.id::text AS id, p.goal AS title, p.goal AS body,
                    c.name AS context, NULL::text AS a1, NULL::text AS a2, NULL::text AS a3,
                    p.updated_at AS updated_at, ${score(sql`p.search_vector`, sql`p.updated_at`)} AS score
                FROM projects p
                LEFT JOIN customers c ON c.id = p.customer_id
                CROSS JOIN q
                WHERE p.company_id = ${companyId}::uuid AND p.deleted_at IS NULL AND p.search_vector @@ q.query
                  ${when(sql`(p.customer_id = ANY(${customers}) OR p.id = ANY(${grantedProjects}))`)}
                ORDER BY score DESC ${limit})`,
        },
        {
            type: "customer",
            sql: sql`(SELECT 'customer'::text AS type, c.id::text AS id, c.name AS title, c.name AS body,
                    NULL::text AS context, NULL::text AS a1, NULL::text AS a2, NULL::text AS a3,
                    c.created_at AS updated_at, ${score(sql`c.search_vector`, sql`c.created_at`)} AS score
                FROM customers c
                CROSS JOIN q
                WHERE c.company_id = ${companyId}::uuid AND c.deleted_at IS NULL AND c.search_vector @@ q.query
                  ${when(sql`c.id = ANY(${customers})`)}
                ORDER BY score DESC ${limit})`,
        },
        {
            type: "agent",
            sql: sql`(SELECT 'agent'::text AS type, ag.id::text AS id, ag.name AS title, coalesce(nullif(ag.role, ''), ag.name) AS body,
                    ag.role AS context, NULL::text AS a1, NULL::text AS a2, NULL::text AS a3,
                    coalesce(ag.last_seen_at, ag.created_at) AS updated_at, ${score(sql`ag.search_vector`, sql`coalesce(ag.last_seen_at, ag.created_at)`)} AS score
                FROM agents ag
                CROSS JOIN q
                WHERE ag.company_id = ${companyId}::uuid AND ag.deleted_at IS NULL AND ag.search_vector @@ q.query
                  AND NOT (ag.id = ANY(${unlisted}))
                  ${when(inAgents(sql`ag.id`))}
                ORDER BY score DESC ${limit})`,
        },
        {
            type: "record",
            sql: sql`(SELECT 'record'::text AS type, r.id::text AS id, coalesce(nullif(r.title, ''), 'Untitled') AS title,
                    ''::text AS body, -- filled by recordHeadlines
                    col.name AS context, col.key AS a1, NULL::text AS a2, NULL::text AS a3,
                    r.updated_at AS updated_at, ${score(sql`r.search_vector`, sql`r.updated_at`)} AS score
                FROM records r
                JOIN collections col ON col.id = r.collection_id AND col.company_id = ${companyId}::uuid AND col.archived_at IS NULL
                CROSS JOIN q
                WHERE r.company_id = ${companyId}::uuid AND r.archived_at IS NULL AND r.search_vector @@ q.query
                  AND NOT (col.id = ANY(${uuidArray(hiddenCollections)}))
                  ${ownRows ? sql`AND r.id IN (SELECT ${records.id} FROM ${records} WHERE ${records.companyId} = ${companyId}::uuid AND ${ownRows})` : sql``}
                  ${when(sql`coalesce(CASE col.scope_type
                        WHEN 'customer' THEN col.scope_id = ANY(${customers})
                        WHEN 'project' THEN EXISTS (SELECT 1 FROM projects sp WHERE sp.id = col.scope_id AND sp.company_id = ${companyId}::uuid AND (sp.customer_id = ANY(${customers}) OR sp.id = ANY(${grantedProjects})))
                        ELSE TRUE
                    END, FALSE)
                    AND ${filed(sql`r.project_id`, sql`r.customer_id`)}`)}
                ORDER BY score DESC ${limit})`,
        },
    ];
}

type Row = {
    type: SearchType;
    id: string;
    title: string | null;
    context: string | null;
    a1: string | null;
    a2: string | null;
    a3: string | null;
    updated_at: Date | string | null;
    headline: string | null;
};

/** Where a result opens (the same links the palette and pages already use). */
export function searchResultHref(row: Pick<Row, "type" | "id" | "a1" | "a2" | "a3">): string {
    switch (row.type) {
        case "task": return `/projects?project=${encodeURIComponent(row.a1 ?? "")}&task=${encodeURIComponent(row.a2 ?? row.id)}`;
        case "message":
            if (row.a1 === "direct" && row.a2) return directThreadLink(row.a2, row.a3);
            if (row.a1 === "group" && row.a2) return `/messages?group=${encodeURIComponent(row.a2)}`;
            return "/messages";
        case "knowledge": return `/resources?resource=${encodeURIComponent(row.id)}`;
        case "file": return `/artifacts/${encodeURIComponent(row.id)}`;
        case "project": return `/projects?project=${encodeURIComponent(row.id)}`;
        case "customer": return areaIdHref(row.id);
        case "agent": return `/agents?agent=${encodeURIComponent(row.id)}`;
        case "record": return `/collections/${encodeURIComponent(row.a1 ?? "")}?record=${encodeURIComponent(row.id)}`;
    }
}

function toIso(value: Date | string | null): string {
    if (value instanceof Date) return value.toISOString();
    if (typeof value === "string") {
        const date = new Date(value.includes("T") || value.endsWith("Z") ? value : `${value.replace(" ", "T")}Z`);
        return Number.isNaN(date.getTime()) ? value : date.toISOString();
    }
    return new Date(0).toISOString();
}

/**
 * Headlines for the record hits of a page, from their readable values rather
 * than the stored JSON. Only ids the search already allowed are passed in. A
 * short record is shown whole; a long one as the fragments around the match.
 */
async function recordHeadlines(companyId: string, ids: string[], tsQuery: string): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await db.select({ id: records.id, data: records.dataJson, fields: collections.fieldsJson, titleField: collections.titleField })
        .from(records).innerJoin(collections, eq(collections.id, records.collectionId))
        .where(and(eq(records.companyId, companyId), inArray(records.id, ids)));
    const bodies = rows.map((row) => ({
        id: row.id,
        body: recordSummaryText({ fields: row.fields as FieldDef[], titleField: row.titleField }, row.data as RecordData)
            .replaceAll(HEADLINE_START, "").replaceAll(HEADLINE_STOP, "").slice(0, HEADLINE_SOURCE_CHARS),
    })).filter((row) => row.body);
    if (bodies.length === 0) return new Map();
    const result = await db.execute(sql`
        SELECT b.id, ts_headline(${CONFIG}, b.body, to_tsquery(${CONFIG}, ${tsQuery}),
            CASE WHEN length(b.body) <= ${SNIPPET_MAX} THEN ${WHOLE_HEADLINE_OPTIONS} ELSE ${HEADLINE_OPTIONS} END) AS headline
        FROM jsonb_to_recordset(${JSON.stringify(bodies)}::jsonb) AS b(id text, body text)
    `);
    return new Map((result.rows as { id: string; headline: string }[]).map((row) => [row.id, row.headline]));
}

/**
 * Ranked results for one page. `nextCursor` is set when another page exists.
 * A query with nothing searchable (too short, only punctuation) returns no
 * results rather than an error.
 */
export async function searchCompany(viewer: SearchViewer, options: SearchOptions): Promise<SearchResponse> {
    const query = options.q.trim();
    const tsQuery = buildTsQuery(query);
    const types = new Set(options.types?.length ? options.types : SEARCH_TYPES);
    if (!tsQuery || types.size === 0) return { query, results: [], nextCursor: null };

    const offset = Math.min(Math.max(options.offset ?? 0, 0), SEARCH_MAX_OFFSET);
    const limit = Math.max(1, options.limit);
    // One extra row says whether another page exists.
    const take = limit + 1;
    const limited = await agentsNotUsableBy({ companyId: viewer.companyId, userId: viewer.userId, role: viewer.isAdmin ? "admin" : "member", scope: viewer.scope });
    // Collections with an access list this person is not on (lib/collection-access.ts) do not exist in search.
    const restricted = types.has("record")
        ? await db.select({ id: collections.id, accessJson: collections.accessJson }).from(collections)
            .where(and(eq(collections.companyId, viewer.companyId), isNotNull(collections.accessJson)))
        : [];
    const hiddenCollections = await hiddenCollectionIds(viewer.companyId, { kind: "member", userId: viewer.userId, role: viewer.isAdmin ? "admin" : "member" }, restricted);
    // "Own rows" lists: a person only finds their own.
    const ownRows = types.has("record") ? await ownRowsCondition(viewer.companyId, { kind: "member", userId: viewer.userId, role: viewer.isAdmin ? "admin" : "member" }) : undefined;
    const selected = branches(viewer, offset + take, limited, hiddenCollections, ownRows).filter((branch) => types.has(branch.type));

    const result = await db.execute(sql`
        WITH q AS (SELECT to_tsquery(${CONFIG}, ${tsQuery}) AS query),
        hits AS (${sql.join(selected.map((branch) => branch.sql), sql` UNION ALL `)}),
        page AS (SELECT * FROM hits ORDER BY score DESC, updated_at DESC, id LIMIT ${take} OFFSET ${offset})
        SELECT page.type, page.id, page.title, page.context, page.a1, page.a2, page.a3, page.updated_at,
            ts_headline(${CONFIG}, left(translate(coalesce(page.body, ''), chr(2) || chr(3), ''), ${HEADLINE_SOURCE_CHARS}), q.query, ${HEADLINE_OPTIONS}) AS headline
        FROM page CROSS JOIN q
        ORDER BY page.score DESC, page.updated_at DESC, page.id
    `);
    const rows = result.rows as unknown as Row[];
    const pageRows = rows.slice(0, limit);
    const recordText = await recordHeadlines(viewer.companyId, pageRows.filter((row) => row.type === "record").map((row) => row.id), tsQuery);
    const results: SearchResult[] = pageRows.map((row) => {
        const { snippet, highlights } = parseHeadline(row.type === "record" ? recordText.get(row.id) : row.headline);
        return {
            type: row.type,
            id: row.id,
            title: plainText(row.title) || "Untitled",
            snippet,
            highlights,
            href: searchResultHref(row),
            context: row.context ? plainText(row.context, 100) || null : null,
            updatedAt: toIso(row.updated_at),
        };
    });
    const hasMore = rows.length > limit && offset + limit < SEARCH_MAX_OFFSET;
    return { query, results, nextCursor: hasMore ? encodeSearchCursor(offset + limit) : null };
}
