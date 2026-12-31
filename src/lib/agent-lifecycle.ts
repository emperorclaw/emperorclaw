import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { agentObjectives, agents, companies, pipelines, tasks, threadMessages } from "@/db/schema";
import { SYSTEM_ACTOR, recordAgentChange, recordAudit, type AuditActor } from "@/lib/audit";
import { broadcastMcpEvent } from "@/lib/pubsub";
import { VISIBLE_OPEN_TASK_STATES } from "@/lib/task-state";
import { taskTitle } from "@/lib/emperor-entities";
import { HERMES_IMAGE, recreateHermesContainer, shareRuntimeStart, stopDeactivatedContainer, type DeactivatedStopDeps } from "@/lib/hermes-provisioning";
import { dockerCall, startContainer } from "@/lib/docker";
import { queueAgentRuntimeSwitch } from "@/lib/runtime-hosts/agent-jobs";
import { runtimeRecreateRequested, runtimeStartFailureOf, runtimeStopFailureOf } from "@/lib/runtime-setup";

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
 * A deactivated agent can neither act (403) nor be given work (409). The code
 * is the same in both cases so callers can answer it consistently.
 */
export class AgentDeactivatedError extends AgentLifecycleError {
    constructor(message = "This agent is deactivated.", status: 409 | 403 = 409) {
        super("agent_deactivated", message, status);
        this.name = "AgentDeactivatedError";
    }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanReason(reason: string | null | undefined): string | null {
    return typeof reason === "string" && reason.trim() ? reason.trim().slice(0, OPERATING_STATE_REASON_MAX) : null;
}

/**
 * Refuse work for a deactivated agent. Pass the agent's id (preferred) or a
 * name; an unknown or deleted agent is left to the caller's own lookup.
 * `status: 409` when giving it work (the default), `403` when it is acting.
 */
export async function assertAgentTakesWork(
    companyId: string,
    agentRef: string | null | undefined,
    options: { status?: 409 | 403; message?: string } = {},
): Promise<void> {
    if (typeof agentRef !== "string") return;
    const ref = agentRef.trim();
    if (!ref) return;
    const rows = await db.select({ id: agents.id, name: agents.name, operatingState: agents.operatingState }).from(agents).where(and(
        eq(agents.companyId, companyId),
        isNull(agents.deletedAt),
        UUID_RE.test(ref) ? eq(agents.id, ref) : eq(agents.name, ref),
    )).limit(2);
    const row = UUID_RE.test(ref) ? rows.find((r) => r.id.toLowerCase() === ref.toLowerCase()) : (rows.length === 1 ? rows[0] : undefined);
    if (!row || row.operatingState !== "deactivated") return;
    const status = options.status ?? 409;
    throw new AgentDeactivatedError(
        options.message ?? (status === 403
            ? `${row.name} is deactivated. Reactivate it before it can act.`
            : `${row.name} is deactivated. Reactivate it to give it work.`),
        status,
    );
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

/** What deactivating one agent would pause or release, for the confirmation dialog. */
export type DeactivationImpact = {
    openTasks: { count: number; names: string[] };
    automations: { count: number; names: string[] };
    objectives: { count: number; names: string[] };
    isChosenApprover: boolean;
};

const IMPACT_NAME_LIMIT = 10;
const LIVE_OBJECTIVE_STATUSES = ["active", "blocked"] as const;

export async function deactivationImpact(companyId: string, agentId: string): Promise<DeactivationImpact> {
    const [taskCount, taskNames, automationCount, automationNames, objectiveCount, objectiveNames, companyRows, agentRows, selfRow] = await Promise.all([
        db.select({ n: count() }).from(tasks).where(and(
            eq(tasks.companyId, companyId), eq(tasks.assignedAgentId, agentId), isNull(tasks.deletedAt),
            inArray(tasks.state, [...VISIBLE_OPEN_TASK_STATES]),
        )),
        db.select({ id: tasks.id, taskType: tasks.taskType, inputJson: tasks.inputJson }).from(tasks).where(and(
            eq(tasks.companyId, companyId), eq(tasks.assignedAgentId, agentId), isNull(tasks.deletedAt),
            inArray(tasks.state, [...VISIBLE_OPEN_TASK_STATES]),
        )).orderBy(tasks.createdAt).limit(IMPACT_NAME_LIMIT),
        db.select({ n: count() }).from(pipelines).where(and(
            eq(pipelines.companyId, companyId), eq(pipelines.ownerAgentId, agentId), eq(pipelines.status, "active"), isNull(pipelines.deletedAt),
        )),
        db.select({ name: pipelines.name }).from(pipelines).where(and(
            eq(pipelines.companyId, companyId), eq(pipelines.ownerAgentId, agentId), eq(pipelines.status, "active"), isNull(pipelines.deletedAt),
        )).orderBy(pipelines.createdAt).limit(IMPACT_NAME_LIMIT),
        db.select({ n: count() }).from(agentObjectives).where(and(
            eq(agentObjectives.companyId, companyId), eq(agentObjectives.agentId, agentId),
            inArray(agentObjectives.status, [...LIVE_OBJECTIVE_STATUSES]), isNull(agentObjectives.deletedAt),
        )),
        db.select({ objective: agentObjectives.objective }).from(agentObjectives).where(and(
            eq(agentObjectives.companyId, companyId), eq(agentObjectives.agentId, agentId),
            inArray(agentObjectives.status, [...LIVE_OBJECTIVE_STATUSES]), isNull(agentObjectives.deletedAt),
        )).orderBy(agentObjectives.createdAt).limit(IMPACT_NAME_LIMIT),
        db.select({ settings: companies.approvalSettingsJson }).from(companies).where(eq(companies.id, companyId)).limit(1),
        db.select({ settings: agents.approvalSettingsJson }).from(agents).where(and(
            eq(agents.companyId, companyId), isNull(agents.deletedAt),
        )),
        db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, agentId), eq(agents.companyId, companyId), isNull(agents.deletedAt))).limit(1),
    ]);
    const namesChooser = (raw: unknown): boolean => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
        const value = raw as Record<string, unknown>;
        return value.mode === "agent" && value.agentId === agentId;
    };
    const teamApprovers = (companyRows[0]?.settings as { teamApprovers?: unknown } | null | undefined)?.teamApprovers;
    const chosenByCompany = Boolean(teamApprovers && typeof teamApprovers === "object" && !Array.isArray(teamApprovers)
        && Object.values(teamApprovers as Record<string, unknown>).some(namesChooser));
    const chosenByAgent = Boolean(selfRow[0]) && agentRows.some((row) => namesChooser(row.settings));
    return {
        openTasks: { count: Number(taskCount[0]?.n ?? 0), names: taskNames.map((t) => taskTitle({ inputJson: t.inputJson, taskType: t.taskType })).slice(0, IMPACT_NAME_LIMIT) },
        automations: { count: Number(automationCount[0]?.n ?? 0), names: automationNames.map((p) => p.name) },
        objectives: { count: Number(objectiveCount[0]?.n ?? 0), names: objectiveNames.map((o) => o.objective) },
        isChosenApprover: chosenByCompany || chosenByAgent,
    };
}

export type AgentRuntimeOutcome =
    | { action: "none" }
    | { action: "stopped" | "started" }
    | { action: "queued"; command: "stop_agent" | "start_agent"; jobId: string; hostId: string; hostName: string; hostOnline: boolean; needsUpdate: boolean }
    | { action: "failed"; message: string };

/** Stop the agent's runtime after a deactivation commits: best effort, reported to the UI. */
export async function stopAgentRuntime(
    input: { companyId: string; actor: AuditActor; agent: typeof agents.$inferSelect },
    deps: DeactivatedStopDeps = {},
): Promise<AgentRuntimeOutcome> {
    const { companyId, agent } = input;
    const userId = input.actor.type === "human" ? input.actor.id : null;
    if (agent.runtimeHostId && agent.runtimeProfile) {
        try {
            const outcome = await queueAgentRuntimeSwitch({ companyId, userId, command: "stop_agent", agent: { id: agent.id, runtimeHostId: agent.runtimeHostId, runtimeProfile: agent.runtimeProfile } });
            if (outcome.status === "queued") return { action: "queued", command: "stop_agent", ...outcome };
            return { action: "none" };
        } catch (error) {
            return { action: "failed", message: error instanceof Error ? error.message : "Could not queue the stop on the host" };
        }
    }
    if (agent.containerId) {
        const outcome = await stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: agent.containerId }, deps);
        if (outcome.action === "skipped") return { action: "none" };
        if (outcome.action === "failed") return { action: "failed", message: outcome.message };
        if (outcome.restart.action === "failed") return { action: "failed", message: outcome.restart.message };
        if (outcome.restart.action === "started" || outcome.restart.action === "queued") return outcome.restart;
        return { action: "stopped" };
    }
    return { action: "none" };
}

export type StartAgentRuntimeDeps = {
    docker?: (method: "GET", path: string) => Promise<{ code: number; data: unknown }>;
    start?: (containerId: string) => Promise<void>;
    recreate?: typeof recreateHermesContainer;
    /** The start is needed because a stop just ended at this time: do not reuse an earlier start. */
    afterStopAt?: number;
};

/** Start the agent's runtime after a reactivation commits: best effort, reported to the UI. */
export async function startAgentRuntime(
    input: { companyId: string; actor: AuditActor; agent: typeof agents.$inferSelect },
    deps: StartAgentRuntimeDeps = {},
): Promise<AgentRuntimeOutcome> {
    const { companyId, agent } = input;
    const userId = input.actor.type === "human" ? input.actor.id : null;
    if (agent.runtimeHostId && agent.runtimeProfile) {
        try {
            const outcome = await queueAgentRuntimeSwitch({ companyId, userId, command: "start_agent", agent: { id: agent.id, runtimeHostId: agent.runtimeHostId, runtimeProfile: agent.runtimeProfile } });
            if (outcome.status === "queued") return { action: "queued", command: "start_agent", ...outcome };
            return { action: "none" };
        } catch (error) {
            return { action: "failed", message: error instanceof Error ? error.message : "Could not queue the start on the host" };
        }
    }
    return shareRuntimeStart(agent.id, () => startLocalAgentRuntime(agent.id, deps), deps.afterStopAt !== undefined ? { afterStopAt: deps.afterStopAt } : {});
}

/** The local container branch of a start, on a fresh agent row read when its turn comes. */
async function startLocalAgentRuntime(agentId: string, deps: StartAgentRuntimeDeps): Promise<AgentRuntimeOutcome> {
    const [agent] = await db.select().from(agents).where(and(eq(agents.id, agentId), isNull(agents.deletedAt))).limit(1);
    if (!agent || agent.operatingState === "deactivated") return { action: "none" };
    const docker = deps.docker ?? dockerCall;
    const start = deps.start ?? startContainer;
    const recreate = deps.recreate ?? recreateHermesContainer;
    const localHermes = !agent.runtimeHostId && agent.provider === "hermes" && agent.deploymentMode === "local";
    const recreateOnReactivate = localHermes && runtimeRecreateRequested(agent.metadataJson);
    if (agent.containerId) {
        try {
            if (recreateOnReactivate) {
                const recreated = await recreate(agent.id, { image: HERMES_IMAGE });
                return recreated.success ? { action: "started" } : { action: "failed", message: recreated.message };
            }
            // A container left on an older image is recreated on the current one instead.
            const inspected = await docker("GET", `/containers/${agent.containerId}/json`);
            if (inspected.code === 404 && localHermes) {
                const recreated = await recreate(agent.id, { image: HERMES_IMAGE });
                return recreated.success ? { action: "started" } : { action: "failed", message: recreated.message };
            }
            const current = inspected.code === 200 ? (inspected.data as { Config?: { Image?: string } }).Config?.Image : null;
            if (inspected.code === 200 && current && current !== HERMES_IMAGE) {
                const recreated = await recreate(agent.id, { image: HERMES_IMAGE });
                return recreated.success ? { action: "started" } : { action: "failed", message: recreated.message };
            }
            await start(agent.containerId);
            return { action: "started" };
        } catch (error) {
            return { action: "failed", message: error instanceof Error ? error.message : "Could not start the container" };
        }
    }
    if (recreateOnReactivate) {
        try {
            const recreated = await recreate(agent.id, { image: HERMES_IMAGE });
            return recreated.success ? { action: "started" } : { action: "failed", message: recreated.message };
        } catch (error) {
            return { action: "failed", message: error instanceof Error ? error.message : "Could not start the container" };
        }
    }
    return { action: "none" };
}

/** Keep the last failed stop on the agent so its page can offer a retry. */
async function persistRuntimeStopOutcome(agentId: string, runtime: AgentRuntimeOutcome, previousMetadata: unknown): Promise<typeof agents.$inferSelect | null> {
    const failed = runtime.action === "failed";
    const hadFailure = Boolean(runtimeStopFailureOf(previousMetadata));
    if (!failed && !hadFailure) return null;
    if (failed) {
        // A reactivated (or deleted) agent must not get a stop failure on its page.
        const [current] = await db.select({ operatingState: agents.operatingState }).from(agents)
            .where(and(eq(agents.id, agentId), isNull(agents.deletedAt))).limit(1);
        if (!current || current.operatingState !== "deactivated") return null;
    }
    const runtimeStop = failed ? { failed: true, message: runtime.message, at: new Date().toISOString() } : null;
    const [updated] = await db.update(agents).set({
        metadataJson: sql`COALESCE(${agents.metadataJson}, '{}'::jsonb) || ${JSON.stringify({ runtimeStop })}::jsonb`,
    }).where(eq(agents.id, agentId)).returning();
    return updated ?? null;
}

/** Keep the last failed start on the agent so its page can offer a retry; clear it once a start works. */
async function persistRuntimeStartOutcome(agentId: string, runtime: AgentRuntimeOutcome, previousMetadata: unknown): Promise<typeof agents.$inferSelect | null> {
    const failed = runtime.action === "failed";
    const hadFailure = Boolean(runtimeStartFailureOf(previousMetadata));
    if (!failed && !hadFailure) return null;
    const runtimeStart = failed ? { failed: true, message: runtime.message, at: new Date().toISOString() } : null;
    const [updated] = await db.update(agents).set({
        metadataJson: sql`COALESCE(${agents.metadataJson}, '{}'::jsonb) || ${JSON.stringify({ runtimeStart })}::jsonb`,
    }).where(eq(agents.id, agentId)).returning();
    return updated ?? null;
}

/**
 * Deactivate an agent. One transaction: set the state, cancel open chat work
 * and queue an agent-wide kill, pause live objectives and its active
 * automations, release its task leases (assignees stay). Idempotent: an
 * already-deactivated agent writes nothing and records nothing. After commit,
 * the runtime is stopped best effort; calling deactivate again retries a stop
 * that failed.
 */
export async function deactivateAgent(input: {
    companyId: string;
    agentId: string;
    actor: AuditActor;
    reason?: string | null;
}, deps: DeactivatedStopDeps = {}): Promise<{ agent: typeof agents.$inferSelect; changed: boolean; runtime: AgentRuntimeOutcome }> {
    const reason = cleanReason(input.reason);
    const now = new Date();
    const result = await db.transaction(async (tx) => {
        const [agent] = await tx.select().from(agents).where(and(
            eq(agents.id, input.agentId), eq(agents.companyId, input.companyId), isNull(agents.deletedAt),
        )).for("update").limit(1);
        if (!agent) throw new AgentLifecycleError("agent_not_found", "Agent not found", 404);
        if (agent.operatingState === "deactivated") return { agent, changed: false as const, before: agent, counts: null, messages: [] as (typeof threadMessages.$inferSelect)[] };
        const [updated] = await tx.update(agents).set({
            operatingState: "deactivated",
            operatingStateChangedAt: now,
            operatingStateChangedBy: input.actor.type === "human" && input.actor.id ? input.actor.id : null,
            operatingStateReason: reason,
            metadataJson: sql`COALESCE(${agents.metadataJson}, '{}'::jsonb) || '{"runtimeStart":null}'::jsonb`,
        }).where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId))).returning();
        const { cancelAllAgentWork } = await import("@/lib/agent-control");
        const { ensureDirectThread } = await import("@/lib/control-plane");
        const cancelled = await cancelAllAgentWork(tx, input.companyId, input.agentId, null);
        const thread = await ensureDirectThread(input.companyId, input.agentId, null, tx);
        const [command] = await tx.insert(threadMessages).values({
            companyId: input.companyId, threadId: thread.id, targetAgentId: input.agentId, senderType: "system",
            senderId: input.actor.type === "human" && input.actor.id ? input.actor.id : null,
            text: "Stop requested; the agent was deactivated.",
            deliveryState: "queued",
            metadataJson: { runtimeControl: { action: "kill" } },
        }).returning();
        const pausedObjectives = await tx.update(agentObjectives).set({ status: "paused", nextRunAt: null, updatedAt: now }).where(and(
            eq(agentObjectives.companyId, input.companyId), eq(agentObjectives.agentId, input.agentId),
            inArray(agentObjectives.status, [...LIVE_OBJECTIVE_STATUSES]), isNull(agentObjectives.deletedAt),
        )).returning({ id: agentObjectives.id });
        const pausedPipelines = await tx.update(pipelines).set({
            status: "paused", pausedReason: "The agent that runs it was deactivated.", nextRunAt: null, updatedAt: now,
        }).where(and(
            eq(pipelines.companyId, input.companyId), eq(pipelines.ownerAgentId, input.agentId),
            eq(pipelines.status, "active"), isNull(pipelines.deletedAt),
        )).returning({ id: pipelines.id });
        const released = await tx.update(tasks).set({
            leaseOwner: null, leaseSession: null, leaseUntil: null, processingStartedAt: null, updatedAt: now,
        }).where(and(
            eq(tasks.companyId, input.companyId), eq(tasks.leaseOwner, input.agentId), isNull(tasks.deletedAt),
        )).returning({ id: tasks.id });
        return {
            agent: updated, changed: true as const, before: agent,
            counts: {
                openChatsCancelled: cancelled.length,
                objectivesPaused: pausedObjectives.length,
                pipelinesPaused: pausedPipelines.length,
                leasesReleased: released.length,
            },
            messages: [...cancelled, command],
        };
    });
    if (!result.changed) {
        // Idempotent state write, but a stop that failed (or was never done)
        // is retried each time deactivate is called.
        const runtime = await stopAgentRuntime({ companyId: input.companyId, actor: input.actor, agent: result.agent }, deps);
        const agent = await persistRuntimeStopOutcome(result.agent.id, runtime, result.agent.metadataJson).catch(() => null);
        return { agent: agent ?? result.agent, changed: false, runtime };
    }
    await recordAudit({
        companyId: input.companyId, actor: input.actor, action: "agent.deactivated",
        target: { type: "agent", id: input.agentId },
        before: { operatingState: result.before.operatingState },
        after: { operatingState: "deactivated", ...result.counts },
        meta: { label: result.agent.name, ...(reason ? { reason } : {}) },
    });
    void broadcastMcpEvent(input.companyId, { type: "agent_updated", agent: { id: result.agent.id, operatingState: result.agent.operatingState } }).catch(() => {});
    for (const message of result.messages) {
        void broadcastMcpEvent(input.companyId, { type: "thread_message", threadId: message.threadId, message }).catch(() => {});
    }
    const runtime = await stopAgentRuntime({ companyId: input.companyId, actor: input.actor, agent: result.agent }, deps);
    const agent = await persistRuntimeStopOutcome(result.agent.id, runtime, result.agent.metadataJson).catch(() => null);
    return { agent: agent ?? result.agent, changed: true, runtime };
}

/**
 * Reactivate an agent: sets operating_state back to active and nothing else
 * (its automations and objectives stay paused). An unacknowledged kill is
 * cancelled so it cannot arrive after reactivation. Idempotent. After commit
 * the runtime is started best effort.
 */
export async function reactivateAgent(input: {
    companyId: string;
    agentId: string;
    actor: AuditActor;
}, deps: StartAgentRuntimeDeps = {}): Promise<{ agent: typeof agents.$inferSelect; changed: boolean; runtime: AgentRuntimeOutcome }> {
    const now = new Date();
    const result = await db.transaction(async (tx) => {
        const [agent] = await tx.select().from(agents).where(and(
            eq(agents.id, input.agentId), eq(agents.companyId, input.companyId), isNull(agents.deletedAt),
        )).for("update").limit(1);
        if (!agent) throw new AgentLifecycleError("agent_not_found", "Agent not found", 404);
        if (agent.operatingState !== "deactivated") {
            return { agent, changed: false as const, before: agent, messages: [] as (typeof threadMessages.$inferSelect)[], retryStart: Boolean(runtimeStartFailureOf(agent.metadataJson)) };
        }
        const [updated] = await tx.update(agents).set({
            operatingState: "active",
            operatingStateChangedAt: now,
            operatingStateChangedBy: input.actor.type === "human" && input.actor.id ? input.actor.id : null,
            operatingStateReason: null,
        }).where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId))).returning();
        // A kill the runtime never acknowledged must not arrive after it came back.
        const cancelled = await tx.update(threadMessages).set({ deliveryState: "cancelled" }).where(and(
            eq(threadMessages.companyId, input.companyId),
            eq(threadMessages.targetAgentId, input.agentId),
            eq(threadMessages.senderType, "system"),
            eq(threadMessages.deliveryState, "queued"),
            sql`${threadMessages.metadataJson}->'runtimeControl'->>'action' = 'kill'`,
        )).returning();
        return { agent: updated, changed: true as const, before: agent, messages: cancelled, retryStart: false };
    });
    if (!result.changed) {
        if (!result.retryStart) return { agent: result.agent, changed: false, runtime: { action: "none" } };
        const runtime = await startAgentRuntime({ companyId: input.companyId, actor: input.actor, agent: result.agent }, deps);
        const agent = await persistRuntimeStartOutcome(result.agent.id, runtime, result.agent.metadataJson).catch(() => null);
        return { agent: agent ?? result.agent, changed: false, runtime };
    }
    await recordAudit({
        companyId: input.companyId, actor: input.actor, action: "agent.reactivated",
        target: { type: "agent", id: input.agentId },
        before: { operatingState: result.before.operatingState },
        after: { operatingState: "active" },
        meta: { label: result.agent.name },
    });
    void broadcastMcpEvent(input.companyId, { type: "agent_updated", agent: { id: result.agent.id, operatingState: result.agent.operatingState } }).catch(() => {});
    for (const message of result.messages) {
        void broadcastMcpEvent(input.companyId, { type: "thread_message", threadId: message.threadId, message }).catch(() => {});
    }
    const runtime = await startAgentRuntime({ companyId: input.companyId, actor: input.actor, agent: result.agent }, deps);
    const agent = await persistRuntimeStartOutcome(result.agent.id, runtime, result.agent.metadataJson).catch(() => null);
    return { agent: agent ?? result.agent, changed: true, runtime };
}

/**
 * Start an agent's runtime again after a concurrent stop finished it while the agent was being
 * reactivated (the stop sweep's race recovery). Uses the same start path as reactivation. An
 * agent that is deactivated again (or deleted) is left alone.
 */
export async function restartReactivatedAgentRuntime(agentId: string, deps: StartAgentRuntimeDeps = {}): Promise<AgentRuntimeOutcome> {
    const [agent] = await db.select().from(agents).where(and(eq(agents.id, agentId), isNull(agents.deletedAt))).limit(1);
    if (!agent || agent.operatingState === "deactivated") return { action: "none" };
    return startAgentRuntime({ companyId: agent.companyId, actor: SYSTEM_ACTOR, agent }, deps);
}
