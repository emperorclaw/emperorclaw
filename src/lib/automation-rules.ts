/**
 * Simple rules (0.46): automations a person or agent builds in one sentence.
 * WHEN something happens, DO one thing, ASK FIRST or not. They are ordinary
 * automations (the `pipelines` table and lib/pipeline-runs.ts); this file adds
 * the two triggers that were missing and the one-step way to create them:
 *
 * - a date is N days away:  { event: "record.date_near", collection, field, daysBefore }
 * - for each item:          { cron, forEach: { collection, where? } | { areaType } }
 *
 * Nothing fires twice: pipeline_firings holds one row per rule, item and
 * occasion, inserted before the run starts. A run covers at most
 * RULE_ITEMS_MAX items, and says so when there were more.
 */
import { and, asc, eq, gte, isNull, lte, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { agents, collections, companyMembers, customers, pipelineFirings, pipelines, projects, records } from "@/db/schema";
import { areaTypeFor, isClosedArea } from "@/lib/areas";
import { recordAudit, SYSTEM_ACTOR, type AuditActor } from "@/lib/audit";
import { createProjectForCompany } from "@/lib/projects-crud";
import type { FieldDef } from "@/lib/record-schema";
import type { Collection, RecordCaller } from "@/lib/records";
import { generateMermaid } from "@/lib/pipelines";
import { computeNextRunAt, emperorScheduleProblem } from "@/lib/pipeline-schedule";

export const RULE_ITEMS_MAX = 200;
export const RULE_DAYS_MAX = 365;
/** New date reminders per rule and pass; the rest follow in the next pass. */
const DATE_ITEMS_PER_PASS = 50;
const AREA_PROJECT_GOAL = "Recurring work";

type PipelineRow = typeof pipelines.$inferSelect;
export type RuleItem = { id: string; title: string; kind: "record" | "area"; what: string; customerId: string | null; projectId: string | null };

const config = (p: { triggerConfig: unknown }) => (p.triggerConfig && typeof p.triggerConfig === "object" ? p.triggerConfig : {}) as Record<string, unknown>;

/** The person a rule hands its task to, instead of an agent. */
export function rulePersonId(pipeline: { triggerConfig: unknown }): string | null {
    const id = config(pipeline).assignUserId;
    return typeof id === "string" ? id : null;
}

export function forEachOf(pipeline: { triggerConfig: unknown }): { collection?: string; areaType?: string; where?: unknown } | null {
    const each = config(pipeline).forEach;
    return each && typeof each === "object" && !Array.isArray(each) ? each as { collection?: string; areaType?: string; where?: unknown } : null;
}

/** Claim one occasion; false = it already fired. */
async function claimFiring(pipelineId: string, key: string): Promise<boolean> {
    return (await db.insert(pipelineFirings).values({ pipelineId, key }).onConflictDoNothing().returning({ key: pipelineFirings.key })).length > 0;
}

/**
 * The project an item's task belongs in, so a task never shows a private
 * client's name to people who cannot see that client: the rule's own project,
 * unless the item sits in a closed area; else the item's project; else a
 * "Recurring work" project of its area. Null = the company's General project.
 */
export async function projectForItem(companyId: string, pipelineProjectId: string | null, item: { customerId: string | null; projectId: string | null }): Promise<string | null> {
    let areaId = item.customerId;
    if (item.projectId) {
        const [own] = await db.select({ id: projects.id, customerId: projects.customerId }).from(projects).where(and(eq(projects.companyId, companyId), eq(projects.id, item.projectId), isNull(projects.deletedAt))).limit(1);
        if (own) {
            if (!pipelineProjectId || await isClosedArea(companyId, own.customerId)) return own.id;
            areaId = areaId ?? own.customerId;
        }
    }
    if (pipelineProjectId && !(await isClosedArea(companyId, areaId))) return pipelineProjectId;
    if (!areaId) return pipelineProjectId;
    return db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`area-project:${areaId}`}))`);
        const [existing] = await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.companyId, companyId), eq(projects.customerId, areaId), eq(projects.goal, AREA_PROJECT_GOAL), isNull(projects.deletedAt))).limit(1);
        return existing?.id ?? null;
    }).then(async (id) => id ?? (await createProjectForCompany({ companyId, goal: AREA_PROJECT_GOAL, customerId: areaId, actor: SYSTEM_ACTOR })).id);
}

async function startFor(pipeline: PipelineRow, item: RuleItem, eventContext: string, source: "schedule" | "api", now: Date): Promise<void> {
    const { startPipelineRun } = await import("@/lib/pipeline-runs");
    await startPipelineRun({
        companyId: pipeline.companyId, pipelineId: pipeline.id, source, force: true, triggeredBy: null, actor: SYSTEM_ACTOR,
        eventContext, item, now,
    });
}

/**
 * May the one who gets the task see this item? A rule never hands work about
 * a private client to an agent or person who is kept out of it.
 */
export async function runnerMaySee(pipeline: Pick<PipelineRow, "companyId" | "ownerAgentId" | "triggerConfig">): Promise<(item: { customerId: string | null; projectId: string | null }) => Promise<boolean>> {
    const personId = rulePersonId(pipeline);
    if (personId) {
        const { memberMaySeeRecord, resolveMemberScope } = await import("@/lib/member-scope");
        const [member] = await db.select({ role: companyMembers.role, scopeJson: companyMembers.scopeJson }).from(companyMembers).where(and(eq(companyMembers.companyId, pipeline.companyId), eq(companyMembers.userId, personId))).limit(1);
        if (!member) return async () => false;
        if (member.role === "owner" || member.role === "admin") return async () => true;
        const scope = await resolveMemberScope(pipeline.companyId, personId, member.scopeJson);
        return async (item) => (!item.customerId && !item.projectId) || memberMaySeeRecord(pipeline.companyId, scope, item);
    }
    if (!pipeline.ownerAgentId) return async () => true;
    const { mcpAccessForAgent, mcpMayUseRecord } = await import("@/lib/mcp-access");
    const access = await mcpAccessForAgent(pipeline.companyId, pipeline.ownerAgentId);
    return async (item) => (!item.customerId && !item.projectId) || mcpMayUseRecord(access, item);
}

/** The lists this caller may build a rule on: the ones they see in full. In an "own rows" list others' rows are not theirs to hand out. */
export async function ruleLists(companyId: string, caller: RecordCaller): Promise<Collection[]> {
    const { listCollections } = await import("@/lib/records");
    const visible = await listCollections(companyId, caller);
    if (caller.kind === "agent") return visible;
    const { namedChecker } = await import("@/lib/collection-access");
    const named = await namedChecker(companyId, { kind: "member", userId: caller.userId, role: caller.role });
    return visible.filter((list) => !list.access?.own || named(list.access));
}

/** Records of a list, limited to the automation's own area or project when it has one. */
function itemScope(pipeline: PipelineRow): SQL | undefined {
    return and(pipeline.customerId ? eq(records.customerId, pipeline.customerId) : undefined, pipeline.projectId && pipeline.customerId ? eq(records.projectId, pipeline.projectId) : undefined);
}

/** Days are compared in the company's own time zone. */
export function localDay(now: Date, timezone: string | null, plusDays = 0): string {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: timezone ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + plusDays);
    return date.toISOString().slice(0, 10);
}

/**
 * One pass over the date reminders. Fires once per record and date, from N
 * days before until the date itself, so a record added late still gets its
 * reminder and a date that moves gets a new one.
 */
export async function runDateRules(now = new Date(), onlyCompanyId?: string): Promise<number> {
    const { companyTimezone } = await import("@/lib/pipeline-runs");
    const rules = await db.select().from(pipelines).where(and(eq(pipelines.trigger, "event"), eq(pipelines.status, "active"), isNull(pipelines.deletedAt),
        sql`${pipelines.triggerConfig}->>'event' = 'record.date_near'`, onlyCompanyId ? eq(pipelines.companyId, onlyCompanyId) : undefined)).orderBy(asc(pipelines.updatedAt)).limit(1000);
    let started = 0;
    for (const rule of rules) {
        try {
            const cfg = config(rule);
            const field = String(cfg.field ?? "");
            const days = Math.min(Math.max(Math.trunc(Number(cfg.daysBefore) || 0), 0), RULE_DAYS_MAX);
            const [list] = await db.select().from(collections).where(and(eq(collections.companyId, rule.companyId), eq(collections.key, String(cfg.collection ?? "")), isNull(collections.archivedAt))).limit(1);
            if (!list || !(list.fieldsJson as FieldDef[]).some((f) => f.key === field && f.type === "date")) continue;
            const tz = await companyTimezone(rule.companyId);
            const today = localDay(now, tz);
            const value = sql<string>`left(${records.dataJson}->>${field}, 10)`;
            const ended = (list.fieldsJson as FieldDef[]).find((f) => f.key === list.stageField)?.options?.filter((o) => o.terminal).map((o) => o.value) ?? [];
            const due = await db.select({ id: records.id, title: records.title, customerId: records.customerId, projectId: records.projectId, date: value }).from(records).where(and(
                eq(records.companyId, rule.companyId), eq(records.collectionId, list.id), isNull(records.archivedAt), itemScope(rule),
                gte(value, today), lte(value, localDay(now, tz, days)),
                // Nothing left to remind about once it is finished (cancelled, lost, paid).
                ended.length ? sql`(${records.stage} IS NULL OR NOT (${records.stage} IN (${sql.join(ended.map((v) => sql`${v}`), sql`, `)})))` : undefined,
                sql`NOT EXISTS (SELECT 1 FROM pipeline_firings f WHERE f.pipeline_id = ${rule.id} AND f.key = 'date:' || ${records.id}::text || ':' || left(${records.dataJson}->>${field}, 10))`,
            )).orderBy(asc(value)).limit(DATE_ITEMS_PER_PASS);
            const label = (list.fieldsJson as FieldDef[]).find((f) => f.key === field)!.label;
            const maySee = await runnerMaySee(rule);
            for (const row of due) {
                const key = `date:${row.id}:${row.date}`;
                if (!(await claimFiring(rule.id, key)) || !(await maySee(row))) continue;
                try {
                    await startFor(rule, { id: row.id, title: row.title || list.name, kind: "record", what: list.name, customerId: row.customerId, projectId: row.projectId },
                        `${label} of ${list.name} "${row.title || "(untitled)"}" (record ${row.id}) is ${row.date}. Read it with get_record.`, "schedule", now);
                    started += 1;
                } catch (error) {
                    // Nothing was handed out: let the next pass try again, and leave this rule for now.
                    await db.delete(pipelineFirings).where(and(eq(pipelineFirings.pipelineId, rule.id), eq(pipelineFirings.key, key)));
                    throw error;
                }
            }
        } catch (error) {
            console.error(`Date rule ${rule.id} did not run:`, error instanceof Error ? error.message : error);
        }
    }
    return started;
}

/** The items a "for each" rule covers now. */
export async function itemsForEach(pipeline: PipelineRow): Promise<{ items: RuleItem[]; total: number }> {
    const each = forEachOf(pipeline)!;
    if (each.areaType) {
        const type = await areaTypeFor(pipeline.companyId, each.areaType);
        const rows = await db.select({ id: customers.id, name: customers.name }).from(customers).where(and(eq(customers.companyId, pipeline.companyId), eq(customers.kind, type.key), isNull(customers.deletedAt))).orderBy(asc(customers.name));
        return { total: rows.length, items: rows.slice(0, RULE_ITEMS_MAX).map((r) => ({ id: r.id, title: r.name, kind: "area", what: type.name, customerId: r.id, projectId: null })) };
    }
    const { listRecords } = await import("@/lib/records");
    const caller = { kind: "member" as const, userId: "", role: "owner" as const, scope: pipeline.customerId ? { mode: "restricted" as const, customerIds: [pipeline.customerId] } : null };
    const items: RuleItem[] = [];
    let cursor: string | null = null;
    let total = 0;
    do {
        const page: Awaited<ReturnType<typeof listRecords>> = await listRecords(pipeline.companyId, caller, { collection: String(each.collection), where: each.where, limit: 100, cursor: cursor ?? undefined } as Parameters<typeof listRecords>[2]);
        total = page.total;
        const name = page.collection.name;
        items.push(...page.records.map((r) => ({ id: r.id, title: r.title || name, kind: "record" as const, what: name, customerId: r.customerId, projectId: r.projectId })));
        cursor = page.nextCursor;
    } while (cursor && items.length < RULE_ITEMS_MAX);
    return { items: items.slice(0, RULE_ITEMS_MAX), total };
}

/** Fire one slot of a "for each" rule: one task per item. Throws when none could start. */
export async function startForEach(pipeline: PipelineRow, slot: Date, now: Date): Promise<number> {
    const { items, total } = await itemsForEach(pipeline);
    let started = 0;
    let lastError: unknown = null;
    const maySee = await runnerMaySee(pipeline);
    for (const item of items) {
        if (!(await maySee(item))) continue;
        const key = `each:${slot.toISOString()}:${item.id}`;
        if (!(await claimFiring(pipeline.id, key))) continue;
        try {
            await startFor(pipeline, item, `The schedule for each ${item.what.toLowerCase()}. This one is ${item.what} "${item.title}" (${item.kind === "record" ? `record ${item.id}; read it with get_record` : `area ${item.id}; read it with get_work_context`}). Work on this one only: the others have their own task.`, "schedule", now);
            started += 1;
        } catch (error) {
            lastError = error;
            console.error(`Rule ${pipeline.id}: ${item.kind} ${item.id} did not start:`, error instanceof Error ? error.message : error);
        }
    }
    if (total > items.length) {
        await recordAudit({ companyId: pipeline.companyId, actor: SYSTEM_ACTOR, action: "pipeline.items_capped", target: { type: "pipeline", id: pipeline.id }, after: { started, total, limit: RULE_ITEMS_MAX }, meta: { label: pipeline.name } });
    }
    if (started === 0 && lastError) throw lastError;
    return started;
}

// ─── Creating one ────────────────────────────────────────────────────────────

export class RuleError extends Error { constructor(message: string, readonly status: 400 | 404 | 409 = 400) { super(message); this.name = "RuleError"; } }

export type RuleInput = {
    name?: unknown;
    /** What to do, in plain words. */
    instructions?: unknown;
    when?: unknown;
    agentId?: unknown;
    /** A person instead of an agent: they get the task. */
    userId?: unknown;
    projectId?: string | null;
    areaId?: string | null;
    askFirst?: unknown;
};

/** Check a rule and return what to store. The caller has already checked the project, area and agent are theirs to use. */
export async function parseRule(companyId: string, caller: RecordCaller, input: RuleInput): Promise<{ trigger: "cron" | "event"; triggerConfig: Record<string, unknown>; name: string; instructions: string }> {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const instructions = typeof input.instructions === "string" ? input.instructions.trim() : "";
    if (!name || name.length > 120) throw new RuleError("Give it a name of at most 120 characters");
    if (!instructions || instructions.length > 4000) throw new RuleError("Say what to do, in at most 4000 characters");
    const when = (input.when && typeof input.when === "object" ? input.when : {}) as Record<string, unknown>;
    const list = async (key: unknown) => {
        const row = (await ruleLists(companyId, caller)).find((candidate) => candidate.key === key);
        if (!row) throw new RuleError(`There is no list "${String(key ?? "")}"`);
        return row;
    };
    if (when.type === "date") {
        const row = await list(when.list);
        if (!row.fields.some((f) => f.key === when.field && f.type === "date" && !f.hidden)) throw new RuleError(`"${String(when.field ?? "")}" is not a date field of ${row.pluralName}`);
        const days = Number(when.daysBefore ?? 0);
        if (!Number.isInteger(days) || days < 0 || days > RULE_DAYS_MAX) throw new RuleError(`daysBefore must be 0 to ${RULE_DAYS_MAX}`);
        return { trigger: "event", triggerConfig: { event: "record.date_near", collection: row.key, field: when.field, daysBefore: days }, name, instructions };
    }
    if (when.type === "record") {
        const row = await list(when.list);
        if (when.stage === undefined || when.stage === null || when.stage === "") return { trigger: "event", triggerConfig: { event: "record.created", collection: row.key }, name, instructions };
        const stage = row.fields.find((f) => f.key === row.stageField)?.options?.find((o) => o.value === when.stage);
        if (!stage) throw new RuleError(`${row.pluralName} have no stage "${String(when.stage)}"`);
        return { trigger: "event", triggerConfig: { event: "record.stage_changed", collection: row.key, to: stage.value }, name, instructions };
    }
    if (when.type === "schedule") {
        const triggerConfig: Record<string, unknown> = { cron: when.cron, ...(typeof when.timezone === "string" ? { timezone: when.timezone } : {}) };
        const { companyTimezone } = await import("@/lib/pipeline-runs");
        const problem = emperorScheduleProblem(triggerConfig, await companyTimezone(companyId));
        if (problem) throw new RuleError(problem);
        const each = when.forEach && typeof when.forEach === "object" ? when.forEach as Record<string, unknown> : null;
        if (each?.list) triggerConfig.forEach = { collection: (await list(each.list)).key, ...(Array.isArray(each.where) && each.where.length ? { where: each.where } : {}) };
        else if (each?.areaType) triggerConfig.forEach = { areaType: (await areaTypeFor(companyId, each.areaType)).key };
        return { trigger: "cron", triggerConfig, name, instructions };
    }
    throw new RuleError("when.type must be schedule, date or record");
}

export async function createRule(companyId: string, caller: RecordCaller, actor: AuditActor, input: RuleInput): Promise<PipelineRow> {
    const parsed = await parseRule(companyId, caller, input);
    const triggerConfig = { ...parsed.triggerConfig };
    let ownerAgentId: string | null = null;
    if (typeof input.userId === "string" && input.userId) {
        const [person] = await db.select({ id: companyMembers.userId }).from(companyMembers).where(and(eq(companyMembers.companyId, companyId), sql`${companyMembers.userId}::text = ${input.userId}`)).limit(1);
        if (!person) throw new RuleError("Person not found", 404);
        triggerConfig.assignUserId = person.id;
    } else {
        const [agent] = typeof input.agentId === "string" ? await db.select({ id: agents.id, operatingState: agents.operatingState, name: agents.name }).from(agents).where(and(eq(agents.companyId, companyId), sql`${agents.id}::text = ${input.agentId}`, isNull(agents.deletedAt))).limit(1) : [];
        if (!agent) throw new RuleError("Say who does it: an agent or a person", 404);
        if (agent.operatingState === "deactivated") throw new RuleError(`${agent.name} is deactivated. Choose another agent.`, 409);
        ownerAgentId = agent.id;
    }
    const [same] = await db.select({ id: pipelines.id }).from(pipelines).where(and(eq(pipelines.companyId, companyId), eq(pipelines.name, parsed.name), isNull(pipelines.deletedAt))).limit(1);
    if (same) throw new RuleError(`There is already an automation called "${parsed.name}"`, 409);
    const steps = [{ name: parsed.instructions.split("\n")[0].slice(0, 200), description: parsed.instructions, gate: input.askFirst === true }];
    const { companyTimezone } = await import("@/lib/pipeline-runs");
    const base = { status: "active", trigger: parsed.trigger, triggerConfig };
    const [row] = await db.insert(pipelines).values({
        companyId, ...base, name: parsed.name, purpose: parsed.instructions.slice(0, 500), docMarkdown: parsed.instructions,
        stepsJson: steps, diagramMermaid: generateMermaid(parsed.trigger, triggerConfig, steps), ownerAgentId,
        projectId: input.projectId ?? null, customerId: input.areaId ?? null, scheduledBy: "emperor",
        nextRunAt: computeNextRunAt(base, await companyTimezone(companyId), new Date()),
        createdByType: actor.type === "agent" ? "agent" : "human", createdById: actor.id,
    }).returning();
    await recordAudit({ companyId, actor, action: "pipeline.registered", target: { type: "pipeline", id: row.id }, after: { name: row.name, trigger: row.trigger }, meta: { label: row.name } });
    return row;
}
