import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { agents } from "@/db/schema";
import { recordAgentChange, type AuditActor } from "@/lib/audit";
import { broadcastMcpEvent } from "@/lib/pubsub";

export { agentStandstill, isPaused, resolveOperatingPauseRequest } from "@/lib/agent-operating-state";
export type { OperatingState } from "@/lib/agent-operating-state";

export const OPERATING_STATE_REASON_MAX = 500;

/** A state change the caller cannot make (missing agent, deactivated agent). */
export class AgentLifecycleError extends Error {
    readonly status: number;
    readonly code: string;
    constructor(code: string, message: string, status = 409) {
        super(message);
        this.name = "AgentLifecycleError";
        this.code = code;
        this.status = status;
    }
}

/**
 * Pause or resume an agent on behalf of a person. Locks the row, refuses a
 * deactivated agent, writes the operating-state fields and records one
 * agent.paused / agent.resumed audit entry. Idempotent: an unchanged state
 * writes nothing and records nothing.
 */
export async function setAgentPaused(input: {
    companyId: string;
    agentId: string;
    actor: AuditActor;
    paused: boolean;
    reason?: string | null;
}): Promise<{ agent: typeof agents.$inferSelect; changed: boolean }> {
    const result = await db.transaction(async (tx) => {
        const [agent] = await tx.select().from(agents).where(and(
            eq(agents.id, input.agentId),
            eq(agents.companyId, input.companyId),
            isNull(agents.deletedAt),
        )).for("update").limit(1);
        if (!agent) throw new AgentLifecycleError("agent_not_found", "Agent not found", 404);
        if (agent.operatingState === "deactivated") {
            throw new AgentLifecycleError("agent_deactivated", "This agent is deactivated. Reactivate it before changing whether it is paused.", 409);
        }
        const target = input.paused ? "paused" : "active";
        if (agent.operatingState === target) return { agent, changed: false, before: agent };
        const reason = input.paused && typeof input.reason === "string" && input.reason.trim()
            ? input.reason.trim().slice(0, OPERATING_STATE_REASON_MAX)
            : null;
        const [updated] = await tx.update(agents).set({
            operatingState: target,
            operatingStateChangedAt: new Date(),
            // The column is a users.id: only a person can be named there.
            operatingStateChangedBy: input.actor.type === "human" && input.actor.id ? input.actor.id : null,
            operatingStateReason: reason,
        }).where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId))).returning();
        return { agent: updated, changed: true, before: agent };
    });
    if (!result.changed) return { agent: result.agent, changed: false };
    await recordAgentChange(input.companyId, input.actor, result.before, result.agent);
    // Only what listeners need: the row also holds the encrypted model key.
    void broadcastMcpEvent(input.companyId, { type: "agent_updated", agent: { id: result.agent.id, operatingState: result.agent.operatingState } }).catch(() => {});
    return { agent: result.agent, changed: true };
}
