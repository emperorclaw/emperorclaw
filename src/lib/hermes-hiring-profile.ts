import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { agentAccess, agents } from "@/db/schema";

export class HermesHiringError extends Error {}

/** Who may use a new worker (lib/agent-access.ts); people only counts when access is 'people'. */
export type HiringAccess = { access: string; ownerUserId: string | null; people: string[] };

/**
 * The access a worker copied from `source` starts with: a limited source gives
 * its mode, owner and people list, so a copy is never more open than the
 * original. An open source has nothing to inherit (null).
 */
export async function inheritedHiringAccess(source: Pick<typeof agents.$inferSelect, "id" | "companyId" | "access" | "ownerUserId">): Promise<HiringAccess | null> {
    if (source.access === "everyone") return null;
    const people = source.access === "people"
        ? await db.select({ userId: agentAccess.userId }).from(agentAccess)
            .where(and(eq(agentAccess.companyId, source.companyId), eq(agentAccess.agentId, source.id)))
        : [];
    return { access: source.access, ownerUserId: source.ownerUserId, people: people.map((row) => row.userId) };
}

/**
 * Retrying an interrupted hiring request must not create another worker.
 * `access` is written with the profile, so a limited worker is never open, not even briefly.
 */
export async function reserveHermesHiringProfile(values: typeof agents.$inferInsert, requestId?: string, access?: HiringAccess | null) {
    if (requestId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) throw new HermesHiringError("Invalid hiring request ID");
    const created = await db.transaction(async (tx) => {
        const [row] = await tx.insert(agents).values({
            ...values,
            ...(access ? { access: access.access, ownerUserId: access.ownerUserId } : {}),
            ...(requestId ? { id: requestId } : {}),
        }).onConflictDoNothing({ target: agents.id }).returning();
        if (row && access?.access === "people" && access.people.length) {
            await tx.insert(agentAccess).values(access.people.map((userId) => ({ agentId: row.id, userId, companyId: row.companyId })));
        }
        return row;
    });
    if (created) return { agent: created, created: true };
    if (!requestId) throw new HermesHiringError("Could not create the agent profile");
    const [existing] = await db.select().from(agents).where(eq(agents.id, requestId));
    if (!existing || existing.deletedAt || existing.companyId !== values.companyId || existing.name !== values.name || existing.role !== values.role || existing.provider !== "hermes" || existing.deploymentMode !== "local") throw new HermesHiringError("This hiring request was already used for a different agent");
    // Never replace credentials, access scope, doctrine, or a running runtime.
    return { agent: existing, created: false };
}

export function retainedHermesHiringResult(agent: typeof agents.$inferSelect) {
    return { name: agent.name, agentId: agent.id, success: agent.status === "online", reused: true,
        message: "Existing profile retained with its saved configuration. Check its live status in Agents; use Retry runtime if setup needs repair.", outputs: [] };
}
