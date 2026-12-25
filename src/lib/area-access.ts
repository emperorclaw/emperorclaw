/**
 * "Who can access this" on a client, product or any other area (0.46).
 *
 * customers.access 'everyone' (the default) or 'only': the people with a
 * resource_memberships row on it, the agents and teams in access_json, and
 * owners/admins. Everything filed under the area follows it; nothing inside
 * carries its own permissions.
 *
 * There is one place that applies it: the allow-lists every surface already
 * filters by. A person or agent who would otherwise be unrestricted gets, when
 * (and only when) some area is closed to them, explicit lists of what is left
 * (member-scope.ts mode "locks", agent-scope.ts). So lists, pages, search,
 * notifications, files, realtime and MCP need no check of their own.
 */
import { and, eq, isNull, ne } from "drizzle-orm";
import { db } from "@/db";
import { customers, projects, threadParticipants } from "@/db/schema";

export type AreaAccess = "everyone" | "only";
export type AreaAccessList = { agents: string[]; groups: string[] };
export const AREA_ACCESS_LIST_MAX = 100;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READER_ROLE = "reader";

export function isAreaAccess(value: unknown): value is AreaAccess {
    return value === "everyone" || value === "only";
}

/** The stored list, defensively: anything malformed names nobody. */
export function storedAreaAccess(raw: unknown): AreaAccessList {
    const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const ids = (v: unknown) => Array.isArray(v) ? [...new Set(v.filter((id): id is string => typeof id === "string" && UUID_RE.test(id)).map((id) => id.toLowerCase()))] : [];
    return { agents: ids(input.agents), groups: ids(input.groups) };
}

type LockedArea = { id: string; list: AreaAccessList };

async function lockedAreas(companyId: string): Promise<LockedArea[]> {
    const rows = await db.select({ id: customers.id, accessJson: customers.accessJson }).from(customers)
        .where(and(eq(customers.companyId, companyId), eq(customers.access, "only")));
    return rows.map((row) => ({ id: row.id, list: storedAreaAccess(row.accessJson) }));
}

/** The teams (group chats with members) a person or agent belongs to. */
async function teamsOf(companyId: string, who: { userId: string } | { agentId: string }): Promise<Set<string>> {
    const rows = await db.select({ threadId: threadParticipants.threadId }).from(threadParticipants).where(and(
        eq(threadParticipants.companyId, companyId),
        "userId" in who
            ? and(eq(threadParticipants.participantType, "human"), eq(threadParticipants.participantRef, who.userId), ne(threadParticipants.role, READER_ROLE))
            : and(eq(threadParticipants.participantType, "agent"), eq(threadParticipants.participantId, who.agentId)),
    ));
    return new Set(rows.map((row) => row.threadId));
}

/**
 * The closed areas of the company from one person's or agent's side: `named`
 * (they are on its list or in a team on it) and `hidden` (everything else).
 * `granted`: areas already granted to them one by one (a membership, or an
 * agent's own data scope). Null when nothing is closed, the usual case.
 */
export async function areaLocksFor(
    companyId: string,
    who: { userId: string } | { agentId: string },
    granted: ReadonlySet<string>,
): Promise<{ named: string[]; hidden: Set<string> } | null> {
    const locked = await lockedAreas(companyId);
    if (locked.length === 0) return null;
    const teams = locked.some((area) => area.list.groups.length > 0) ? await teamsOf(companyId, who) : new Set<string>();
    const named: string[] = [];
    const hidden = new Set<string>();
    for (const area of locked) {
        const listed = area.list.groups.some((id) => teams.has(id)) || ("agentId" in who && area.list.agents.includes(who.agentId.toLowerCase()));
        if (listed || granted.has(area.id)) named.push(area.id);
        else hidden.add(area.id);
    }
    return { named, hidden };
}

/**
 * What stays open to someone otherwise unrestricted: every area but the
 * hidden ones (archived ones too: their old records stay readable), and the
 * projects no area owns. Projects under an open area follow from it.
 */
export async function openAreas(companyId: string, hidden: ReadonlySet<string>): Promise<{ areaIds: string[]; looseProjectIds: string[] }> {
    const [areas, loose] = await Promise.all([
        db.select({ id: customers.id }).from(customers).where(eq(customers.companyId, companyId)),
        db.select({ id: projects.id }).from(projects).where(and(eq(projects.companyId, companyId), isNull(projects.customerId))),
    ]);
    return { areaIds: areas.map((a) => a.id).filter((id) => !hidden.has(id)), looseProjectIds: loose.map((p) => p.id) };
}
