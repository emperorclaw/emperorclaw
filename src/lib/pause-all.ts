/**
 * Pause / resume every agent at once (Home's "Pause all agents").
 *
 * It is the single-agent pause, repeated: each agent goes through
 * setAgentPaused (operating_state, never the budget meter's column) and gets
 * its own activity entry (agent.paused / agent.resumed). Agents outside the
 * caller's company or member scope are never touched.
 */
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { agents } from "@/db/schema";
import { humanActor } from "@/lib/audit";
import { AgentLifecycleError, isPaused, setAgentPaused } from "@/lib/agent-lifecycle";
import { memberAgentCondition, type MemberScope } from "@/lib/member-scope";

export type PauseAllCaller = { companyId: string; userId: string | null; scope: MemberScope | null };

export type PauseAllResult = {
    /** Agents whose state changed. */
    changed: string[];
    /** Agents already in the requested state (left alone, nothing recorded). */
    unchanged: string[];
};

/** Home's banner state, from each visible agent's operating state. */
export function pauseSummary(rows: readonly { operatingState?: string | null }[]): { total: number; paused: number; allPaused: boolean } {
    const total = rows.length;
    const paused = rows.filter((row) => isPaused(row)).length;
    return { total, paused, allPaused: total > 0 && paused === total };
}

/** The request body: `{ paused: boolean }`, nothing else accepted. */
export function parsePauseAllBody(body: unknown): { paused: boolean } | { error: string } {
    if (!body || typeof body !== "object" || typeof (body as { paused?: unknown }).paused !== "boolean") {
        return { error: "Send { paused: true } to pause every agent, or { paused: false } to resume them." };
    }
    return { paused: (body as { paused: boolean }).paused };
}

export async function setAllAgentsPaused(caller: PauseAllCaller, paused: boolean): Promise<PauseAllResult> {
    const visible = await db.select().from(agents).where(and(
        eq(agents.companyId, caller.companyId),
        isNull(agents.deletedAt),
        memberAgentCondition(caller.scope, agents.id),
    ));
    const changed: string[] = [];
    const unchanged: string[] = [];
    const actor = humanActor(caller.userId);
    for (const before of visible) {
        // Resume only lifts a person's pause; budget status stays the meter's.
        const needsChange = paused ? !isPaused(before) : isPaused(before);
        if (!needsChange) {
            unchanged.push(before.id);
            continue;
        }
        try {
            const result = await setAgentPaused({ companyId: caller.companyId, agentId: before.id, actor, paused });
            if (result.changed) changed.push(result.agent.id);
            else unchanged.push(before.id);
        } catch (error) {
            // A deactivated agent has no pause switch in slice 1: leave it alone.
            if (error instanceof AgentLifecycleError && error.code === "agent_deactivated") {
                unchanged.push(before.id);
                continue;
            }
            throw error;
        }
    }
    return { changed, unchanged };
}
