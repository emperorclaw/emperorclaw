/**
 * Who may see a collection (and so every record in it), on top of the
 * customer/project scoping in lib/records.ts.
 *
 * access_json null: everyone the collection's scope allows (the default).
 * access_json {users, agents, groups}: owners and admins, plus exactly those
 * people, agents and members of those groups. Empty lists = owners/admins only.
 *
 * Everything that reads collections goes through records.ts'
 * collectionScopeChecker, which calls collectionAccessChecker; the ⌘K search
 * applies the same rule in SQL (search.ts). A collection a caller may not see
 * does not exist for them: not in lists, links, views, search or MCP.
 */
import { and, eq, ne } from "drizzle-orm";
import { db } from "@/db";
import { companyMembers, threadParticipants } from "@/db/schema";

export type CollectionAccess = {
    users: string[]; agents: string[]; groups: string[];
    /**
     * Everyone the scope allows opens the list, but a person who is not an
     * owner/admin or named here sees only their own rows (the ones they own or
     * are named in): timesheets, holidays, expenses. Agents are not narrowed.
     */
    own?: true;
};

/** The principal asking: a person (with their role) or an agent; system = neither (sees only open collections). */
export type AccessPrincipal =
    | { kind: "member"; userId: string; role: string }
    | { kind: "agent"; agentId: string }
    | { kind: "operator"; userId: string }
    | { kind: "system" };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ACCESS_LIST_MAX = 100;
const READER_ROLE = "reader";

/** Parse what a person or agent sent: "everyone" / null / {users, agents, groups}. */
export function parseCollectionAccess(raw: unknown): { ok: true; value: CollectionAccess | null } | { ok: false; error: string } {
    if (raw === null || raw === undefined || raw === "everyone") return { ok: true, value: null };
    if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "access must be \"everyone\" or {users, agents, groups}" };
    const input = raw as Record<string, unknown>;
    if (input.mode === "everyone") return { ok: true, value: null };
    const out: CollectionAccess = { users: [], agents: [], groups: [] };
    for (const key of ["users", "agents", "groups"] as const) {
        const list = input[key] ?? [];
        if (!Array.isArray(list)) return { ok: false, error: `access.${key} must be a list of ids` };
        if (list.length > ACCESS_LIST_MAX) return { ok: false, error: `access.${key}: at most ${ACCESS_LIST_MAX}` };
        for (const id of list) if (typeof id !== "string" || !UUID_RE.test(id)) return { ok: false, error: `access.${key}: ${String(id)} is not an id` };
        out[key] = [...new Set((list as string[]).map((id) => id.toLowerCase()))];
    }
    if (input.own === true) out.own = true;
    return { ok: true, value: out };
}

/** The stored value, defensively (null = open). */
export function storedCollectionAccess(raw: unknown): CollectionAccess | null {
    const parsed = parseCollectionAccess(raw);
    return parsed.ok ? parsed.value : { users: [], agents: [], groups: [] };
}

/** instance_admin: the person who runs the server; their session role replaces their company role. */
const isAdminRole = (role: string) => role === "owner" || role === "admin" || role === "instance_admin";

const openToAll = (raw: unknown) => { const access = storedCollectionAccess(raw); return !access || Boolean(access.own); };

/** The person whose own rows are all they see in an "own rows" list; null = no such limit (admins, agents, system). */
export async function ownRowsPerson(companyId: string, principal: AccessPrincipal): Promise<string | null> {
    if (principal.kind === "member") return isAdminRole(principal.role) ? null : principal.userId;
    if (principal.kind !== "operator") return null;
    const [member] = await db.select({ role: companyMembers.role }).from(companyMembers)
        .where(and(eq(companyMembers.companyId, companyId), eq(companyMembers.userId, principal.userId))).limit(1);
    return member && isAdminRole(member.role) ? null : principal.userId;
}

/** A list where a person who is not named sees only their own rows: is this principal named? */
export async function namedChecker(companyId: string, principal: AccessPrincipal): Promise<(raw: unknown) => boolean> {
    const may = await collectionAccessChecker(companyId, principal);
    return (raw) => { const access = storedCollectionAccess(raw); return !access?.own || may({ ...access, own: undefined }); };
}

/**
 * A synchronous check for many collections, after one look-up of the
 * principal's role (operators) and group memberships.
 */
export async function collectionAccessChecker(companyId: string, principal: AccessPrincipal): Promise<(raw: unknown) => boolean> {
    let userId: string | null = null;
    let agentId: string | null = null;
    if (principal.kind === "member") {
        if (isAdminRole(principal.role)) return () => true;
        userId = principal.userId;
    } else if (principal.kind === "operator") {
        // An operator token (Claude, Codex acting for a person) sees what that person sees.
        const [member] = await db.select({ role: companyMembers.role }).from(companyMembers)
            .where(and(eq(companyMembers.companyId, companyId), eq(companyMembers.userId, principal.userId))).limit(1);
        if (!member) return openToAll;
        if (isAdminRole(member.role)) return () => true;
        userId = principal.userId;
    } else if (principal.kind === "agent") {
        agentId = principal.agentId;
    } else {
        return openToAll;
    }
    // The groups (team chats with members) this person or agent belongs to.
    const rows = await db.select({ threadId: threadParticipants.threadId }).from(threadParticipants).where(and(
        eq(threadParticipants.companyId, companyId),
        userId
            ? and(eq(threadParticipants.participantType, "human"), eq(threadParticipants.participantRef, userId), ne(threadParticipants.role, READER_ROLE))
            : and(eq(threadParticipants.participantType, "agent"), eq(threadParticipants.participantId, agentId!)),
    ));
    const memberOf = new Set(rows.map((r) => r.threadId));
    return (raw) => {
        const access = storedCollectionAccess(raw);
        if (!access || access.own) return true;
        if (userId && access.users.includes(userId)) return true;
        if (agentId && access.agents.includes(agentId)) return true;
        return access.groups.some((g) => memberOf.has(g));
    };
}

/** Restricted collection ids a principal may NOT see, for SQL filters (⌘K search). */
export async function hiddenCollectionIds(companyId: string, principal: AccessPrincipal, rows: { id: string; accessJson: unknown }[]): Promise<string[]> {
    const restricted = rows.filter((r) => storedCollectionAccess(r.accessJson) !== null);
    if (restricted.length === 0) return [];
    const may = await collectionAccessChecker(companyId, principal);
    return restricted.filter((r) => !may(r.accessJson)).map((r) => r.id);
}

/** Validate that every id in an access list belongs to this company. */
export async function assertAccessIdsInCompany(companyId: string, access: CollectionAccess | null, check: { users: (ids: string[]) => Promise<string[]>; agents: (ids: string[]) => Promise<string[]>; groups: (ids: string[]) => Promise<string[]> }): Promise<string | null> {
    if (!access) return null;
    for (const key of ["users", "agents", "groups"] as const) {
        if (access[key].length === 0) continue;
        const found = new Set(await check[key](access[key]));
        const missing = access[key].filter((id) => !found.has(id));
        if (missing.length) return `access.${key}: ${missing[0]} is not in this company`;
    }
    return null;
}
