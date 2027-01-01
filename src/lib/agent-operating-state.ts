/**
 * Pure operating-state helpers (no DB imports: safe for client components and
 * unit tests). The writes live in lib/agent-lifecycle.ts.
 */
export type OperatingState = "active" | "paused" | "deactivated";

export type OperatingStateLike = {
    operatingState?: string | null;
    budgetStatus?: string | null;
};

/** A person paused the agent (not the budget meter). */
export function isPaused(agent: OperatingStateLike | null | undefined): boolean {
    return agent?.operatingState === "paused";
}

/** The agent is deactivated: it gets no work and cannot act. */
export function isDeactivated(agent: OperatingStateLike | null | undefined): boolean {
    return agent?.operatingState === "deactivated";
}

/** The agent is deactivated and its process is known to be stopped. */
export function isStopped(agent: { operatingState?: string | null; status?: string | null } | null | undefined): boolean {
    return agent?.operatingState === "deactivated" && agent?.status === "offline";
}

/** Why an agent cannot take work right now, or null when it can. */
export function agentStandstill(agent: OperatingStateLike | null | undefined): "paused" | "deactivated" | "budget" | null {
    if (!agent) return null;
    if (agent.operatingState === "deactivated") return "deactivated";
    if (agent.operatingState === "paused") return "paused";
    if (agent.budgetStatus === "paused") return "budget";
    return null;
}

export type ResolvedPauseRequest = {
    paused?: boolean;
    budgetStatus?: "active" | "warning";
};

/**
 * Compatibility mapping for the PATCH and mobile bodies:
 * - operatingState accepts only "active" | "paused" ("deactivated" is slice 2).
 * - budgetStatus: "paused" from a person is an operating pause, never written
 *   to the budget column.
 * - budgetStatus: "active" only clears the budget meter's paused/warning state.
 * - operatingState: "active" alone only lifts a person's pause; mobile sends
 *   both fields to lift both causes.
 */
export function resolveOperatingPauseRequest(
    input: { operatingState?: unknown; budgetStatus?: unknown },
): ResolvedPauseRequest | { error: string } {
    let paused: boolean | undefined;
    if (input.operatingState !== undefined) {
        if (input.operatingState === "deactivated") return { error: "An agent cannot be deactivated here." };
        if (input.operatingState !== "active" && input.operatingState !== "paused") {
            return { error: "operatingState must be 'active' or 'paused'" };
        }
        paused = input.operatingState === "paused";
    }
    let budgetStatus: "active" | "warning" | undefined;
    if (input.budgetStatus === "paused") {
        if (paused === false) return { error: "operatingState and budgetStatus disagree about pausing" };
        paused = true;
    } else if (input.budgetStatus === "active") {
        budgetStatus = "active";
    } else if (input.budgetStatus === "warning") {
        budgetStatus = "warning";
    } else if (input.budgetStatus !== undefined && input.budgetStatus !== null) {
        return { error: "budgetStatus must be 'active', 'warning' or 'paused'" };
    }
    return {
        ...(paused !== undefined ? { paused } : {}),
        ...(budgetStatus ? { budgetStatus } : {}),
    };
}
