/**
 * Areas (0.46): what a company organizes its work around. A client, a product,
 * a location, a service... all are rows of `customers`, told apart by `kind`,
 * and work the same way everywhere. An area is deliberately thin: a name, a
 * type, who can access it. Its text lives in the Knowledge Base; its projects,
 * files, records and notes point to it.
 *
 * Types: 'client' and 'product' are built in (switched in Settings → Modules);
 * a row in area_types renames one of those or adds the company's own.
 *
 * One service for the app and the MCP tools, so names, checks and audit
 * entries cannot drift apart.
 */
import { randomUUID } from "node:crypto";
import { and, asc, count, eq, ilike, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { agents, areaTypes, artifacts, companyMembers, customers, messageThreads, projectAreas, projects, records, resourceMemberships, scopedResources } from "@/db/schema";
import { AREA_ACCESS_LIST_MAX, isAreaAccess, storedAreaAccess, type AreaAccess, type AreaAccessList } from "@/lib/area-access";
import { recordAudit, type AuditActor } from "@/lib/audit";
import { NAME_MAX } from "@/lib/input-limits";
import { mcpMayUseCustomer, mcpMayUseProject, type McpAgentAccess } from "@/lib/mcp-access";
import { isRestrictedMember, memberMaySeeCustomer, type MemberScope } from "@/lib/member-scope";
import { loadCompanyModules } from "@/lib/modules-server";
import { broadcastMcpEvent } from "@/lib/pubsub";
import { archiveScopedResource, createScopedResource, updateScopedResource } from "@/lib/resources";
import { roleGte, type Role } from "@/lib/role-matrix";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const AREA_TYPES_MAX = 12;
export const ALSO_ABOUT_MAX = 10;
export const AREA_ABOUT_MAX = 8_000;

export class AreaError extends Error {
    constructor(message: string, readonly status: 400 | 403 | 404 | 409 = 400) {
        super(message);
        this.name = "AreaError";
    }
}

export type AreaCaller =
    | { kind: "member"; userId: string; role: Role; scope: MemberScope | null; actor: AuditActor }
    | { kind: "agent"; access: McpAgentAccess; actor: AuditActor };

export function memberAreaCaller(ctx: { userId: string; role: Role; scope: MemberScope | null }): Extract<AreaCaller, { kind: "member" }> {
    return { kind: "member", userId: ctx.userId, role: ctx.role, scope: ctx.scope, actor: { type: "human", id: ctx.userId } };
}

function maySee(caller: AreaCaller, areaId: string): boolean {
    return caller.kind === "agent" ? mcpMayUseCustomer(caller.access, areaId) : memberMaySeeCustomer(caller.scope, areaId);
}

// ─── Types ───────────────────────────────────────────────────────────────────

export type AreaType = {
    key: string;
    name: string;
    pluralName: string;
    icon: string | null;
    defaultAccess: AreaAccess;
    builtIn: boolean;
    /** The company gave it its own words (a built-in with none is translated by the app). */
    named: boolean;
    href: string;
};

const BUILT_IN = [
    { key: "client", name: "Client", pluralName: "Clients", icon: "building", module: "customers", href: "/customers" },
    { key: "product", name: "Product", pluralName: "Products", icon: "box", module: "products", href: "/products" },
] as const;

/** The company's active types, built-ins first. */
export async function listAreaTypes(companyId: string): Promise<AreaType[]> {
    const [modules, rows] = await Promise.all([
        loadCompanyModules(companyId),
        db.select().from(areaTypes).where(eq(areaTypes.companyId, companyId)).orderBy(asc(areaTypes.createdAt)),
    ]);
    const own = new Map(rows.map((row) => [row.key, row]));
    const builtIn = BUILT_IN.filter((b) => modules[b.module]).map((b) => {
        const row = own.get(b.key);
        return {
            key: b.key, name: row?.name ?? b.name, pluralName: row?.pluralName ?? b.pluralName, icon: row?.icon ?? b.icon,
            defaultAccess: (row?.defaultAccess ?? "everyone") as AreaAccess, builtIn: true, named: Boolean(row), href: b.href,
        };
    });
    const custom = rows.filter((row) => !row.archivedAt && !BUILT_IN.some((b) => b.key === row.key)).map((row) => ({
        key: row.key, name: row.name, pluralName: row.pluralName, icon: row.icon,
        defaultAccess: row.defaultAccess as AreaAccess, builtIn: false, named: true, href: `/areas/${row.key}`,
    }));
    return [...builtIn, ...custom];
}

function slug(value: string): string {
    return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
}

function cleanName(value: unknown, what: string, max = 60): string {
    if (typeof value !== "string" || !value.trim()) throw new AreaError(`${what} is required`);
    const name = value.trim().replace(/\s+/g, " ");
    if (name.length > max) throw new AreaError(`${what} can have at most ${max} characters`);
    return name;
}

function assertMayDefine(caller: AreaCaller) {
    if (caller.kind === "member" && !roleGte(caller.role, "admin")) throw new AreaError("Only owners and admins can change what work is organized by", 403);
}

/** Add a type, or rename/change the one with this key (built-ins included). */
export async function defineAreaType(companyId: string, caller: AreaCaller, input: { key?: unknown; name?: unknown; pluralName?: unknown; icon?: unknown; defaultAccess?: unknown }): Promise<AreaType> {
    assertMayDefine(caller);
    const active = await listAreaTypes(companyId);
    const known = typeof input.key === "string" ? active.find((t) => t.key === input.key) : undefined;
    const name = cleanName(input.name ?? known?.name, "name");
    const pluralName = cleanName(input.pluralName ?? (input.name === undefined ? known?.pluralName : undefined) ?? `${name}s`, "pluralName");
    // A name in another script has no slug; any stable key does.
    const key = known?.key ?? (typeof input.key === "string" && slug(input.key) ? slug(input.key) : slug(name) || `type_${randomUUID().slice(0, 8)}`);
    if (!known && BUILT_IN.some((b) => b.key === key)) throw new AreaError(`Turn on ${key === "client" ? "Clients" : "Products"} in Settings instead of adding it again`, 409);
    const same = active.find((t) => t.key !== key && (t.name.toLowerCase() === name.toLowerCase() || t.pluralName.toLowerCase() === pluralName.toLowerCase()));
    if (same) throw new AreaError(`There is already a type called "${same.pluralName}"`, 409);
    if (!known && active.length >= AREA_TYPES_MAX) throw new AreaError(`A company can have at most ${AREA_TYPES_MAX} types`, 409);
    if (input.defaultAccess !== undefined && !isAreaAccess(input.defaultAccess)) throw new AreaError("defaultAccess must be \"everyone\" or \"only\"");
    const defaultAccess = (input.defaultAccess ?? known?.defaultAccess ?? "everyone") as AreaAccess;
    const icon = typeof input.icon === "string" && /^[a-z0-9-]{1,40}$/.test(input.icon) ? input.icon : known?.icon ?? null;
    await db.insert(areaTypes).values({ companyId, key, name, pluralName, icon, defaultAccess })
        .onConflictDoUpdate({ target: [areaTypes.companyId, areaTypes.key], set: { name, pluralName, icon, defaultAccess, archivedAt: null } });
    await recordAudit({ companyId, actor: caller.actor, action: known ? "area_type.updated" : "area_type.created", target: { type: "company", id: companyId }, before: known ? { name: known.name, defaultAccess: known.defaultAccess } : null, after: { name, defaultAccess }, meta: { label: pluralName } });
    return (await listAreaTypes(companyId)).find((t) => t.key === key)!;
}

/** Take a company's own type off the menu. Refused while it still has active items, so nothing becomes unreachable. */
export async function archiveAreaType(companyId: string, caller: AreaCaller, key: string): Promise<void> {
    assertMayDefine(caller);
    const type = (await listAreaTypes(companyId)).find((t) => t.key === key);
    if (!type) throw new AreaError("Type not found", 404);
    if (type.builtIn) throw new AreaError(`${type.pluralName} is switched off in Settings`, 409);
    const [{ n }] = await db.select({ n: count() }).from(customers).where(and(eq(customers.companyId, companyId), eq(customers.kind, key), isNull(customers.deletedAt)));
    if (Number(n) > 0) throw new AreaError(`${type.pluralName} still has ${n} active ${Number(n) === 1 ? "item" : "items"}. Archive or move them first`, 409);
    await db.update(areaTypes).set({ archivedAt: new Date() }).where(and(eq(areaTypes.companyId, companyId), eq(areaTypes.key, key)));
    await recordAudit({ companyId, actor: caller.actor, action: "area_type.archived", target: { type: "company", id: companyId }, before: { name: type.name }, meta: { label: type.pluralName } });
}

/** The type a new area gets: what was asked for (key or name), else the only or first one. */
export async function areaTypeFor(companyId: string, asked: unknown): Promise<AreaType> {
    const types = await listAreaTypes(companyId);
    if (typeof asked === "string" && asked.trim()) {
        const wanted = asked.trim().toLowerCase();
        const found = types.find((t) => t.key === wanted || t.name.toLowerCase() === wanted || t.pluralName.toLowerCase() === wanted);
        if (found) return found;
        // The old API could file either built-in whichever module is on.
        const builtIn = BUILT_IN.find((b) => b.key === wanted);
        if (builtIn) return { ...builtIn, defaultAccess: "everyone", builtIn: true, named: false };
        throw new AreaError(`There is no type "${asked}". Use one of: ${types.map((t) => t.key).join(", ") || "none yet"}`);
    }
    return types[0] ?? { ...BUILT_IN[0], defaultAccess: "everyone", builtIn: true, named: false };
}

// ─── Areas ───────────────────────────────────────────────────────────────────

type AreaRow = typeof customers.$inferSelect;
export type Area = { id: string; name: string; type: string; typeName: string; access: AreaAccess; archived: boolean; createdAt: string };

function toArea(row: AreaRow, types: AreaType[]): Area {
    return {
        id: row.id, name: row.name, type: row.kind,
        typeName: types.find((t) => t.key === row.kind)?.name ?? BUILT_IN.find((b) => b.key === row.kind)?.name ?? row.kind,
        access: row.access as AreaAccess, archived: Boolean(row.deletedAt), createdAt: row.createdAt.toISOString(),
    };
}

export async function listAreas(companyId: string, caller: AreaCaller, options: { type?: string; search?: string; includeArchived?: boolean; limit?: number } = {}): Promise<Area[]> {
    const types = await listAreaTypes(companyId);
    const type = options.type ? await areaTypeFor(companyId, options.type) : null;
    const rows = await db.select().from(customers).where(and(
        eq(customers.companyId, companyId),
        type ? eq(customers.kind, type.key) : undefined,
        options.includeArchived ? undefined : isNull(customers.deletedAt),
        options.search?.trim() ? ilike(customers.name, `%${options.search.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`) : undefined,
    )).orderBy(asc(customers.name));
    return rows.filter((row) => maySee(caller, row.id)).slice(0, Math.min(Math.max(options.limit ?? 100, 1), 500)).map((row) => toArea(row, types));
}

async function visibleRow(companyId: string, caller: AreaCaller, areaId: unknown, includeArchived = false): Promise<AreaRow> {
    if (typeof areaId !== "string" || !UUID_RE.test(areaId)) throw new AreaError("Not found", 404);
    const [row] = await db.select().from(customers).where(and(eq(customers.companyId, companyId), eq(customers.id, areaId), includeArchived ? undefined : isNull(customers.deletedAt))).limit(1);
    if (!row || !maySee(caller, row.id)) throw new AreaError("Not found", 404);
    return row;
}

export type AreaDetail = Area & {
    about: string;
    projects: { id: string; name: string; status: string; home: boolean }[];
    counts: { notes: number; files: number; records: number };
};

export async function getArea(companyId: string, caller: AreaCaller, areaId: string): Promise<AreaDetail> {
    const row = await visibleRow(companyId, caller, areaId, true);
    const [types, about, own, linked, notes, files, recs] = await Promise.all([
        listAreaTypes(companyId),
        readAreaAbout(companyId, row),
        db.select({ id: projects.id, name: projects.goal, status: projects.status }).from(projects).where(and(eq(projects.companyId, companyId), eq(projects.customerId, row.id), isNull(projects.deletedAt))).orderBy(asc(projects.goal)),
        db.select({ id: projects.id, name: projects.goal, status: projects.status, customerId: projects.customerId }).from(projectAreas).innerJoin(projects, eq(projects.id, projectAreas.projectId))
            .where(and(eq(projectAreas.companyId, companyId), eq(projectAreas.areaId, row.id), isNull(projects.deletedAt))).orderBy(asc(projects.goal)),
        db.select({ n: count() }).from(scopedResources).where(and(eq(scopedResources.companyId, companyId), eq(scopedResources.scopeType, "customer"), eq(scopedResources.scopeId, row.id), eq(scopedResources.resourceType, "knowledge_base"), isNull(scopedResources.deletedAt))),
        db.select({ n: count() }).from(artifacts).where(and(eq(artifacts.companyId, companyId), eq(artifacts.customerId, row.id), isNull(artifacts.deletedAt))),
        db.select({ n: count() }).from(records).where(and(eq(records.companyId, companyId), eq(records.customerId, row.id), isNull(records.archivedAt))),
    ]);
    // "Also about" never opens a project: only those the caller could see anyway.
    const seen = linked.filter((p) => caller.kind === "agent" ? mcpMayUseProject(caller.access, p.id) : projectInScope(caller.scope, p));
    return {
        ...toArea(row, types), about,
        projects: [...own.map((p) => ({ ...p, home: true })), ...seen.map(({ id, name, status }) => ({ id, name, status, home: false }))],
        counts: { notes: Number(notes[0].n), files: Number(files[0].n), records: Number(recs[0].n) },
    };
}

export function projectInScope(scope: MemberScope | null, project: { id: string; customerId: string | null }): boolean {
    return !scope || (project.customerId !== null && (scope.customerIds ?? []).includes(project.customerId)) || (scope.projectIds ?? []).includes(project.id);
}

function assertMayCreate(caller: AreaCaller) {
    if (caller.kind === "agent") return;
    if (!roleGte(caller.role, "member")) throw new AreaError("Viewers cannot add this", 403);
    if (isRestrictedMember(caller.scope)) throw new AreaError("You only see what was shared with you, so ask an admin to add this", 403);
}

export async function createArea(companyId: string, caller: AreaCaller, input: { type?: unknown; name?: unknown; about?: unknown }): Promise<Area> {
    assertMayCreate(caller);
    const name = cleanName(input.name, "name", NAME_MAX);
    const type = await areaTypeFor(companyId, input.type);
    const [existing] = await db.select().from(customers).where(and(eq(customers.companyId, companyId), eq(customers.kind, type.key), sql`lower(${customers.name}) = ${name.toLowerCase()}`, isNull(customers.deletedAt))).limit(1);
    if (existing) throw new AreaError(maySee(caller, existing.id) ? `"${existing.name}" already exists` : "That name is already taken", 409);
    const creatorAgent = caller.kind === "agent" ? caller.access.agentId : null;
    const closed = type.defaultAccess === "only";
    const id = randomUUID();
    const [row] = await db.insert(customers).values({
        id, companyId, kind: type.key, name, access: type.defaultAccess,
        accessJson: closed && creatorAgent ? { agents: [creatorAgent], groups: [] } : {},
    }).returning();
    // Whoever adds something private keeps access to it.
    if (closed && caller.kind === "member" && !roleGte(caller.role, "admin")) {
        await db.insert(resourceMemberships).values({ companyId, userId: caller.userId, resourceType: "customer", resourceId: id, role: "admin", createdByUserId: caller.userId }).onConflictDoNothing();
    }
    if (typeof input.about === "string" && input.about.trim()) await writeAreaAbout(companyId, row, input.about, caller.actor);
    await recordAudit({ companyId, actor: caller.actor, action: "customer.created", target: { type: "customer", id }, after: { name, kind: type.key } });
    void broadcastMcpEvent(companyId, { type: "customer_changed", customerId: id });
    return toArea(row, await listAreaTypes(companyId));
}

/** Rename, retype, rewrite the About text, archive or restore. The route or tool has already checked edit rights on it. */
export async function updateArea(companyId: string, caller: AreaCaller, areaId: string, input: { name?: unknown; type?: unknown; about?: unknown; archived?: unknown }): Promise<Area> {
    const row = await visibleRow(companyId, caller, areaId, input.archived === false);
    const set: Partial<typeof customers.$inferInsert> = {};
    if (input.name !== undefined) set.name = cleanName(input.name, "name", NAME_MAX);
    if (input.type !== undefined) set.kind = (await areaTypeFor(companyId, input.type)).key;
    if (typeof input.archived === "boolean") set.deletedAt = input.archived ? row.deletedAt ?? new Date() : null;
    if (set.name !== undefined || set.kind !== undefined || input.archived === false) {
        const [clash] = await db.select({ id: customers.id }).from(customers).where(and(
            eq(customers.companyId, companyId), eq(customers.kind, set.kind ?? row.kind), sql`lower(${customers.name}) = ${(set.name ?? row.name).toLowerCase()}`,
            sql`${customers.id} <> ${row.id}::uuid`, isNull(customers.deletedAt))).limit(1);
        if (clash) throw new AreaError(`Another one is already called "${set.name ?? row.name}"`, 409);
    }
    const [updated] = Object.keys(set).length ? await db.update(customers).set(set).where(eq(customers.id, row.id)).returning() : [row];
    if (typeof input.about === "string") await writeAreaAbout(companyId, updated, input.about, caller.actor);
    // Archived before 0.46: its description was never moved to a note.
    else if (input.archived === false && !updated.aboutNoteId && updated.notes?.trim()) await writeAreaAbout(companyId, updated, updated.notes.slice(0, AREA_ABOUT_MAX), caller.actor);
    if (set.name !== undefined && set.name !== row.name && updated.aboutNoteId) {
        const [note] = await db.select({ id: scopedResources.id, name: scopedResources.name }).from(scopedResources).where(eq(scopedResources.id, updated.aboutNoteId)).limit(1);
        if (note?.name === `About ${row.name}`) await updateScopedResource({ companyId, resourceId: note.id, patch: { name: `About ${updated.name}` }, actor: caller.actor });
    }
    const action = input.archived === true ? "customer.deleted" : input.archived === false ? "customer.restored" : "customer.updated";
    await recordAudit({ companyId, actor: caller.actor, action, target: { type: "customer", id: row.id }, before: { name: row.name, kind: row.kind }, after: { name: updated.name, kind: updated.kind }, meta: { label: updated.name } });
    void broadcastMcpEvent(companyId, { type: "customer_changed", customerId: row.id });
    return toArea(updated, await listAreaTypes(companyId));
}

// ─── About: one Knowledge Base note per area ─────────────────────────────────

async function aboutNote(companyId: string, noteId: string | null) {
    if (!noteId) return null;
    const [note] = await db.select({ id: scopedResources.id, text: scopedResources.configText }).from(scopedResources)
        .where(and(eq(scopedResources.companyId, companyId), eq(scopedResources.id, noteId), isNull(scopedResources.deletedAt))).limit(1);
    return note ?? null;
}

async function readAreaAbout(companyId: string, row: AreaRow): Promise<string> {
    return (await aboutNote(companyId, row.aboutNoteId))?.text ?? "";
}

/** The About texts of many areas, by area id. */
export async function loadAreaAbouts(companyId: string, rows: { id: string; aboutNoteId: string | null }[]): Promise<Map<string, string>> {
    const ids = rows.map((r) => r.aboutNoteId).filter((id): id is string => Boolean(id));
    if (ids.length === 0) return new Map();
    const notes = await db.select({ id: scopedResources.id, text: scopedResources.configText }).from(scopedResources)
        .where(and(eq(scopedResources.companyId, companyId), inArray(scopedResources.id, ids), isNull(scopedResources.deletedAt)));
    const byNote = new Map(notes.map((n) => [n.id, n.text]));
    return new Map(rows.filter((r) => r.aboutNoteId && byNote.has(r.aboutNoteId)).map((r) => [r.id, byNote.get(r.aboutNoteId!)!]));
}

/** The row the older customer API answers with: `notes` is the About text; who may access it stays out. */
export function publicCustomer(row: AreaRow, about: string | undefined) {
    return { id: row.id, companyId: row.companyId, kind: row.kind, name: row.name, notes: about ?? null, createdAt: row.createdAt, deletedAt: row.deletedAt };
}

export async function customerPayload(companyId: string, areaId: string) {
    const [row] = await db.select().from(customers).where(and(eq(customers.companyId, companyId), eq(customers.id, areaId))).limit(1);
    return publicCustomer(row, (await loadAreaAbouts(companyId, [row])).get(row.id));
}

async function writeAreaAbout(companyId: string, row: AreaRow, text: string, actor: AuditActor): Promise<void> {
    const body = text.trim();
    if (body.length > AREA_ABOUT_MAX) throw new AreaError(`At most ${AREA_ABOUT_MAX} characters. Put longer text in its own Knowledge Base note`);
    const note = await aboutNote(companyId, row.aboutNoteId);
    if (note) {
        if (note.text === body) return;
        if (!body) {
            await archiveScopedResource(companyId, note.id, actor);
            await db.update(customers).set({ aboutNoteId: null }).where(eq(customers.id, row.id));
            return;
        }
        await updateScopedResource({ companyId, resourceId: note.id, patch: { configText: body, summary: null, createdByType: actor.type, createdById: actor.id }, actor });
        return;
    }
    if (!body) return;
    const created = await createScopedResource({
        companyId, scopeType: "customer", scopeId: row.id, provider: "knowledge", resourceType: "knowledge_base",
        name: `About ${row.name}`, path: "About", configText: body, inject: "always",
        createdByType: actor.type, createdById: actor.id, actor,
    });
    await db.update(customers).set({ aboutNoteId: created.id }).where(eq(customers.id, row.id));
}

// ─── A project's home and what it is also about ──────────────────────────────

export type AreaRef = { id: string; name: string; type: string };

/** The "also about" areas of each project, limited to those the caller may see. */
export async function loadAlsoAbout(companyId: string, caller: Pick<AreaCaller, "kind"> & AreaCaller, projectIds: readonly string[]): Promise<Map<string, AreaRef[]>> {
    const out = new Map<string, AreaRef[]>();
    if (projectIds.length === 0) return out;
    const rows = await db.select({ projectId: projectAreas.projectId, id: customers.id, name: customers.name, type: customers.kind }).from(projectAreas)
        .innerJoin(customers, eq(customers.id, projectAreas.areaId))
        .where(and(eq(projectAreas.companyId, companyId), inArray(projectAreas.projectId, [...projectIds]), isNull(customers.deletedAt))).orderBy(asc(customers.name));
    for (const { projectId, ...area } of rows) if (maySee(caller, area.id)) out.set(projectId, [...(out.get(projectId) ?? []), area]);
    return out;
}

/** Replace what a project is also about. Links the caller cannot see are left alone, not silently removed. */
export async function setAlsoAbout(companyId: string, caller: AreaCaller, projectId: string, areaIds: unknown): Promise<AreaRef[]> {
    if (!Array.isArray(areaIds) || areaIds.some((id) => typeof id !== "string" || !UUID_RE.test(id))) throw new AreaError("alsoAbout must be a list of ids");
    const [project] = await db.select({ id: projects.id, customerId: projects.customerId }).from(projects).where(and(eq(projects.companyId, companyId), eq(projects.id, projectId), isNull(projects.deletedAt))).limit(1);
    if (!project) throw new AreaError("Project not found", 404);
    const wanted = [...new Set((areaIds as string[]).map((id) => id.toLowerCase()))].filter((id) => id !== project.customerId);
    if (wanted.length > ALSO_ABOUT_MAX) throw new AreaError(`At most ${ALSO_ABOUT_MAX}`);
    const found = wanted.length ? await db.select({ id: customers.id }).from(customers).where(and(eq(customers.companyId, companyId), inArray(customers.id, wanted), isNull(customers.deletedAt))) : [];
    if (found.length !== wanted.length || wanted.some((id) => !maySee(caller, id))) throw new AreaError("One of those was not found", 404);
    const before = await db.select({ areaId: projectAreas.areaId }).from(projectAreas).where(eq(projectAreas.projectId, projectId));
    const remove = before.map((r) => r.areaId).filter((id) => maySee(caller, id) && !wanted.includes(id));
    const add = wanted.filter((id) => !before.some((r) => r.areaId === id));
    await db.transaction(async (tx) => {
        if (remove.length) await tx.delete(projectAreas).where(and(eq(projectAreas.projectId, projectId), inArray(projectAreas.areaId, remove)));
        if (add.length) await tx.insert(projectAreas).values(add.map((areaId) => ({ companyId, projectId, areaId }))).onConflictDoNothing();
    });
    if (remove.length || add.length) await recordAudit({ companyId, actor: caller.actor, action: "project.updated", target: { type: "project", id: projectId }, before: { alsoAbout: before.length }, after: { alsoAbout: before.length + add.length - remove.length } });
    return (await loadAlsoAbout(companyId, caller, [projectId])).get(projectId) ?? [];
}

/**
 * An agent moving a project changes who can see it, so it never moves one out
 * of or into a closed area: a person does that. (People: the project route.)
 */
export async function assertAgentMayMove(companyId: string, access: McpAgentAccess, projectId: string, toAreaId: string | null): Promise<void> {
    const [project] = await db.select({ customerId: projects.customerId }).from(projects).where(and(eq(projects.companyId, companyId), eq(projects.id, projectId))).limit(1);
    if (!project || project.customerId === toAreaId) return;
    if (toAreaId && !mcpMayUseCustomer(access, toAreaId)) throw new AreaError("Not found", 404);
    const ids = [project.customerId, toAreaId].filter((id): id is string => Boolean(id));
    const rows = ids.length ? await db.select({ access: customers.access, name: customers.name, deletedAt: customers.deletedAt, id: customers.id }).from(customers).where(and(eq(customers.companyId, companyId), inArray(customers.id, ids))) : [];
    if (toAreaId && !rows.some((r) => r.id === toAreaId && !r.deletedAt)) throw new AreaError("Not found", 404);
    if (rows.some((r) => r.access === "only")) throw new AreaError("Moving this project changes who can see it, because one side is private. Ask a person to move it", 403);
}

export async function isClosedArea(companyId: string, areaId: string | null): Promise<boolean> {
    if (!areaId) return false;
    const [row] = await db.select({ access: customers.access }).from(customers).where(and(eq(customers.companyId, companyId), eq(customers.id, areaId))).limit(1);
    return row?.access === "only";
}

// ─── Who can access it ───────────────────────────────────────────────────────

export type AreaAccessSetting = { access: AreaAccess } & AreaAccessList;

export async function getAreaAccess(companyId: string, areaId: string): Promise<AreaAccessSetting> {
    const [row] = await db.select({ access: customers.access, accessJson: customers.accessJson }).from(customers).where(and(eq(customers.companyId, companyId), eq(customers.id, areaId))).limit(1);
    if (!row) throw new AreaError("Not found", 404);
    return { access: row.access as AreaAccess, ...storedAreaAccess(row.accessJson) };
}

async function parseAccess(companyId: string, raw: Record<string, unknown>): Promise<AreaAccessSetting> {
    if (!isAreaAccess(raw.access)) throw new AreaError("access must be \"everyone\" or \"only\"");
    const ids = (value: unknown, what: string) => {
        if (value === undefined) return [];
        if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !UUID_RE.test(id))) throw new AreaError(`${what} must be a list of ids`);
        if (value.length > AREA_ACCESS_LIST_MAX) throw new AreaError(`${what}: at most ${AREA_ACCESS_LIST_MAX}`);
        return [...new Set((value as string[]).map((id) => id.toLowerCase()))];
    };
    const next = { access: raw.access, agents: ids(raw.agents, "agents"), groups: ids(raw.groups, "groups") };
    const [a, g] = await Promise.all([
        next.agents.length ? db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.id, next.agents), isNull(agents.deletedAt))) : [],
        next.groups.length ? db.select({ id: messageThreads.id }).from(messageThreads).where(and(eq(messageThreads.companyId, companyId), inArray(messageThreads.id, next.groups), eq(messageThreads.type, "group"))) : [],
    ]);
    if (a.length !== next.agents.length || g.length !== next.groups.length) throw new AreaError("One of those agents or teams was not found", 404);
    return next;
}

export type AccessChange = {
    gain: { people: string[]; agents: string[] };
    lose: { people: string[]; agents: string[] };
    /** Agents that would know this area while people without access can chat with them. */
    exposed: { agent: string; people: string[] }[];
};

/** Change who may access an area (owners and admins). `preview` only says what would change. */
export async function setAreaAccess(companyId: string, caller: Extract<AreaCaller, { kind: "member" }>, areaId: string, raw: Record<string, unknown>): Promise<{ setting: AreaAccessSetting; change: AccessChange }> {
    if (!roleGte(caller.role, "admin")) throw new AreaError("Only owners and admins can change this", 403);
    const next = await parseAccess(companyId, raw);
    const before = await getAreaAccess(companyId, areaId);
    const change = await accessChange(companyId, areaId, before, next);
    if (raw.preview === true) return { setting: next, change };
    const [row] = await db.update(customers).set({ access: next.access, accessJson: { agents: next.agents, groups: next.groups } }).where(and(eq(customers.companyId, companyId), eq(customers.id, areaId))).returning();
    await recordAudit({ companyId, actor: caller.actor, action: "customer.access_changed", target: { type: "customer", id: areaId }, before: { access: before.access }, after: { access: next.access }, meta: { label: row.name } });
    void broadcastMcpEvent(companyId, { type: "customer_changed", customerId: areaId });
    return { setting: next, change };
}

async function accessChange(companyId: string, areaId: string, before: AreaAccessSetting, next: AreaAccessSetting): Promise<AccessChange> {
    const { threadParticipants, users } = await import("@/db/schema");
    const { loadLimitedAgents } = await import("@/lib/agent-access-server");
    const { agentUse } = await import("@/lib/agent-access");
    const [people, members, participants, agentRows, limited] = await Promise.all([
        db.select({ id: companyMembers.userId, role: companyMembers.role, scopeJson: companyMembers.scopeJson, name: users.displayName }).from(companyMembers).innerJoin(users, eq(users.id, companyMembers.userId)).where(and(eq(companyMembers.companyId, companyId), isNull(users.deletedAt))),
        db.select({ userId: resourceMemberships.userId }).from(resourceMemberships).where(and(eq(resourceMemberships.companyId, companyId), eq(resourceMemberships.resourceType, "customer"), eq(resourceMemberships.resourceId, areaId))),
        db.select({ threadId: threadParticipants.threadId, type: threadParticipants.participantType, ref: threadParticipants.participantRef, agentId: threadParticipants.participantId, role: threadParticipants.role }).from(threadParticipants).where(eq(threadParticipants.companyId, companyId)),
        db.select({ id: agents.id, name: agents.name, scopeJson: agents.scopeJson }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.deletedAt))),
        loadLimitedAgents(companyId),
    ]);
    const listed = new Set(members.map((m) => m.userId));
    const mode = (raw: unknown) => (raw && typeof raw === "object" ? (raw as { mode?: unknown }).mode : null) === "restricted";
    const inTeam = (groups: string[], test: (p: typeof participants[number]) => boolean) => participants.some((p) => groups.includes(p.threadId) && test(p));
    const personSees = (s: AreaAccessSetting, p: typeof people[number]) => p.role === "owner" || p.role === "admin" || listed.has(p.id)
        || (s.access === "only" ? inTeam(s.groups, (x) => x.type === "human" && x.ref === p.id && x.role !== "reader") : !mode(p.scopeJson));
    const agentSees = (s: AreaAccessSetting, a: typeof agentRows[number]) => {
        const own = a.scopeJson as { customerIds?: string[] } | null;
        if (mode(a.scopeJson) && own?.customerIds?.includes(areaId)) return true;
        return s.access === "only" ? s.agents.includes(a.id) || inTeam(s.groups, (x) => x.type === "agent" && x.agentId === a.id) : !mode(a.scopeJson);
    };
    const personName = (p: { name: string | null }) => p.name || "Unnamed member";
    const diff = <T,>(rows: T[], sees: (s: AreaAccessSetting, row: T) => boolean, name: (row: T) => string) => ({
        gain: rows.filter((r) => !sees(before, r) && sees(next, r)).map(name),
        lose: rows.filter((r) => sees(before, r) && !sees(next, r)).map(name),
    });
    const p = diff(people, personSees, personName);
    const a = diff(agentRows, agentSees, (r) => r.name);
    const outside = people.filter((row) => !personSees(next, row));
    const exposed = next.access !== "only" ? [] : agentRows.filter((r) => agentSees(next, r)).map((agent) => {
        const limit = limited.get(agent.id);
        const canChat = outside.filter((row) => {
            const reach = !mode(row.scopeJson) || Boolean((row.scopeJson as { agentIds?: string[] }).agentIds?.includes(agent.id));
            return limit ? agentUse({ userId: row.id, isAdmin: false }, limit, reach) === "full" : reach;
        });
        return { agent: agent.name, people: canChat.map(personName) };
    }).filter((row) => row.people.length > 0);
    return { gain: { people: p.gain, agents: a.gain }, lose: { people: p.lose, agents: a.lose }, exposed };
}
