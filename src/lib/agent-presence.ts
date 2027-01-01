import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { agentRuns, agents, threadParticipants } from "@/db/schema";
import { broadcastMcpEvent } from "@/lib/pubsub";

/** exit_reason of a run closed because its deactivated agent was stopped. */
export const STOPPED_RUN_EXIT_REASON = "agent_deactivated";

/**
 * Settle an agent whose stopped process is confirmed: mark it offline, cancel
 * its open runs and clear its typing line. Does nothing unless the agent is
 * still deactivated, so a reactivation wins.
 */
export async function settleStoppedAgent(agentId: string, now = new Date()): Promise<boolean> {
    const result = await db.transaction(async (tx) => {
        const [agent] = await tx.select({
            id: agents.id,
            companyId: agents.companyId,
            operatingState: agents.operatingState,
            status: agents.status,
        }).from(agents).where(and(eq(agents.id, agentId), isNull(agents.deletedAt))).for("update").limit(1);
        if (!agent || agent.operatingState !== "deactivated") {
            return { changed: false as const, companyId: null as string | null };
        }

        let changed = false;
        if (agent.status !== "offline") {
            await tx.update(agents).set({ status: "offline" }).where(eq(agents.id, agentId));
            changed = true;
        }

        const cancelledRuns = await tx.update(agentRuns).set({
            status: "cancelled",
            endedAt: now,
            exitReason: STOPPED_RUN_EXIT_REASON,
            durationMs: sql<number>`greatest(0, ${now.getTime()} - extract(epoch from ${agentRuns.startedAt}) * 1000)::int`,
        }).where(and(
            eq(agentRuns.companyId, agent.companyId),
            eq(agentRuns.agentId, agentId),
            eq(agentRuns.status, "running"),
        )).returning({ id: agentRuns.id });
        if (cancelledRuns.length > 0) changed = true;

        const clearedTyping = await tx.update(threadParticipants).set({
            typingUntil: null,
            currentActivity: null,
        }).where(and(
            eq(threadParticipants.companyId, agent.companyId),
            eq(threadParticipants.participantType, "agent"),
            eq(threadParticipants.participantId, agentId),
            isNotNull(threadParticipants.typingUntil),
        )).returning({ id: threadParticipants.id });
        if (clearedTyping.length > 0) changed = true;

        return { changed, companyId: agent.companyId };
    });
    if (result.changed && result.companyId) {
        await broadcastMcpEvent(result.companyId, { type: "agent_status", agentId, status: "offline" }).catch(() => undefined);
    }
    return result.changed;
}
