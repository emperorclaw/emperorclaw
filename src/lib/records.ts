// Typed records (openspec/changes/typed-records): collections and their
// records, for every caller (MCP tools, REST routes, the app, packs).
//
// Access follows views and knowledge notes, decided here and nowhere else:
//   • a collection's scope (company / customer / project) is the ceiling: one
//     outside the caller's scope reads exactly like one that does not exist;
//   • a record filed under a customer or project (records.customer_id /
//     project_id, set from a field marked `scopes`) is visible only to callers
//     who can see that customer or project. A record with neither is
//     company-wide, like team chat and company knowledge (mcpMayUseRecord).
// People: viewers read, members write records, owners/admins define
// collections. Agents: the MCP action-policy gate decides per tool; moving a
// record into a stage marked "needs approval" also asks (record_gated_stage).

import { and, asc, count, desc, eq, inArray, isNull, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { buildTsQuery } from "@/lib/search-query";
import { collectionAccessChecker, namedChecker, ownRowsPerson, parseCollectionAccess, storedCollectionAccess, type AccessPrincipal, type CollectionAccess } from "@/lib/collection-access";
import {
    agents, artifacts, collections, companyMembers, customers, messageThreads, projects, recordEvents, recordLinks, records, scopedResources, tasks, users,
} from "@/db/schema";
import { recordAudit, type AuditActor } from "@/lib/audit";
import { broadcastMcpEvent } from "@/lib/pubsub";
import { mcpMayUseCustomer, mcpMayUseProject, mcpMayUseRecord, mcpMayUseResource, mcpMayUseTask, mcpMayWriteResourceScope, mcpRecordCondition, type McpAgentAccess } from "@/lib/mcp-access";
import { decideMcpWriter, type McpWriteChannel } from "@/lib/mcp-write-actor";
import { getScopedCustomerIds, isRestrictedMember, memberMaySeeCustomer, memberMaySeeProjectId, memberMaySeeRecord, memberRecordCondition, type MemberScope, memberVisibleProjectIds } from "@/lib/member-scope";
import type { Role } from "@/lib/role-matrix";
import { splitProjectTitle } from "@/lib/project-title";
import {
    COLLECTION_MAX_PER_COMPANY, deriveColumns, parseCollectionInput, planSchemaChange, relationTargets, stageOption, validateRecordData,
    type CollectionInput, type CollectionScopeType, type FieldDef, type RecordData,
} from "@/lib/record-schema";
import {
    clampLimit, compileOrder, compileSummary, compileWhere, decodeCursor, encodeCursor, fieldIds, holdsIds, RecordQueryError, searchText, sortSpecs, type NameMatches, type QueryCollection, type SortRanks,
} from "@/lib/record-query";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const RECORDS_BULK_MAX = 100;
export const RECORD_EVENTS_SHOWN = 20;
export const RECORD_NOTE_MAX_CHARS = 4_000;
export const LINK_TARGET_TYPES = ["record", "task", "project", "customer", "artifact", "knowledge_note", "thread"] as const;
export type LinkTargetType = (typeof LINK_TARGET_TYPES)[number];

// ─── Errors ──────────────────────────────────────────────────────────────────

/** Missing and out of scope read the same (ids are not an existence oracle). */
export class RecordNotFoundError extends Error {
    constructor(what: "Collection" | "Record" = "Record") {
        super(`${what} not found`);
        this.name = "RecordNotFoundError";
    }
}

/** Refused for who is asking: 403 (role), 409 (limit, stale version, option in use). */
export class RecordRefusedError extends Error {
    constructor(message: string, readonly status: 403 | 409 = 403, readonly details?: Record<string, unknown>) {
        super(message);
        this.name = "RecordRefusedError";
    }
}

/** Something the caller can fix. */
export class RecordInputError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RecordInputError";
    }
}

export function recordErrorStatus(error: unknown): number {
    if (error instanceof RecordNotFoundError) return 404;
    if (error instanceof RecordRefusedError) return error.status;
    if (error instanceof RecordInputError || error instanceof RecordQueryError) return 400;
    return 500;
}

// ─── Callers ─────────────────────────────────────────────────────────────────

export type RecordCaller =
    | { kind: "agent"; access: McpAgentAccess; actor: AuditActor; channel: McpWriteChannel; tokenId: string | null }
    | { kind: "member"; userId: string; scope: MemberScope | null; role: Role };

export function memberRecordCaller(ctx: { userId: string; scope: MemberScope | null; role: Role }): RecordCaller {
    return { kind: "member", userId: ctx.userId, scope: ctx.scope, role: ctx.role };
}

function isAdminRole(role: Role): boolean {
    return role === "owner" || role === "admin" || role === "instance_admin";
}

function actorOf(caller: RecordCaller): AuditActor {
    return caller.kind === "agent" ? caller.actor : { type: "human", id: caller.userId };
}

/** created_by / updated_by columns: agent, human or system. */
function stampOf(caller: RecordCaller): { type: string; id: string | null } {
    const actor = actorOf(caller);
    return { type: actor.type, id: actor.id && UUID_RE.test(actor.id) ? actor.id : null };
}

/** Every write says who made it (lib/mcp-write-actor.ts); a viewer never writes. */
function assertMayWrite(caller: RecordCaller): void {
    if (caller.kind === "member") {
        if (caller.role === "viewer") throw new RecordRefusedError("Viewers can read records but not change them");
        return;
    }
    const writer = decideMcpWriter({
        channel: caller.channel,
        actingAgentId: caller.access.agentId,
        tokenCreatorUserId: caller.actor.type === "human" ? caller.actor.id : null,
    });
    if (writer.kind === "refused") throw new RecordInputError(writer.error);
}

function assertMayDefine(caller: RecordCaller): void {
    assertMayWrite(caller);
    if (caller.kind === "member" && !isAdminRole(caller.role)) throw new RecordRefusedError("Only owners and admins can create or change collections");
}

/** The default owner of what this caller creates. */
function defaultOwner(caller: RecordCaller): { ownerType: "user" | "agent"; ownerId: string } {
    if (caller.kind === "member") return { ownerType: "user", ownerId: caller.userId };
    if (caller.access.agentId) return { ownerType: "agent", ownerId: caller.access.agentId };
    if (caller.actor.type === "human" && caller.actor.id) return { ownerType: "user", ownerId: caller.actor.id };
    throw new RecordInputError("Say who owns this record: owner {type: \"agent\"|\"user\", id}");
}

// ─── Collections ─────────────────────────────────────────────────────────────

type CollectionRow = typeof collections.$inferSelect;

export type Collection = {
    id: string;
    key: string;
    name: string;
    pluralName: string;
    description: string;
    icon: string | null;
    fields: FieldDef[];
    titleField: string;
    stageField: string | null;
    scopeType: CollectionScopeType;
    scopeId: string | null;
    packKey: string | null;
    packVersion: number | null;
    /** The menu group chosen for it; null = its pack's group, else Other. */
    category: string | null;
    /** null = everyone its scope allows; else owners/admins plus these (lib/collection-access.ts). */
    access: CollectionAccess | null;
    version: number;
    archived: boolean;
    createdAt: string;
    updatedAt: string;
};

function toCollection(row: CollectionRow): Collection {
    return {
        id: row.id,
        key: row.key,
        name: row.name,
        pluralName: row.pluralName,
        description: row.description,
        icon: row.icon,
        fields: Array.isArray(row.fieldsJson) ? row.fieldsJson as FieldDef[] : [],
        titleField: row.titleField,
        stageField: row.stageField,
        scopeType: row.scopeType as CollectionScopeType,
        scopeId: row.scopeId,
        packKey: row.packKey,
        packVersion: row.packVersion,
        category: row.category,
        access: storedCollectionAccess(row.accessJson),
        version: row.version,
        archived: Boolean(row.archivedAt),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
    };
}

/** Who is asking, for the collection access lists. */
export function accessPrincipalOf(caller: RecordCaller): AccessPrincipal {
    if (caller.kind === "member") return { kind: "member", userId: caller.userId, role: caller.role };
    if (caller.access.agentId) return { kind: "agent", agentId: caller.access.agentId };
    if (caller.actor.type === "human" && caller.actor.id) return { kind: "operator", userId: caller.actor.id };
    return { kind: "system" };
}

/** The caller's collection ceiling as a per-row check: its customer/project scope, then the collection's access list. */
async function collectionScopeChecker(companyId: string, caller: RecordCaller): Promise<(row: { scopeType: string; scopeId: string | null; accessJson: unknown }) => boolean> {
    const may = await collectionAccessChecker(companyId, accessPrincipalOf(caller));
    if (caller.kind === "agent") return (row) => mcpMayUseResource(caller.access, { ...row, name: "" }) && may(row.accessJson);
    const scope = caller.scope;
    if (!scope) return (row) => may(row.accessJson);
    const customerIds = new Set(getScopedCustomerIds(scope) ?? []);
    const projectIds = (await memberVisibleProjectIds(companyId, scope)) ?? new Set<string>();
    return (row) => (row.scopeType === "company"
        || (row.scopeType === "customer" && Boolean(row.scopeId) && customerIds.has(row.scopeId!))
        || (row.scopeType === "project" && Boolean(row.scopeId) && projectIds.has(row.scopeId!)))
        && may(row.accessJson);
}

/** SQL twin of the record-scope rule plus "own rows" lists (undefined = no filter). */
async function recordCondition(companyId: string, caller: RecordCaller): Promise<SQL | undefined> {
    const filed = caller.kind === "agent"
        ? mcpRecordCondition(caller.access, { projectId: records.projectId, customerId: records.customerId })
        : memberRecordCondition(caller.scope, { projectId: records.projectId, customerId: records.customerId });
    return and(filed, await ownRowsCondition(companyId, accessPrincipalOf(caller)));
}

/** The rows of "own rows" lists this person may see, for any query over `records` (undefined = no limit). */
export async function ownRowsCondition(companyId: string, principal: AccessPrincipal): Promise<SQL | undefined> {
    const userId = await ownRowsPerson(companyId, principal);
    if (!userId) return undefined;
    const lists = await db.select({ id: collections.id, accessJson: collections.accessJson, fieldsJson: collections.fieldsJson }).from(collections)
        .where(and(eq(collections.companyId, companyId), sql`${collections.accessJson}->>'own' = 'true'`));
    if (lists.length === 0) return undefined;
    const named = await namedChecker(companyId, principal);
    return and(...lists.filter((list) => !named(list.accessJson)).map((list) => {
        const people = (Array.isArray(list.fieldsJson) ? list.fieldsJson as FieldDef[] : []).filter((f) => f.type === "person");
        const me = JSON.stringify({ type: "user", id: userId });
        return or(
            ne(records.collectionId, list.id),
            and(eq(records.ownerType, "user"), eq(records.ownerId, userId)),
            ...people.map((f) => sql`(${records.dataJson}->${f.key} @> ${me}::jsonb OR ${records.dataJson}->${f.key} @> ${`[${me}]`}::jsonb)`),
        );
    }));
}

/** Is this one row visible under the "own rows" rule? */
async function mayUseOwnRow(companyId: string, caller: RecordCaller, recordId: string): Promise<boolean> {
    const condition = await ownRowsCondition(companyId, accessPrincipalOf(caller));
    if (!condition) return true;
    return (await db.select({ id: records.id }).from(records).where(and(eq(records.id, recordId), condition)).limit(1)).length > 0;
}

/** May the caller see one record (by its scoping columns)? */
async function mayUseRecordScope(companyId: string, caller: RecordCaller, scope: { customerId: string | null; projectId: string | null }): Promise<boolean> {
    if (caller.kind === "agent") return mcpMayUseRecord(caller.access, scope);
    return memberMaySeeRecord(companyId, caller.scope, scope);
}

/** The collections the caller can see, with how many records they can see in each. */
export async function listCollections(companyId: string, caller: RecordCaller, options: { includeArchived?: boolean } = {}): Promise<(Collection & { recordCount: number })[]> {
    const rows = await db.select().from(collections)
        .where(and(eq(collections.companyId, companyId), options.includeArchived ? undefined : isNull(collections.archivedAt)))
        .orderBy(asc(collections.pluralName));
    const inScope = await collectionScopeChecker(companyId, caller);
    const visible = rows.filter(inScope);
    if (visible.length === 0) return [];
    const counts = await db.select({ collectionId: records.collectionId, n: count() }).from(records)
        .where(and(eq(records.companyId, companyId), inArray(records.collectionId, visible.map((r) => r.id)), isNull(records.archivedAt), await recordCondition(companyId, caller)))
        .groupBy(records.collectionId);
    const byId = new Map(counts.map((c) => [c.collectionId, Number(c.n)]));
    return visible.map((row) => ({ ...toCollection(row), recordCount: byId.get(row.id) ?? 0 }));
}

/** One collection by key or id, or RecordNotFoundError. */
/** The collections this person can open, for the menu: names and pack only, no counts. */
export async function listCollectionNames(companyId: string, caller: RecordCaller): Promise<{ key: string; pluralName: string; packKey: string | null; category: string | null }[]> {
    const rows = await db.select({
        key: collections.key, pluralName: collections.pluralName, packKey: collections.packKey, category: collections.category,
        scopeType: collections.scopeType, scopeId: collections.scopeId, accessJson: collections.accessJson,
    }).from(collections).where(and(eq(collections.companyId, companyId), isNull(collections.archivedAt))).orderBy(asc(collections.pluralName));
    if (rows.length === 0) return [];
    const inScope = await collectionScopeChecker(companyId, caller);
    return rows.filter(inScope).map(({ key, pluralName, packKey, category }) => ({ key, pluralName, packKey, category }));
}

/** Which of these keys belong to a collection that was removed (archived, with no live one using the key). */
export async function removedCollectionKeys(companyId: string, keys: string[]): Promise<Set<string>> {
    if (keys.length === 0) return new Set();
    const rows = await db.select({ key: collections.key, archivedAt: collections.archivedAt }).from(collections)
        .where(and(eq(collections.companyId, companyId), inArray(collections.key, [...new Set(keys)])));
    const live = new Set(rows.filter((r) => !r.archivedAt).map((r) => r.key));
    return new Set(rows.map((r) => r.key).filter((key) => !live.has(key)));
}

export async function getCollection(companyId: string, caller: RecordCaller, ref: string, options: { includeArchived?: boolean } = {}): Promise<Collection> {
    if (typeof ref !== "string" || !ref.trim()) throw new RecordNotFoundError("Collection");
    const value = ref.trim();
    const byId = UUID_RE.test(value);
    const [row] = await db.select().from(collections).where(and(
        eq(collections.companyId, companyId),
        byId ? eq(collections.id, value) : eq(collections.key, value),
        options.includeArchived || byId ? undefined : isNull(collections.archivedAt),
    )).orderBy(desc(collections.createdAt)).limit(1);
    if (!row || (row.archivedAt && !options.includeArchived)) throw new RecordNotFoundError("Collection");
    if (!(await collectionScopeChecker(companyId, caller))(row)) throw new RecordNotFoundError("Collection");
    return toCollection(row);
}

async function checkCollectionScope(companyId: string, caller: RecordCaller, input: CollectionInput): Promise<void> {
    if (input.scopeType === "company") return;
    const id = input.scopeId!;
    const exists = input.scopeType === "customer"
        ? (await db.select({ id: customers.id }).from(customers).where(and(eq(customers.companyId, companyId), eq(customers.id, id), isNull(customers.deletedAt))).limit(1)).length > 0
        : (await db.select({ id: projects.id }).from(projects).where(and(eq(projects.companyId, companyId), eq(projects.id, id), isNull(projects.deletedAt))).limit(1)).length > 0;
    const allowed = caller.kind === "agent"
        ? mcpMayWriteResourceScope(caller.access, input.scopeType, id)
        : input.scopeType === "customer" ? memberMaySeeCustomer(caller.scope, id) : await memberMaySeeProjectId(companyId, caller.scope, id);
    if (!exists || !allowed) throw new RecordInputError(`That ${input.scopeType} was not found or is outside your scope`);
}

export type DefineResult = { collection: Collection; created: boolean; changed: boolean };

/**
 * Create a collection, or change the one with this key (upsert: running a
 * pack twice is a no-op, FR-2). Changes follow planSchemaChange: a field left
 * out is hidden, never dropped; an option still in use cannot be removed.
 */
export async function defineCollection(
    companyId: string, caller: RecordCaller, raw: unknown,
    options: { pack?: { key: string; version: number } } = {},
): Promise<DefineResult> {
    assertMayDefine(caller);
    const parsed = parseCollectionInput(raw);
    if (!parsed.ok) throw new RecordInputError(parsed.error);
    const input = parsed.value;
    await checkCollectionScope(companyId, caller, input);
    const [existing] = await db.select().from(collections)
        .where(and(eq(collections.companyId, companyId), eq(collections.key, input.key), isNull(collections.archivedAt))).limit(1);
    // A field that already points to a list keeps pointing to it after that list is removed, so it works again when the list comes back.
    const pointsAlready = new Set((Array.isArray(existing?.fieldsJson) ? existing.fieldsJson as FieldDef[] : []).filter((f) => f.type === "record").map((f) => `${f.key}>${f.target}`));
    for (const f of input.fields) {
        if (f.type === "record" && f.target !== input.key && !pointsAlready.has(`${f.key}>${f.target}`)) {
            const [target] = await db.select({ id: collections.id }).from(collections)
                .where(and(eq(collections.companyId, companyId), eq(collections.key, f.target!), isNull(collections.archivedAt))).limit(1);
            if (!target) throw new RecordInputError(`${f.key}: there is no collection "${f.target}" to point to. Define it first.`);
        }
    }
    const stamp = stampOf(caller);

    if (!existing) {
        const [{ n }] = await db.select({ n: count() }).from(collections).where(and(eq(collections.companyId, companyId), isNull(collections.archivedAt)));
        if (Number(n) >= COLLECTION_MAX_PER_COMPANY) throw new RecordRefusedError(`A company can have at most ${COLLECTION_MAX_PER_COMPANY} collections; archive one first`, 409);
        const [row] = await db.insert(collections).values({
            companyId, key: input.key, name: input.name, pluralName: input.pluralName, description: input.description, icon: input.icon,
            fieldsJson: input.fields, titleField: input.titleField, stageField: input.stageField,
            scopeType: input.scopeType, scopeId: input.scopeId,
            packKey: options.pack?.key ?? null, packVersion: options.pack?.version ?? null, category: input.category ?? null,
            createdByType: stamp.type, createdById: stamp.id, updatedByType: stamp.type, updatedById: stamp.id,
        }).returning();
        const collection = toCollection(row);
        await recordAudit({ companyId, actor: actorOf(caller), action: "collection.created", target: { type: "collection", id: row.id }, after: auditCollection(collection) });
        void broadcastMcpEvent(companyId, { type: "collection_changed", collectionId: row.id });
        return { collection, created: true, changed: true };
    }

    if (!(await collectionScopeChecker(companyId, caller))(existing)) throw new RecordInputError(`A collection "${input.key}" already exists outside your scope; choose another key`);
    const before = toCollection(existing);
    if (before.scopeType !== input.scopeType || before.scopeId !== input.scopeId) {
        throw new RecordInputError(`${input.key} is filed under ${before.scopeType}${before.scopeId ? ` ${before.scopeId}` : ""}; its scope cannot change`);
    }
    const plan = planSchemaChange(before.fields, input.fields);
    if (!plan.ok) throw new RecordInputError(plan.error);
    for (const removed of plan.value.removedOptions) {
        const [{ n }] = await db.select({ n: count() }).from(records).where(and(
            eq(records.collectionId, existing.id), isNull(records.archivedAt),
            or(sql`${records.dataJson}->>${removed.field} = ${removed.option}`, sql`${records.dataJson}->${removed.field} @> ${JSON.stringify([removed.option])}::jsonb`),
        ));
        if (Number(n) > 0) {
            throw new RecordRefusedError(`${n} ${Number(n) === 1 ? before.name.toLowerCase() : before.pluralName.toLowerCase()} use "${removed.option}" in ${removed.field}; change them first or keep the option`, 409, { field: removed.field, option: removed.option, count: Number(n) });
        }
    }
    const titleChanged = before.titleField !== input.titleField;
    const stageChanged = before.stageField !== input.stageField;
    const metaChanged = before.name !== input.name || before.pluralName !== input.pluralName || before.description !== input.description || before.icon !== input.icon
        || (input.category !== undefined && before.category !== input.category)
        || (options.pack && (before.packKey !== options.pack.key || (before.packVersion ?? 0) < options.pack.version));
    const changed = plan.value.changed || titleChanged || stageChanged || Boolean(metaChanged);
    if (!changed) return { collection: before, created: false, changed: false };

    const [row] = await db.update(collections).set({
        name: input.name, pluralName: input.pluralName, description: input.description, icon: input.icon,
        fieldsJson: plan.value.fields, titleField: input.titleField, stageField: input.stageField,
        packKey: options.pack?.key ?? existing.packKey, packVersion: options.pack ? Math.max(options.pack.version, existing.packVersion ?? 0) : existing.packVersion,
        ...(input.category === undefined ? {} : { category: input.category }),
        version: sql`${collections.version} + 1`, updatedByType: stamp.type, updatedById: stamp.id, updatedAt: new Date(),
    }).where(eq(collections.id, existing.id)).returning();
    // Title or stage now come from another field: copy the new values out.
    if (titleChanged || stageChanged) {
        await db.execute(sql`UPDATE records SET
            title = COALESCE(left(data_json->>${input.titleField}, 300), ''),
            stage = ${input.stageField ? sql`data_json->>${input.stageField}` : sql`NULL`}
            WHERE collection_id = ${existing.id}`);
    }
    const collection = toCollection(row);
    await recordAudit({ companyId, actor: actorOf(caller), action: "collection.updated", target: { type: "collection", id: row.id }, before: auditCollection(before), after: auditCollection(collection) });
    void broadcastMcpEvent(companyId, { type: "collection_changed", collectionId: row.id });
    return { collection, created: false, changed: true };
}

function auditCollection(c: Collection) {
    return { key: c.key, name: c.name, scopeType: c.scopeType, scopeId: c.scopeId, version: c.version, fieldCount: c.fields.length, archived: c.archived, packKey: c.packKey, packVersion: c.packVersion };
}

export async function setCollectionArchived(companyId: string, caller: RecordCaller, ref: string, archived: boolean): Promise<Collection> {
    assertMayDefine(caller);
    const collection = await getCollection(companyId, caller, ref, { includeArchived: true });
    if (collection.archived === archived) return collection;
    if (!archived) {
        const [clash] = await db.select({ id: collections.id }).from(collections)
            .where(and(eq(collections.companyId, companyId), eq(collections.key, collection.key), isNull(collections.archivedAt))).limit(1);
        if (clash) throw new RecordRefusedError(`Another collection already uses the key "${collection.key}"`, 409);
    }
    const [row] = await db.update(collections).set({ archivedAt: archived ? new Date() : null, updatedAt: new Date() }).where(eq(collections.id, collection.id)).returning();
    await recordAudit({ companyId, actor: actorOf(caller), action: archived ? "collection.archived" : "collection.restored", target: { type: "collection", id: row.id }, after: { key: row.key, archived } });
    void broadcastMcpEvent(companyId, { type: "collection_changed", collectionId: row.id });
    return toCollection(row);
}

// ─── Records: reading ────────────────────────────────────────────────────────

type RecordRow = typeof records.$inferSelect;

export type RecordOwner = { type: "user" | "agent"; id: string | null; name: string | null };

export type RecordView = {
    id: string;
    collection: string;
    title: string;
    stage: string | null;
    data: RecordData;
    customerId: string | null;
    projectId: string | null;
    owner: RecordOwner;
    version: number;
    archived: boolean;
    createdAt: string;
    updatedAt: string;
};

type NameMaps = { users: Map<string, string>; agents: Map<string, string> };

async function nameMaps(companyId: string, userIds: string[], agentIds: string[]): Promise<NameMaps> {
    const uids = [...new Set(userIds.filter((id) => UUID_RE.test(id)))];
    const aids = [...new Set(agentIds.filter((id) => UUID_RE.test(id)))];
    const [u, a] = await Promise.all([
        uids.length ? db.select({ id: users.id, name: users.displayName, email: users.email }).from(users).where(inArray(users.id, uids)) : [],
        aids.length ? db.select({ id: agents.id, name: agents.name }).from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.id, aids))) : [],
    ]);
    return {
        users: new Map(u.map((r) => [r.id, r.name || r.email.split("@")[0]])),
        agents: new Map(a.map((r) => [r.id, r.name])),
    };
}

function toRecordView(row: RecordRow, collectionKey: string, names: NameMaps): RecordView {
    const ownerType = row.ownerType === "agent" ? "agent" : "user";
    const name = row.ownerId ? (ownerType === "agent" ? names.agents.get(row.ownerId) : names.users.get(row.ownerId)) ?? null : null;
    return {
        id: row.id,
        collection: collectionKey,
        title: row.title,
        stage: row.stage,
        data: (row.dataJson ?? {}) as RecordData,
        customerId: row.customerId,
        projectId: row.projectId,
        owner: { type: ownerType, id: row.ownerId, name },
        version: row.version,
        archived: Boolean(row.archivedAt),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
    };
}

async function viewsOf(companyId: string, rows: RecordRow[], collectionKey: string): Promise<RecordView[]> {
    const names = await nameMaps(companyId,
        rows.filter((r) => r.ownerType === "user" && r.ownerId).map((r) => r.ownerId!),
        rows.filter((r) => r.ownerType === "agent" && r.ownerId).map((r) => r.ownerId!));
    return rows.map((r) => toRecordView(r, collectionKey, names));
}

function queryCollection(c: Collection): QueryCollection {
    return { key: c.key, fields: c.fields, titleField: c.titleField, stageField: c.stageField };
}

/**
 * The names behind an id field ("owner" or a customer, project, record or
 * person field) in the rows `condition` selects, so lists sort and search by
 * what people read. Only names the caller may see: a hidden one is left out.
 */
async function namesHeld(companyId: string, caller: RecordCaller, collection: Collection, key: string, condition: SQL | undefined): Promise<Map<string, string>> {
    const field = collection.fields.find((f) => f.key === key);
    let ids: string[];
    if (key === "owner" && !field) {
        ids = (await db.selectDistinct({ id: records.ownerId }).from(records).where(condition)).flatMap((r) => (r.id ? [r.id] : []));
    } else {
        const held = fieldIds(key);
        const result = await db.execute(sql`SELECT DISTINCT ${held.id} AS id FROM ${records} CROSS JOIN LATERAL ${held.from} WHERE ${condition}`);
        ids = ((result as unknown as { rows: { id: string | null }[] }).rows ?? []).flatMap((r) => (r.id ? [r.id] : []));
    }
    if (ids.length === 0) return new Map();
    if (!field || field.type === "person") {
        const names = await nameMaps(companyId, ids, ids);
        return new Map([...names.users, ...names.agents]);
    }
    const labels = await linkLabels(companyId, caller, ids.map((id) => ({ type: field.type, id })));
    return new Map(ids.flatMap((id) => {
        const label = labels.get(`${field.type}:${id}`);
        return label ? [[id, label] as const] : [];
    }));
}

/** Which owners and linked customers, projects, records and people have a name matching the search. */
async function searchMatches(companyId: string, caller: RecordCaller, collection: Collection, search: unknown, condition: SQL | undefined): Promise<NameMatches> {
    const text = searchText(search).toLowerCase();
    if (!text) return {};
    const keys = ["owner", ...collection.fields.filter((f) => !f.hidden && holdsIds(f) && f.key !== "owner").map((f) => f.key)];
    return Object.fromEntries(await Promise.all(keys.map(async (key) => {
        const names = await namesHeld(companyId, caller, collection, key, condition);
        return [key, [...names].filter(([, name]) => name.toLowerCase().includes(text)).map(([id]) => id)] as const;
    })));
}

/** The alphabetical position of the names behind each sorted id field. */
async function sortRanks(companyId: string, caller: RecordCaller, collection: Collection, sort: unknown, condition: SQL | undefined): Promise<SortRanks> {
    const ranks: SortRanks = {};
    for (const { field: key } of sortSpecs(sort).filter(Boolean)) {
        const field = collection.fields.find((f) => f.key === key);
        if (field ? !holdsIds(field) || field.multiple : key !== "owner") continue;
        const names = await namesHeld(companyId, caller, collection, key, condition);
        const order = [...new Set(names.values())].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base", numeric: true }));
        const position = new Map(order.map((name, i) => [name, i]));
        ranks[key] = Object.fromEntries([...names].map(([id, name]) => [id, position.get(name)!]));
    }
    return ranks;
}

export type ListRecordsInput = {
    collection: string;
    where?: unknown;
    search?: unknown;
    sort?: unknown;
    limit?: unknown;
    cursor?: unknown;
    includeArchived?: boolean;
};

export async function listRecords(companyId: string, caller: RecordCaller, input: ListRecordsInput): Promise<{ collection: Collection; records: RecordView[]; nextCursor: string | null; total: number }> {
    const collection = await getCollection(companyId, caller, input.collection);
    const qc = queryCollection(collection);
    const limit = clampLimit(input.limit);
    const offset = decodeCursor(input.cursor);
    const base = and(
        eq(records.companyId, companyId),
        eq(records.collectionId, collection.id),
        input.includeArchived ? undefined : isNull(records.archivedAt),
        await recordCondition(companyId, caller),
        compileWhere(qc, input.where),
    );
    const [matches, ranks] = await Promise.all([
        searchMatches(companyId, caller, collection, input.search, base),
        sortRanks(companyId, caller, collection, input.sort, base),
    ]);
    const condition = and(base, compileWhere(qc, undefined, input.search, matches));
    const [rows, [{ n }]] = await Promise.all([
        db.select().from(records).where(condition).orderBy(compileOrder(qc, input.sort, ranks)).limit(limit + 1).offset(offset),
        db.select({ n: count() }).from(records).where(condition),
    ]);
    const page = rows.slice(0, limit);
    return {
        collection,
        records: await viewsOf(companyId, page, collection.key),
        nextCursor: rows.length > limit ? encodeCursor(offset + limit) : null,
        total: Number(n),
    };
}

export type SummaryRow = { group: string | null; currency: string | null; values: Record<string, number | null> };

export async function summarizeRecords(companyId: string, caller: RecordCaller, input: { collection: string; where?: unknown; search?: unknown; groupBy?: unknown; measures?: unknown }): Promise<{ collection: Collection; groupBy: string | null; measures: string[]; rows: SummaryRow[] }> {
    const collection = await getCollection(companyId, caller, input.collection);
    const qc = queryCollection(collection);
    const plan = compileSummary(qc, input.groupBy, input.measures);
    const base = and(
        eq(records.companyId, companyId),
        eq(records.collectionId, collection.id),
        isNull(records.archivedAt),
        await recordCondition(companyId, caller),
        compileWhere(qc, input.where),
    );
    const where = and(base, compileWhere(qc, undefined, input.search, await searchMatches(companyId, caller, collection, input.search, base)));
    const query = sql`SELECT ${plan.select} FROM ${records} WHERE ${where}${plan.groupBy ? sql` GROUP BY ${plan.groupBy} ORDER BY 1 NULLS LAST` : sql``} LIMIT 500`;
    const result = await db.execute(query);
    const raw = (result as unknown as { rows: Record<string, unknown>[] }).rows ?? [];
    const groupField = plan.groupField ? collection.fields.find((f) => f.key === plan.groupField) : undefined;
    // Stage/select groups come back in the order of their options, not alphabetically.
    const order = groupField?.options?.map((o) => o.value) ?? [];
    const rows: SummaryRow[] = raw.map((r) => ({
        group: r.g === null || r.g === undefined ? null : String(r.g),
        currency: typeof r.cur === "string" ? r.cur : null,
        values: Object.fromEntries(plan.measures.map((m, i) => [m.label, r[`m${i}`] === null || r[`m${i}`] === undefined ? null : Number(r[`m${i}`])])),
    }));
    if (order.length) rows.sort((a, b) => (order.indexOf(a.group ?? "") + 1 || 999) - (order.indexOf(b.group ?? "") + 1 || 999));
    return { collection, groupBy: plan.groupField ? `${plan.groupField}${plan.groupIsMonth ? ":month" : ""}` : null, measures: plan.measures.map((m) => m.label), rows };
}

export type RecordEventView = { id: string; kind: string; actor: { type: string; id: string | null; name: string | null }; diff: unknown; note: string | null; createdAt: string };
export type RecordLinkView = { id: string; targetType: string; targetId: string; relation: string; label: string | null };

async function loadVisibleRecord(companyId: string, caller: RecordCaller, recordId: string, options: { includeArchived?: boolean } = {}): Promise<{ row: RecordRow; collection: Collection }> {
    if (typeof recordId !== "string" || !UUID_RE.test(recordId)) throw new RecordNotFoundError();
    const [row] = await db.select().from(records).where(and(eq(records.companyId, companyId), eq(records.id, recordId))).limit(1);
    if (!row || (row.archivedAt && !options.includeArchived)) throw new RecordNotFoundError();
    let collection: Collection;
    try {
        collection = await getCollection(companyId, caller, row.collectionId, { includeArchived: true });
    } catch {
        throw new RecordNotFoundError();
    }
    if (!(await mayUseRecordScope(companyId, caller, row)) || !(await mayUseOwnRow(companyId, caller, row.id))) throw new RecordNotFoundError();
    return { row, collection };
}

export async function getRecord(companyId: string, caller: RecordCaller, recordId: string): Promise<{ record: RecordView; collection: Collection; links: RecordLinkView[]; backlinks: RecordLinkView[]; events: RecordEventView[] }> {
    const { row, collection } = await loadVisibleRecord(companyId, caller, recordId, { includeArchived: true });
    const [linkRows, backRows, eventRows] = await Promise.all([
        db.select().from(recordLinks).where(and(eq(recordLinks.companyId, companyId), eq(recordLinks.recordId, row.id))).orderBy(asc(recordLinks.createdAt)).limit(200),
        db.select().from(recordLinks).where(and(eq(recordLinks.companyId, companyId), eq(recordLinks.targetType, "record"), eq(recordLinks.targetId, row.id))).limit(200),
        db.select().from(recordEvents).where(and(eq(recordEvents.companyId, companyId), eq(recordEvents.recordId, row.id))).orderBy(desc(recordEvents.createdAt)).limit(RECORD_EVENTS_SHOWN),
    ]);
    const labels = await linkLabels(companyId, caller, [...linkRows.map((l) => ({ type: l.targetType, id: l.targetId })), ...backRows.map((l) => ({ type: "record", id: l.recordId }))]);
    const names = await nameMaps(companyId,
        [...eventRows.filter((e) => e.actorType === "human" && e.actorId).map((e) => e.actorId!), ...(row.ownerType === "user" && row.ownerId ? [row.ownerId] : [])],
        [...eventRows.filter((e) => e.actorType === "agent" && e.actorId).map((e) => e.actorId!), ...(row.ownerType === "agent" && row.ownerId ? [row.ownerId] : [])]);
    const visible = (l: { label: string | null | undefined }) => l.label !== undefined;
    const linkedTasks = linkRows.filter((l) => l.targetType === "task").map((l) => l.targetId);
    const taskStates = new Map(linkedTasks.length ? (await db.select({ id: tasks.id, state: tasks.state }).from(tasks).where(and(eq(tasks.companyId, companyId), inArray(tasks.id, linkedTasks)))).map((task) => [task.id, task.state]) : []);
    return {
        record: toRecordView(row, collection.key, names),
        collection,
        links: linkRows.map((l) => ({ id: l.id, targetType: l.targetType, targetId: l.targetId, relation: l.relation, label: labels.get(`${l.targetType}:${l.targetId}`), ...(l.targetType === "task" ? { state: taskStates.get(l.targetId) ?? null } : {}) })).filter(visible) as RecordLinkView[],
        backlinks: backRows.map((l) => ({ id: l.id, targetType: "record", targetId: l.recordId, relation: l.relation, label: labels.get(`record:${l.recordId}`) })).filter(visible) as RecordLinkView[],
        events: eventRows.map((e) => ({
            id: e.id, kind: e.kind,
            actor: { type: e.actorType, id: e.actorId, name: e.actorId ? (e.actorType === "agent" ? names.agents.get(e.actorId) : names.users.get(e.actorId)) ?? null : null },
            diff: e.diffJson, note: e.noteText, createdAt: e.createdAt.toISOString(),
        })),
    };
}

/**
 * Labels for link targets the caller may see. A target that is gone or out of
 * scope maps to `undefined` and is left out of what the caller is shown.
 */
async function linkLabels(companyId: string, caller: RecordCaller, refs: { type: string; id: string }[]): Promise<Map<string, string | null | undefined>> {
    const out = new Map<string, string | null | undefined>();
    const ids = (type: string) => [...new Set(refs.filter((r) => r.type === type && UUID_RE.test(r.id)).map((r) => r.id))];
    const recordIds = ids("record");
    if (recordIds.length) {
        const rows = await db.select({ id: records.id, title: records.title, customerId: records.customerId, projectId: records.projectId, collectionId: records.collectionId })
            .from(records).where(and(eq(records.companyId, companyId), inArray(records.id, recordIds), isNull(records.archivedAt), await ownRowsCondition(companyId, accessPrincipalOf(caller))));
        const colRows = await db.select().from(collections).where(and(eq(collections.companyId, companyId), inArray(collections.id, [...new Set(rows.map((r) => r.collectionId))])));
        const inScope = await collectionScopeChecker(companyId, caller);
        const okCols = new Set(colRows.filter(inScope).map((c) => c.id));
        for (const r of rows) if (okCols.has(r.collectionId) && await mayUseRecordScope(companyId, caller, r)) out.set(`record:${r.id}`, r.title);
    }
    const customerIds = ids("customer");
    if (customerIds.length) {
        const rows = await db.select({ id: customers.id, name: customers.name }).from(customers).where(and(eq(customers.companyId, companyId), inArray(customers.id, customerIds), isNull(customers.deletedAt)));
        for (const r of rows) if (await mayUseRecordScope(companyId, caller, { customerId: r.id, projectId: null })) out.set(`customer:${r.id}`, r.name);
    }
    const projectIds = ids("project");
    if (projectIds.length) {
        const rows = await db.select({ id: projects.id, goal: projects.goal }).from(projects).where(and(eq(projects.companyId, companyId), inArray(projects.id, projectIds), isNull(projects.deletedAt)));
        for (const r of rows) if (await mayUseRecordScope(companyId, caller, { customerId: null, projectId: r.id })) out.set(`project:${r.id}`, r.goal.split("\n")[0].slice(0, 120));
    }
    const taskIds = ids("task");
    if (taskIds.length) {
        const rows = await db.select({ id: tasks.id, inputJson: tasks.inputJson, taskType: tasks.taskType, projectId: tasks.projectId }).from(tasks).where(and(eq(tasks.companyId, companyId), inArray(tasks.id, taskIds)));
        for (const r of rows) {
            const input = r.inputJson && typeof r.inputJson === "object" ? r.inputJson as Record<string, unknown> : {};
            const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : r.taskType;
            if (await mayUseRecordScope(companyId, caller, { customerId: null, projectId: r.projectId })) out.set(`task:${r.id}`, title);
        }
    }
    const artifactIds = ids("artifact");
    if (artifactIds.length) {
        const rows = await db.select({ id: artifacts.id, title: artifacts.title, path: artifacts.path, projectId: artifacts.projectId, customerId: artifacts.customerId })
            .from(artifacts).where(and(eq(artifacts.companyId, companyId), inArray(artifacts.id, artifactIds)));
        for (const r of rows) if (await mayUseRecordScope(companyId, caller, r)) out.set(`artifact:${r.id}`, r.title || r.path || null);
    }
    const noteIds = ids("knowledge_note");
    if (noteIds.length) {
        const rows = await db.select({ id: scopedResources.id, name: scopedResources.name, displayName: scopedResources.displayName, scopeType: scopedResources.scopeType, scopeId: scopedResources.scopeId })
            .from(scopedResources).where(and(eq(scopedResources.companyId, companyId), inArray(scopedResources.id, noteIds), isNull(scopedResources.deletedAt)));
        for (const r of rows) {
            const ok = caller.kind === "agent" ? mcpMayUseResource(caller.access, r) : r.scopeType === "company" || r.scopeType === "agent" || await mayUseRecordScope(companyId, caller, { customerId: r.scopeType === "customer" ? r.scopeId : null, projectId: r.scopeType === "project" ? r.scopeId : null });
            if (ok) out.set(`knowledge_note:${r.id}`, r.displayName || r.name);
        }
    }
    const threadIds = ids("thread");
    if (threadIds.length) {
        const rows = await db.select({ id: messageThreads.id, title: messageThreads.title }).from(messageThreads).where(and(eq(messageThreads.companyId, companyId), inArray(messageThreads.id, threadIds)));
        // A thread is only labelled, never opened from here; its own page checks access.
        for (const r of rows) out.set(`thread:${r.id}`, r.title ?? "Chat");
    }
    return out;
}

// ─── Records: writing ────────────────────────────────────────────────────────

type OwnerInput = { type?: unknown; id?: unknown } | null | undefined;

async function resolveOwner(companyId: string, caller: RecordCaller, raw: OwnerInput): Promise<{ ownerType: "user" | "agent"; ownerId: string }> {
    if (!raw) return defaultOwner(caller);
    const type = raw.type === "agent" || raw.type === "user" ? raw.type : null;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!type || !UUID_RE.test(id)) throw new RecordInputError("owner must be {type: \"agent\"|\"user\", id}");
    if (type === "agent") {
        const [a] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, id), isNull(agents.deletedAt))).limit(1);
        if (!a) throw new RecordInputError("owner: no such agent in this company");
        if (caller.kind === "agent" && caller.access.allowedAgentIds && !caller.access.allowedAgentIds.has(id)) throw new RecordInputError("owner: that agent is outside your scope");
    } else {
        const { companyMembers } = await import("@/db/schema");
        const [m] = await db.select({ id: companyMembers.userId }).from(companyMembers).where(and(eq(companyMembers.companyId, companyId), eq(companyMembers.userId, id))).limit(1);
        if (!m) throw new RecordInputError("owner: no such person in this company");
    }
    return { ownerType: type, ownerId: id };
}

/** Relation fields must point at things that exist here and that the caller may use. */
async function checkRelationValues(companyId: string, caller: RecordCaller, collection: Collection, data: RecordData, keys: string[]): Promise<void> {
    for (const target of relationTargets(collection.fields.filter((f) => keys.includes(f.key)), data)) {
        const field = collection.fields.find((f) => f.key === target.field)!;
        if (target.targetType === "customer") {
            const rows = await db.select({ id: customers.id }).from(customers).where(and(eq(customers.companyId, companyId), inArray(customers.id, target.ids), isNull(customers.deletedAt)));
            for (const id of target.ids) {
                const allowed = caller.kind === "agent" ? mcpMayUseCustomer(caller.access, id) : memberMaySeeCustomer(caller.scope, id);
                if (!rows.some((r) => r.id === id) || !allowed) throw new RecordInputError(`${field.key}: customer ${id} was not found or is outside your scope`);
            }
        } else if (target.targetType === "project") {
            const rows = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.companyId, companyId), inArray(projects.id, target.ids), isNull(projects.deletedAt)));
            for (const id of target.ids) {
                const allowed = caller.kind === "agent" ? mcpMayUseProject(caller.access, id) : await memberMaySeeProjectId(companyId, caller.scope, id);
                if (!rows.some((r) => r.id === id) || !allowed) throw new RecordInputError(`${field.key}: project ${id} was not found or is outside your scope`);
            }
        } else {
            const [targetCollection] = await db.select({ id: collections.id }).from(collections)
                .where(and(eq(collections.companyId, companyId), eq(collections.key, field.target!), isNull(collections.archivedAt))).limit(1);
            if (!targetCollection) throw new RecordInputError(`${field.key}: the collection "${field.target}" no longer exists`);
            const rows = await db.select({ id: records.id, customerId: records.customerId, projectId: records.projectId }).from(records)
                .where(and(eq(records.companyId, companyId), eq(records.collectionId, targetCollection.id), inArray(records.id, target.ids), isNull(records.archivedAt), await ownRowsCondition(companyId, accessPrincipalOf(caller))));
            for (const id of target.ids) {
                const row = rows.find((r) => r.id === id);
                if (!row || !(await mayUseRecordScope(companyId, caller, row))) throw new RecordInputError(`${field.key}: ${field.target} ${id} was not found or is outside your scope`);
            }
        }
    }
}

/** A record may only be filed under a customer/project the caller may use. */
async function assertMayFile(companyId: string, caller: RecordCaller, collection: Collection, scope: { customerId: string | null; projectId: string | null }): Promise<void> {
    if (!(await mayUseRecordScope(companyId, caller, scope))) throw new RecordInputError("That customer or project is outside your scope");
    if (caller.kind === "member" && isRestrictedMember(caller.scope) && !scope.customerId && !scope.projectId && !collection.access?.own) {
        // A restricted member cannot create company-wide rows they then could not be stopped from sharing.
        throw new RecordInputError("Choose one of your customers or projects for this record");
    }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Keep record_links in step with relation field values (FR: reverse lookups). */
async function syncRelationLinks(tx: Tx, companyId: string, collection: Collection, recordId: string, data: RecordData, keys: string[], stamp: { type: string; id: string | null }): Promise<void> {
    const fields = collection.fields.filter((f) => keys.includes(f.key) && (f.type === "record" || f.type === "customer" || f.type === "project"));
    for (const f of fields) {
        await tx.delete(recordLinks).where(and(eq(recordLinks.recordId, recordId), eq(recordLinks.relation, `field:${f.key}`)));
    }
    const targets = relationTargets(fields, data);
    const rows = targets.flatMap((t) => t.ids.map((id) => ({
        companyId, recordId, targetType: t.targetType, targetId: id, relation: `field:${t.field}`, createdByType: stamp.type, createdById: stamp.id,
    })));
    if (rows.length) await tx.insert(recordLinks).values(rows).onConflictDoNothing();
}

export type LinkInput = { targetType: string; targetId: string; relation?: string };

async function checkLinkTarget(companyId: string, caller: RecordCaller, link: LinkInput): Promise<{ targetType: LinkTargetType; targetId: string; relation: string }> {
    if (!link || typeof link !== "object") throw new RecordInputError("Each link is {targetType, targetId, relation?}");
    const targetType = link.targetType as LinkTargetType;
    if (!(LINK_TARGET_TYPES as readonly string[]).includes(targetType)) throw new RecordInputError(`link targetType must be one of: ${LINK_TARGET_TYPES.join(", ")}`);
    if (typeof link.targetId !== "string" || !UUID_RE.test(link.targetId)) throw new RecordInputError("link targetId must be an id");
    const relation = typeof link.relation === "string" ? link.relation.trim().slice(0, 40) : "";
    if (relation.startsWith("field:")) throw new RecordInputError("relations starting with field: are kept in step with fields; set the field instead");
    if (targetType === "task" && caller.kind === "agent" && !(await mcpMayUseTask(companyId, caller.access, link.targetId))) throw new RecordInputError("That task was not found or is outside your scope");
    const labels = await linkLabels(companyId, caller, [{ type: targetType, id: link.targetId }]);
    if (!labels.has(`${targetType}:${link.targetId}`)) throw new RecordInputError(`That ${targetType.replace("_", " ")} was not found or is outside your scope`);
    return { targetType, targetId: link.targetId.toLowerCase(), relation };
}

/**
 * In an "own rows" list (holidays, expenses, invoices) people ask and someone
 * else decides: a person who sees only their own rows cannot move one into a
 * stage that needs approval. Owners, admins and people named on the list can.
 */
async function assertMayDecideStage(companyId: string, caller: RecordCaller, collection: Collection, stage: string | null) {
    const option = stageOption(collection, stage);
    if (caller.kind !== "member" || !option?.requiresApproval || !collection.access?.own) return;
    const named = await namedChecker(companyId, accessPrincipalOf(caller));
    if (!named(collection.access)) throw new RecordRefusedError(`Only an owner, an admin or someone named on this list can set "${option.label}"`);
}

export type CreateRecordInput = { data: unknown; owner?: OwnerInput; links?: LinkInput[] };

/** Create 1-100 records, all or nothing (FR-9). */
export async function createRecords(companyId: string, caller: RecordCaller, collectionRef: string, items: CreateRecordInput[]): Promise<RecordView[]> {
    assertMayWrite(caller);
    if (!Array.isArray(items) || items.length === 0) throw new RecordInputError("Give at least one record");
    if (items.length > RECORDS_BULK_MAX) throw new RecordInputError(`At most ${RECORDS_BULK_MAX} records per call`);
    const collection = await getCollection(companyId, caller, collectionRef);
    const stamp = stampOf(caller);
    const prepared: { data: RecordData; owner: { ownerType: "user" | "agent"; ownerId: string }; cols: ReturnType<typeof deriveColumns>; links: Awaited<ReturnType<typeof checkLinkTarget>>[]; gated: boolean }[] = [];
    for (const [i, item] of items.entries()) {
        const where = items.length > 1 ? `records[${i}]: ` : "";
        const check = validateRecordData(collection.fields, item?.data, { mode: "create" });
        if (!check.ok) throw new RecordInputError(where + check.errors.join("; "));
        const cols = deriveColumns(collection, check.data);
        try {
            await checkRelationValues(companyId, caller, collection, check.data, Object.keys(check.data));
            await assertMayFile(companyId, caller, collection, cols);
            await assertMayDecideStage(companyId, caller, collection, cols.stage);
        } catch (e) {
            throw e instanceof RecordInputError ? new RecordInputError(where + e.message) : e;
        }
        const owner = await resolveOwner(companyId, caller, item?.owner);
        const links = [];
        for (const l of item?.links ?? []) links.push(await checkLinkTarget(companyId, caller, l));
        const gated = caller.kind === "agent" && Boolean(stageOption(collection, cols.stage)?.requiresApproval);
        if (gated) throw new RecordInputError(`${where}an agent cannot create a ${collection.name.toLowerCase()} directly in stage "${cols.stage}" (it needs approval). Create it in an earlier stage, then move it.`);
        prepared.push({ data: check.data, owner, cols, links, gated });
    }
    const created = await db.transaction(async (tx) => {
        const rows: RecordRow[] = [];
        for (const p of prepared) {
            const [row] = await tx.insert(records).values({
                companyId, collectionId: collection.id, title: p.cols.title, stage: p.cols.stage, dataJson: p.data,
                customerId: p.cols.customerId, projectId: p.cols.projectId, ownerType: p.owner.ownerType, ownerId: p.owner.ownerId,
                createdByType: stamp.type, createdById: stamp.id, updatedByType: stamp.type, updatedById: stamp.id,
            }).returning();
            await tx.insert(recordEvents).values({ companyId, recordId: row.id, kind: "created", actorType: stamp.type, actorId: stamp.id, diffJson: { version: 1 } });
            await syncRelationLinks(tx, companyId, collection, row.id, p.data, Object.keys(p.data), stamp);
            if (p.links.length) {
                await tx.insert(recordLinks).values(p.links.map((l) => ({ companyId, recordId: row.id, ...l, createdByType: stamp.type, createdById: stamp.id }))).onConflictDoNothing();
            }
            rows.push(row);
        }
        return rows;
    });
    const views = await viewsOf(companyId, created, collection.key);
    for (const v of views) {
        await recordAudit({ companyId, actor: actorOf(caller), action: "record.created", target: { type: "record", id: v.id }, after: auditRecord(collection, v) });
        await afterRecordChange(companyId, caller, collection, { kind: "created", record: v, changedKeys: Object.keys(v.data) });
    }
    return views;
}

function auditRecord(collection: Collection, v: Pick<RecordView, "title" | "stage" | "owner" | "customerId" | "projectId" | "version" | "archived">) {
    return { title: v.title, collectionKey: collection.key, stage: v.stage, ownerType: v.owner.type, ownerId: v.owner.id, customerId: v.customerId, projectId: v.projectId, version: v.version, archived: v.archived };
}

export type UpdateRecordInput = {
    id: string;
    data?: unknown;
    owner?: OwnerInput;
    /** The version the caller last read. A field changed since then to another value is a conflict (FR-7). */
    version?: unknown;
    note?: unknown;
    links?: { add?: LinkInput[]; remove?: LinkInput[] };
};

export type PendingStage = { status: "approval_pending" | "refused" | "off"; stage: string; approvalId: string | null; message: string };

/**
 * Patch a record. Only the keys given change. A stage marked "needs approval"
 * is applied for people at once; for agents it goes through the
 * record_gated_stage action permission (default ask): the other changes are
 * saved, the stage waits, and once approved the same call goes through.
 */
/**
 * A record in a locked stage (an approved timesheet, a signed contract) keeps
 * its values, owner and links, and is not archived. Notes are still allowed.
 * The only way out is an owner or admin moving its stage, and nothing else in
 * the same change, so a reopen is always its own entry on the history.
 */
function assertMayChangeLocked(
    caller: RecordCaller, collection: Collection, stage: string | null,
    change: { changedKeys?: string[]; ownerChanged?: boolean; linksChanged?: boolean; archiving?: boolean },
) {
    if (!collection.stageField || !stage) return;
    const option = stageOption(collection, stage);
    if (!option?.locked) return;
    const changedKeys = change.changedKeys ?? [];
    if (!changedKeys.length && !change.ownerChanged && !change.linksChanged && !change.archiving) return;
    const admin = caller.kind === "member" && isAdminRole(caller.role);
    const reopening = admin && !change.archiving && !change.ownerChanged && !change.linksChanged
        && changedKeys.length === 1 && changedKeys[0] === collection.stageField;
    if (reopening) return;
    const what = `This ${collection.name.toLowerCase()} is locked at "${option.label}"`;
    throw new RecordRefusedError(admin
        ? `${what}. To change it, first move it back to an earlier stage on its own, then make the change.`
        : `${what}: it cannot be changed or archived. You can add a note. Ask an owner or admin to reopen it if it needs a change.`, 409, { lockedStage: option.value });
}

export async function updateRecord(companyId: string, caller: RecordCaller, input: UpdateRecordInput): Promise<{ record: RecordView; changedKeys: string[]; pendingStage: PendingStage | null; unchanged: boolean }> {
    assertMayWrite(caller);
    const { row, collection } = await loadVisibleRecord(companyId, caller, input.id);
    const current = (row.dataJson ?? {}) as RecordData;
    const hasData = input.data !== undefined && input.data !== null;
    const check = hasData ? validateRecordData(collection.fields, input.data, { mode: "patch", current }) : { ok: true as const, data: current, changedKeys: [] as string[] };
    if (!check.ok) throw new RecordInputError(check.errors.join("; "));

    // Stale version: refuse only when a field being set was changed since by someone else to another value.
    if (input.version !== undefined && input.version !== null) {
        const v = Number(input.version);
        if (!Number.isInteger(v) || v < 1) throw new RecordInputError("version must be the record's version number");
        if (v < row.version && check.changedKeys.length) {
            const since = await db.select({ diff: recordEvents.diffJson }).from(recordEvents).where(and(
                eq(recordEvents.recordId, row.id), isNotNull(recordEvents.diffJson),
                sql`(${recordEvents.diffJson}->>'version')::int > ${v}`,
            ));
            const changedSince = new Set(since.flatMap((e) => Object.keys(((e.diff as { changes?: Record<string, unknown> })?.changes) ?? {})));
            const conflicts = check.changedKeys.filter((k) => changedSince.has(k));
            if (conflicts.length) {
                throw new RecordRefusedError(`This record changed since version ${v} (now ${row.version}): ${conflicts.join(", ")} ${conflicts.length === 1 ? "was" : "were"} changed by someone else. Read it again (get_record) and retry.`, 409, { currentVersion: row.version, changedFields: conflicts });
            }
        }
    }

    let data = check.data;
    let changedKeys = check.changedKeys;
    let pendingStage: PendingStage | null = null;
    const fromStage = row.stage;
    const nextCols = deriveColumns(collection, data);
    if (nextCols.stage !== fromStage) await assertMayDecideStage(companyId, caller, collection, nextCols.stage);
    if (collection.stageField && nextCols.stage !== fromStage && caller.kind === "agent" && stageOption(collection, nextCols.stage)?.requiresApproval) {
        const { enforceActionPolicy } = await import("@/lib/action-policy-server");
        const decision = await enforceActionPolicy({
            companyId, agentId: caller.access.agentId, tokenId: caller.tokenId, actionKey: "record_gated_stage",
            args: { recordId: row.id, record: row.title, collection: collection.name, from: fromStage ?? "", stage: nextCols.stage },
        });
        if (decision.outcome !== "allowed") {
            pendingStage = {
                status: decision.outcome === "pending" ? "approval_pending" : decision.outcome,
                stage: nextCols.stage!, approvalId: "approvalId" in decision ? decision.approvalId : null, message: decision.message,
            };
            data = { ...data };
            if (fromStage) data[collection.stageField] = fromStage;
            else delete data[collection.stageField];
            changedKeys = changedKeys.filter((k) => k !== collection.stageField);
        }
    }
    const cols = deriveColumns(collection, data);
    if (changedKeys.length) {
        await checkRelationValues(companyId, caller, collection, data, changedKeys);
        if (cols.customerId !== row.customerId || cols.projectId !== row.projectId) await assertMayFile(companyId, caller, collection, cols);
    }
    const owner = input.owner ? await resolveOwner(companyId, caller, input.owner) : null;
    const ownerChanged = Boolean(owner && (owner.ownerId !== row.ownerId || owner.ownerType !== row.ownerType));
    const note = typeof input.note === "string" ? input.note.trim().slice(0, RECORD_NOTE_MAX_CHARS) : "";
    const adds: Awaited<ReturnType<typeof checkLinkTarget>>[] = [];
    for (const l of input.links?.add ?? []) adds.push(await checkLinkTarget(companyId, caller, l));
    const removes = (input.links?.remove ?? []).filter((l) => l && typeof l.targetId === "string" && UUID_RE.test(l.targetId));

    assertMayChangeLocked(caller, collection, fromStage, { changedKeys, ownerChanged, linksChanged: adds.length > 0 || removes.length > 0 });

    const stamp = stampOf(caller);
    const nothing = !changedKeys.length && !ownerChanged && !note && !adds.length && !removes.length;
    if (nothing) {
        if (pendingStage) await logPendingStage(companyId, row.id, stamp, pendingStage);
        const [view] = await viewsOf(companyId, [row], collection.key);
        return { record: view, changedKeys: [], pendingStage, unchanged: true };
    }

    const fieldsChanged = changedKeys.length > 0 || ownerChanged;
    const updated = await db.transaction(async (tx) => {
        let next = row;
        if (fieldsChanged) {
            const [r] = await tx.update(records).set({
                dataJson: data, title: cols.title, stage: cols.stage, customerId: cols.customerId, projectId: cols.projectId,
                ...(owner ? { ownerType: owner.ownerType, ownerId: owner.ownerId } : {}),
                version: sql`${records.version} + 1`, updatedByType: stamp.type, updatedById: stamp.id, updatedAt: new Date(),
            }).where(eq(records.id, row.id)).returning();
            next = r;
            const changes = Object.fromEntries(changedKeys.map((k) => [k, { from: current[k] ?? null, to: data[k] ?? null }]));
            if (ownerChanged) Object.assign(changes, { owner: { from: { type: row.ownerType, id: row.ownerId }, to: { type: owner!.ownerType, id: owner!.ownerId } } });
            const stageMoved = collection.stageField && changedKeys.includes(collection.stageField);
            await tx.insert(recordEvents).values({
                companyId, recordId: row.id, kind: stageMoved ? "stage_changed" : "updated", actorType: stamp.type, actorId: stamp.id,
                diffJson: { version: r.version, changes, ...(stageMoved ? { from: fromStage, to: cols.stage } : {}) },
            });
            await syncRelationLinks(tx, companyId, collection, row.id, data, changedKeys, stamp);
        }
        if (note) await tx.insert(recordEvents).values({ companyId, recordId: row.id, kind: "note", actorType: stamp.type, actorId: stamp.id, noteText: note });
        for (const l of adds) {
            const inserted = await tx.insert(recordLinks).values({ companyId, recordId: row.id, ...l, createdByType: stamp.type, createdById: stamp.id }).onConflictDoNothing().returning({ id: recordLinks.id });
            if (inserted.length) await tx.insert(recordEvents).values({ companyId, recordId: row.id, kind: "linked", actorType: stamp.type, actorId: stamp.id, diffJson: l });
        }
        for (const l of removes) {
            const gone = await tx.delete(recordLinks).where(and(
                eq(recordLinks.recordId, row.id), eq(recordLinks.targetType, String(l.targetType)), eq(recordLinks.targetId, l.targetId.toLowerCase()),
                eq(recordLinks.relation, typeof l.relation === "string" ? l.relation.trim() : ""),
            )).returning({ id: recordLinks.id });
            if (gone.length) await tx.insert(recordEvents).values({ companyId, recordId: row.id, kind: "unlinked", actorType: stamp.type, actorId: stamp.id, diffJson: { targetType: l.targetType, targetId: l.targetId } });
        }
        if (!fieldsChanged) await tx.update(records).set({ updatedAt: new Date() }).where(eq(records.id, row.id));
        return next;
    });
    if (pendingStage) await logPendingStage(companyId, row.id, stamp, pendingStage);
    const [view] = await viewsOf(companyId, [{ ...updated, updatedAt: new Date() }], collection.key);
    if (fieldsChanged) {
        await recordAudit({
            companyId, actor: actorOf(caller), action: "record.updated", target: { type: "record", id: row.id },
            after: { ...auditRecord(collection, view), fromStage: changedKeys.includes(collection.stageField ?? "") ? fromStage : undefined, changedFields: changedKeys.length },
        });
    }
    await afterRecordChange(companyId, caller, collection, {
        kind: fieldsChanged ? "updated" : "touched", record: view, changedKeys,
        fromStage: collection.stageField && changedKeys.includes(collection.stageField) ? fromStage : undefined,
    });
    return { record: view, changedKeys, pendingStage, unchanged: false };
}

async function logPendingStage(companyId: string, recordId: string, stamp: { type: string; id: string | null }, pending: PendingStage): Promise<void> {
    // One timeline line per new ask; repeating a pending call adds nothing.
    if (pending.status !== "approval_pending" || !pending.approvalId) return;
    const [seen] = await db.select({ id: recordEvents.id }).from(recordEvents)
        .where(and(eq(recordEvents.recordId, recordId), eq(recordEvents.kind, "approval"), sql`${recordEvents.diffJson}->>'approvalId' = ${pending.approvalId}`)).limit(1);
    if (seen) return;
    await db.insert(recordEvents).values({ companyId, recordId, kind: "approval", actorType: stamp.type, actorId: stamp.id, diffJson: { approvalId: pending.approvalId, stage: pending.stage }, noteText: `Asked to move it to ${pending.stage}` });
}

export async function setRecordArchived(companyId: string, caller: RecordCaller, recordId: string, archived: boolean): Promise<RecordView> {
    assertMayWrite(caller);
    const { row, collection } = await loadVisibleRecord(companyId, caller, recordId, { includeArchived: true });
    if (Boolean(row.archivedAt) === archived) return (await viewsOf(companyId, [row], collection.key))[0];
    if (archived) assertMayChangeLocked(caller, collection, row.stage, { archiving: true });
    const stamp = stampOf(caller);
    const [next] = await db.transaction(async (tx) => {
        const r = await tx.update(records).set({ archivedAt: archived ? new Date() : null, updatedAt: new Date(), updatedByType: stamp.type, updatedById: stamp.id }).where(eq(records.id, row.id)).returning();
        await tx.insert(recordEvents).values({ companyId, recordId: row.id, kind: archived ? "archived" : "restored", actorType: stamp.type, actorId: stamp.id });
        return r;
    });
    const [view] = await viewsOf(companyId, [next], collection.key);
    await recordAudit({ companyId, actor: actorOf(caller), action: archived ? "record.archived" : "record.restored", target: { type: "record", id: row.id }, after: auditRecord(collection, view) });
    await afterRecordChange(companyId, caller, collection, { kind: archived ? "archived" : "restored", record: view, changedKeys: [] });
    return view;
}

// ─── After a change: realtime + automations ─────────────────────────────────

type ChangeKind = "created" | "updated" | "touched" | "archived" | "restored";

async function afterRecordChange(companyId: string, caller: RecordCaller, collection: Collection, change: { kind: ChangeKind; record: RecordView; changedKeys: string[]; fromStage?: string | null }): Promise<void> {
    // Ids only: every open page refetches through its own access checks.
    void broadcastMcpEvent(companyId, { type: "record_changed", collectionId: collection.id, recordId: change.record.id });
    if (change.kind === "touched" || change.kind === "restored") return;
    const { dispatchRecordEvent } = await import("@/lib/record-events");
    const events = [];
    if (change.kind === "created") events.push({ event: "record.created" as const });
    if (change.kind === "archived") events.push({ event: "record.archived" as const });
    if (change.kind === "updated") {
        events.push({ event: "record.updated" as const });
        if (change.fromStage !== undefined) events.push({ event: "record.stage_changed" as const, from: change.fromStage ?? null, to: change.record.stage });
    }
    const actor = actorOf(caller);
    for (const e of events) {
        void dispatchRecordEvent({
            companyId, actor, event: e.event, collectionKey: collection.key, collectionName: collection.name,
            record: { id: change.record.id, title: change.record.title, customerId: change.record.customerId, projectId: change.record.projectId },
            changedKeys: change.changedKeys, from: "from" in e ? e.from : undefined, to: "to" in e ? e.to : undefined,
        }).catch((err) => console.error("record event dispatch failed:", err));
    }
}

/** Display names for the ids in relation fields (customers, projects, records) the caller may see. */
export async function labelsForRelationValues(companyId: string, caller: RecordCaller, collection: Collection, rows: { data: RecordData }[]): Promise<Map<string, string>> {
    const refs: { type: string; id: string }[] = [];
    for (const r of rows) for (const t of relationTargets(collection.fields, r.data)) for (const id of t.ids) refs.push({ type: t.targetType, id });
    const labels = await linkLabels(companyId, caller, refs);
    const out = new Map<string, string>();
    for (const [k, v] of labels) if (typeof v === "string") out.set(k.split(":")[1], v);
    return out;
}

/**
 * What the Collections pages need to name and pick values: the customers and
 * projects a person may see, the company's people and agents, and the titles
 * of records the shown rows point to.
 */
export async function recordPageNames(companyId: string, ctx: { userId: string; scope: MemberScope | null; role: Role }, collection: Collection | null, rows: { data: RecordData }[]) {
    const customerIds = getScopedCustomerIds(ctx.scope);
    const projectIds = await memberVisibleProjectIds(companyId, ctx.scope);
    const [customerRows, projectRows, userRows, agentRows] = await Promise.all([
        customerIds && customerIds.length === 0 ? Promise.resolve([]) : db.select({ id: customers.id, name: customers.name, kind: customers.kind }).from(customers)
            .where(and(eq(customers.companyId, companyId), isNull(customers.deletedAt), customerIds ? inArray(customers.id, customerIds) : undefined))
            .orderBy(asc(customers.name)).limit(500),
        projectIds && projectIds.size === 0 ? Promise.resolve([]) : db.select({ id: projects.id, goal: projects.goal }).from(projects)
            .where(and(eq(projects.companyId, companyId), isNull(projects.deletedAt), projectIds ? inArray(projects.id, [...projectIds]) : undefined))
            .orderBy(asc(projects.goal)).limit(500),
        db.select({ id: users.id, name: users.displayName, email: users.email }).from(companyMembers)
            .innerJoin(users, eq(users.id, companyMembers.userId)).where(eq(companyMembers.companyId, companyId)).limit(500),
        db.select({ id: agents.id, name: agents.name }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.deletedAt))).orderBy(asc(agents.name)).limit(500),
    ]);
    const recordsMap: Record<string, string> = {};
    if (collection && rows.length) {
        const labels = await labelsForRelationValues(companyId, memberRecordCaller(ctx), collection, rows);
        for (const [id, label] of labels) recordsMap[id] = label;
    }
    return {
        customers: customerRows.map((c) => ({ id: c.id, name: c.name, kind: c.kind })),
        projects: projectRows.map((p) => ({ id: p.id, name: splitProjectTitle(p.goal).name })),
        people: [
            ...userRows.map((u) => ({ type: "user" as const, id: u.id, name: u.name || u.email.split("@")[0] })),
            ...agentRows.map((a) => ({ type: "agent" as const, id: a.id, name: a.name })),
        ],
        records: recordsMap,
    };
}

/**
 * A gated-stage approval was decided or expired: say so on the record's
 * history, so people reading the record see why the stage did or did not
 * move. Approved only means the agent may now repeat its call.
 */
export async function noteStageApprovalOutcome(companyId: string, approval: { id: string; status: string; resolutionNote: string | null }): Promise<void> {
    const [asked] = await db.select({ recordId: recordEvents.recordId, diff: recordEvents.diffJson }).from(recordEvents)
        .where(and(eq(recordEvents.companyId, companyId), eq(recordEvents.kind, "approval"), sql`${recordEvents.diffJson}->>'approvalId' = ${approval.id}`)).limit(1);
    if (!asked) return;
    const stage = String((asked.diff as { stage?: unknown } | null)?.stage ?? "");
    const word: Record<string, string> = { approved: "Approved", rejected: "Rejected", dismissed: "Dismissed", expired: "Expired" };
    if (!word[approval.status]) return;
    const note = `${word[approval.status]}: move to ${stage}${approval.status === "approved" ? " (the agent applies it when it repeats the change)" : ""}${approval.resolutionNote && approval.status !== "expired" ? `. ${approval.resolutionNote.slice(0, 500)}` : ""}`;
    await db.insert(recordEvents).values({
        companyId, recordId: asked.recordId, kind: "approval_outcome", actorType: "system", actorId: null,
        diffJson: { approvalId: approval.id, stage, status: approval.status }, noteText: note,
    });
    const [row] = await db.select({ collectionId: records.collectionId }).from(records).where(eq(records.id, asked.recordId)).limit(1);
    if (row) void broadcastMcpEvent(companyId, { type: "record_changed", collectionId: row.collectionId, recordId: asked.recordId });
}

export type RecordSearchHit = { id: string; title: string; collection: string; collectionName: string; stage: string | null; updatedAt: string };

/**
 * Full-text search across every collection the caller can see, best match
 * first. Used next to knowledge search so an agent looking up "Acme" finds
 * the Acme deal and invoices as well as the notes.
 */
export async function searchRecordsForCaller(companyId: string, caller: RecordCaller, query: string, limit = 5): Promise<RecordSearchHit[]> {
    const ts = buildTsQuery(query);
    if (!ts) return [];
    const visible = await listCollections(companyId, caller);
    if (visible.length === 0) return [];
    const byId = new Map(visible.map((c) => [c.id, c]));
    const match = sql`search_vector @@ to_tsquery('emperor_search'::regconfig, ${ts})`;
    const rows = await db.select({ id: records.id, title: records.title, collectionId: records.collectionId, stage: records.stage, updatedAt: records.updatedAt })
        .from(records)
        .where(and(eq(records.companyId, companyId), inArray(records.collectionId, [...byId.keys()]), isNull(records.archivedAt), await recordCondition(companyId, caller), match))
        .orderBy(desc(sql`ts_rank(search_vector, to_tsquery('emperor_search'::regconfig, ${ts}))`), desc(records.updatedAt))
        .limit(Math.min(Math.max(limit, 1), 20));
    return rows.map((r) => {
        const c = byId.get(r.collectionId)!;
        const option = r.stage ? stageOption(c, r.stage) : null;
        return { id: r.id, title: r.title || "Untitled", collection: c.key, collectionName: c.name, stage: option?.label ?? r.stage ?? null, updatedAt: r.updatedAt.toISOString() };
    });
}

/**
 * Set who may see a collection (owners and admins only; agents never change
 * access). null / "everyone" opens it to everyone its scope allows.
 */
export async function setCollectionAccess(companyId: string, caller: RecordCaller, ref: string, raw: unknown): Promise<Collection> {
    if (caller.kind !== "member" || !isAdminRole(caller.role)) throw new RecordRefusedError("Only owners and admins can change who sees a collection");
    const parsed = parseCollectionAccess(raw);
    if (!parsed.ok) throw new RecordInputError(parsed.error);
    const access = parsed.value;
    const collection = await getCollection(companyId, caller, ref, { includeArchived: true });
    if (access) {
        const [userRows, agentRows, groupRows] = await Promise.all([
            access.users.length ? db.select({ id: companyMembers.userId }).from(companyMembers).where(and(eq(companyMembers.companyId, companyId), inArray(companyMembers.userId, access.users))) : Promise.resolve([]),
            access.agents.length ? db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.id, access.agents), isNull(agents.deletedAt))) : Promise.resolve([]),
            access.groups.length ? db.select({ id: messageThreads.id }).from(messageThreads).where(and(eq(messageThreads.companyId, companyId), inArray(messageThreads.id, access.groups), eq(messageThreads.type, "group"))) : Promise.resolve([]),
        ]);
        const found = { users: new Set(userRows.map((r) => r.id)), agents: new Set(agentRows.map((r) => r.id)), groups: new Set(groupRows.map((r) => r.id)) };
        for (const key of ["users", "agents", "groups"] as const) {
            const missing = access[key].find((id) => !found[key].has(id));
            if (missing) throw new RecordInputError(`access.${key}: ${missing} is not in this company`);
        }
    }
    const [row] = await db.update(collections).set({ accessJson: access, updatedAt: new Date() }).where(eq(collections.id, collection.id)).returning();
    await recordAudit({ companyId, actor: actorOf(caller), action: "collection.access_changed", target: { type: "collection", id: row.id }, before: { access: collection.access }, after: { access } });
    void broadcastMcpEvent(companyId, { type: "collection_changed", collectionId: row.id });
    return toCollection(row);
}


export type CustomerRecordGroup = {
    key: string;
    name: string;
    total: number;
    records: { id: string; title: string; stage: { label: string; color: string | null } | null }[];
};

/**
 * One customer's records across every collection that points to customers
 * (deals, invoices, requests, contracts…), newest first, as this caller may
 * see them: the customer page shows them so a client's whole picture is in
 * one place. A collection with several customer fields uses the first.
 */
export async function customerRecordGroups(companyId: string, caller: RecordCaller, customerId: string, perCollection = 5): Promise<CustomerRecordGroup[]> {
    const groups: CustomerRecordGroup[] = [];
    for (const c of await listCollections(companyId, caller)) {
        if (c.recordCount === 0) continue;
        const field = c.fields.find((f) => f.type === "customer" && !f.hidden && f.scopes) ?? c.fields.find((f) => f.type === "customer" && !f.hidden);
        if (!field) continue;
        const page = await listRecords(companyId, caller, { collection: c.key, where: [{ field: field.key, op: "eq", value: customerId }], limit: perCollection });
        if (page.total === 0) continue;
        const stageField = c.stageField ? c.fields.find((f) => f.key === c.stageField) : undefined;
        groups.push({
            key: c.key,
            name: c.pluralName,
            total: page.total,
            records: page.records.map((r) => {
                const o = r.stage ? stageField?.options?.find((x) => x.value === r.stage) : undefined;
                return { id: r.id, title: r.title, stage: o ? { label: o.label, color: o.color ?? null } : null };
            }),
        });
    }
    return groups;
}

/** Tie a task to the row it was made for. Not an edit of the row, so a locked row can still get one. */
export async function linkTaskToRecord(companyId: string, recordId: string, taskId: string, by: { type: string; id: string | null }): Promise<void> {
    const [row] = await db.select({ id: records.id }).from(records).where(and(eq(records.companyId, companyId), eq(records.id, recordId))).limit(1);
    if (row) await db.insert(recordLinks).values({ companyId, recordId, targetType: "task", targetId: taskId, relation: "", createdByType: by.type, createdById: by.id }).onConflictDoNothing();
}
