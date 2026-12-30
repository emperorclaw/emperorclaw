import { and, count, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { Pool } from "pg";
import { UTC_SESSION_OPTIONS } from "@/db/pg-utc";
import { db } from "@/db";
import { agentSessions, agents, tasks, threadMessages } from "@/db/schema";
import { notifyAgentDown } from "./notifications";
import { runDailyRoutines } from "./agent-routines";
import { runStallSweep } from "./stall-sweep";
import { runScheduledRetention } from "./retention";
import { escalateStaleApprovals, expireStaleApprovals } from "./approvals";
import { runObjectiveFollowups } from "./agent-objective";
import { flushPendingAgentWakes } from "./task-wake";
import { reconcileOrganizationNotes } from "./organization-note";
import { deliverRequestCallbacks } from "./agent-requests";
import { runStarterDoctrineUpgrades } from "./starter-knowledge";
import { SLA_TRACKED_TASK_STATES } from "./task-state";
import { broadcastMcpEvent } from "./pubsub";
import { runDateRules } from "./automation-rules";
import { runScheduledPipelines, schedulerDisabledInThisProcess } from "./pipeline-runs";
import { stopDeactivatedManagedContainers } from "./hermes-provisioning";

const CHECKIN_DEADLINE_MS = 30_000;
const LIFECYCLE_INTERVAL_MS = 15_000;
const ADVISORY_LOCK_ID = 20261011;
const MAX_WAKE_ATTEMPTS = 3;
/** Runtimes heartbeat every ~60s; this long without one means the agent is down. */
export const AGENT_OFFLINE_AFTER_MS = 5 * 60 * 1000;
/** The stall sweep is a heavier query; run it on its own, slower cadence. */
const STALL_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

export function stallSweepIntervalMs(env: Record<string, string | undefined> = process.env): number {
    const value = Number(env.EMPEROR_STALL_SWEEP_INTERVAL_MS);
    return Number.isFinite(value) && value >= 60_000 ? value : STALL_SWEEP_INTERVAL_MS;
}

/** Data retention is heavy and hourly; env-configurable, `0` disables it. */
const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

export function retentionIntervalMs(env: Record<string, string | undefined> = process.env): number {
    const value = Number(env.EMPEROR_RETENTION_INTERVAL_MS);
    return Number.isFinite(value) && value >= 0 ? value : RETENTION_INTERVAL_MS;
}

let isLifecycleMonitorRunning = false;
let lastRoutineCheck = 0;
let lastStallSweepCheck = 0;
let lastObjectiveCheck = 0;
let lastCallbackCheck = 0;
let lastRetentionCheck = 0;
let lastPipelineScheduleCheck = 0;
let lastDateRuleCheck = 0;
let lastApprovalEscalationCheck = 0;

const pool = new Pool({
  connectionString: process.env.POSTGRES_CONNECTION_STRING,
  options: UTC_SESSION_OPTIONS,
});

export function nextCheckinDeadline(from = new Date()) {
  return new Date(from.getTime() + CHECKIN_DEADLINE_MS);
}

export function startLifecycleMonitor() {
  if (isLifecycleMonitorRunning) return;
  isLifecycleMonitorRunning = true;
  console.log("Starting Emperor Claw lifecycle monitor...");
  void runLifecycleMonitor();
  setInterval(() => {
    void runLifecycleMonitor();
  }, LIFECYCLE_INTERVAL_MS);
}

async function runLifecycleMonitor() {
  const client = await pool.connect();
  try {
    const lockRes = await client.query(
      "SELECT pg_try_advisory_lock($1) as locked",
      [ADVISORY_LOCK_ID],
    );
    if (!lockRes.rows[0].locked) return;

    const now = new Date();
    await markSilentAgentsOffline(now);
    // Stops of deactivated local containers are retried here (bounded and
    // overlap-guarded in the sweep); cheap when there are none. Never await a
    // slow stop here: the next tick skips while the sweep is still in flight.
    void stopDeactivatedManagedContainers().catch((error) => console.error("Deactivated runtime stop retry failed:", error));
    // The daily agent review: checked about once a minute, sent once per day.
    if (now.getTime() - lastRoutineCheck >= 60_000) {
      lastRoutineCheck = now.getTime();
      await runDailyRoutines(now).catch((error) => console.error("Daily review failed:", error));
      // Coalesced assignment wakes flush here (cheap — SQL filters to agents
      // with a non-empty pending queue).
      await flushPendingAgentWakes(now).catch((error) => console.error("Wake flush failed:", error));
    }
    // The stale-task sweep is a heavier query; it runs on its own slower cadence
    // (env-configurable), never on the 60s tick.
    if (now.getTime() - lastStallSweepCheck >= stallSweepIntervalMs()) {
      lastStallSweepCheck = now.getTime();
      await runStallSweep(now).catch((error) => console.error("Stall sweep failed:", error));
      // Stale external approvals (send/publish/spend/delete) expire on the same
      // slower cadence: an action nobody decided within the TTL must not stay
      // approvable. Idempotent — the update is guarded on `pending`.
      await expireStaleApprovals(now).catch((error) => console.error("Approval expiry failed:", error));
      // The starter-doctrine rollout shares the slow cadence: it is idempotent
      // per company and cheap when every company is already up to date.
      await runStarterDoctrineUpgrades().catch((error) => console.error("Starter doctrine upgrade failed:", error));
      // The generated org chart note heals here if a debounced refresh was lost to a restart.
      await reconcileOrganizationNotes().catch((error) => console.error("Org chart note reconcile failed:", error));
    }
    // Data retention: prune expired high-volume rows in bounded batches. It
    // runs hourly by default and is disabled with EMPEROR_RETENTION_INTERVAL_MS=0.
    // One instance at a time (runScheduledRetention takes its own xact lock); a
    // failure is logged and never breaks this loop.
    const retentionInterval = retentionIntervalMs();
    if (retentionInterval > 0 && now.getTime() - lastRetentionCheck >= retentionInterval) {
      lastRetentionCheck = now.getTime();
      await runScheduledRetention(now).catch((error) => console.error("Retention run failed:", error));
    }
    // Persistent objectives: post the next scheduled private prompt when due.
    // The sweep itself is advisory-locked and overlap-checked, so a 60s tick is
    // safe across instances and never stacks prompts on a busy agent.
    if (now.getTime() - lastObjectiveCheck >= 60_000) {
      lastObjectiveCheck = now.getTime();
      await runObjectiveFollowups(now).catch((error) => console.error("Objective followups failed:", error));
    }
    // Approval routing: an ask its approver left undecided past the company's
    // escalation time (minutes, default 30) moves up the chain. Once a minute;
    // guarded on pending + the current level, so it is safe to repeat.
    if (now.getTime() - lastApprovalEscalationCheck >= 60_000) {
      lastApprovalEscalationCheck = now.getTime();
      await escalateStaleApprovals(now).catch((error) => console.error("Approval escalation failed:", error));
    }
    // Emperor-scheduled automations: fire the due cron slots. Each slot is
    // claimed with a compare-and-set on pipelines.next_run_at, so this stays
    // correct even if two instances ever ran the tick at once.
    if (!schedulerDisabledInThisProcess() && now.getTime() - lastPipelineScheduleCheck >= 60_000) {
      lastPipelineScheduleCheck = now.getTime();
      await runScheduledPipelines(now).catch((error) => console.error("Automation scheduler failed:", error));
      // Date reminders ("30 days before the renewal"): dates have days, not minutes.
      if (now.getTime() - lastDateRuleCheck >= 10 * 60_000) {
        lastDateRuleCheck = now.getTime();
        await runDateRules(now).catch((error) => console.error("Date rules failed:", error));
      }
    }
    // Requests from other platforms: post status callbacks (cheap when none).
    if (now.getTime() - lastCallbackCheck >= 15_000) {
      lastCallbackCheck = now.getTime();
      await deliverRequestCallbacks(now).catch((error) => console.error("Request callbacks failed:", error));
    }
    const staleSessions = await db.select().from(agentSessions).where(and(
      or(
        eq(agentSessions.status, "starting"),
        eq(agentSessions.status, "active"),
        eq(agentSessions.status, "degraded"),
      ),
      lt(agentSessions.checkinDeadlineAt, now),
      isNull(agentSessions.endedAt),
    ));

    for (const session of staleSessions) {
      if ((session.wakeAttempts || 0) + 1 >= (session.maxWakeAttempts || MAX_WAKE_ATTEMPTS)) {
        const [updatedSession] = await db.update(agentSessions).set({
          status: "degraded",
          checkinDeadlineAt: null,
          wakeAttempts: session.maxWakeAttempts || MAX_WAKE_ATTEMPTS,
          lastProvisionError: "Agent did not check in before the deadline.",
        }).where(eq(agentSessions.id, session.id)).returning();

        const activeHealthySessions = await db.select({ id: agentSessions.id }).from(agentSessions).where(and(
          eq(agentSessions.agentId, session.agentId),
          eq(agentSessions.companyId, session.companyId),
          eq(agentSessions.status, "active"),
          isNull(agentSessions.endedAt),
        )).limit(1);

        if (activeHealthySessions.length === 0) {
          await db.update(agents).set({
            status: "offline",
          }).where(and(eq(agents.id, session.agentId), eq(agents.companyId, session.companyId)));
        }

        await broadcastMcpEvent(session.companyId, {
          type: "runtime_session_degraded",
          session: updatedSession,
        });
        continue;
      }

      const [updatedSession] = await db.update(agentSessions).set({
        status: "degraded",
        wakeAttempts: (session.wakeAttempts || 0) + 1,
        checkinDeadlineAt: nextCheckinDeadline(now),
        lastWakeAt: now,
        lastProvisionError: `Check-in deadline missed. Retry ${(session.wakeAttempts || 0) + 1}/${session.maxWakeAttempts || MAX_WAKE_ATTEMPTS}.`,
      }).where(eq(agentSessions.id, session.id)).returning();

      await broadcastMcpEvent(session.companyId, {
        type: "runtime_checkin_retry",
        session: updatedSession,
      });
    }
  } catch (error) {
    console.error("Lifecycle monitor error:", error);
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [ADVISORY_LOCK_ID]);
    } catch (unlockError) {
      console.error("Lifecycle unlock error:", unlockError);
    }
    client.release();
  }
}

/**
 * Agents that stopped heartbeating are offline. Without this, an agent whose
 * runtime died kept showing "online" forever. When it goes down with work
 * waiting (open tasks, or messages addressed to it), owners and admins are
 * notified once.
 */
export async function markSilentAgentsOffline(now = new Date()) {
    const cutoff = new Date(now.getTime() - AGENT_OFFLINE_AFTER_MS);
    const silent = await db.update(agents).set({ status: "offline" }).where(and(
        eq(agents.status, "online"),
        isNull(agents.deletedAt),
        or(isNull(agents.lastSeenAt), lt(agents.lastSeenAt, cutoff)),
        // Freshly created agents get a grace period before their first heartbeat.
        lt(agents.createdAt, cutoff),
    )).returning({ id: agents.id, name: agents.name, companyId: agents.companyId });

    for (const agent of silent) {
        await broadcastMcpEvent(agent.companyId, { type: "agent_status", agentId: agent.id, status: "offline" });
        const [[openTasks], [waiting]] = await Promise.all([
            db.select({ value: count() }).from(tasks).where(and(
                eq(tasks.companyId, agent.companyId),
                eq(tasks.assignedAgentId, agent.id),
                inArray(tasks.state, [...SLA_TRACKED_TASK_STATES]),
                isNull(tasks.deletedAt),
            )),
            db.select({ value: count() }).from(threadMessages).where(and(
                eq(threadMessages.companyId, agent.companyId),
                eq(threadMessages.targetAgentId, agent.id),
                inArray(threadMessages.senderType, ["human", "system"]),
                inArray(threadMessages.deliveryState, ["queued", "seen", "acting"]),
                sql`NOT (${threadMessages.metadataJson} ? 'runtimeControl')`,
            )),
        ]);
        const pending = { openTasks: Number(openTasks?.value) || 0, waitingMessages: Number(waiting?.value) || 0 };
        if (pending.openTasks + pending.waitingMessages > 0) await notifyAgentDown(agent.companyId, agent, pending);
    }
    return silent.length;
}

/**
 * Any call from an agent's runtime proves it is alive — not only explicit
 * heartbeats. A long turn sends typing/status updates but no heartbeat for
 * minutes, and must not read as "down". Cheap: one indexed UPDATE that only
 * writes when the last sign of life is older than 30 seconds.
 */
export async function touchAgentLiveness(companyId: string, agentId: string) {
    try {
        await db.update(agents).set({ lastSeenAt: new Date(), status: "online" }).where(and(
            eq(agents.id, agentId),
            eq(agents.companyId, companyId),
            isNull(agents.deletedAt),
            ne(agents.operatingState, "deactivated"),
            or(isNull(agents.lastSeenAt), lt(agents.lastSeenAt, new Date(Date.now() - 30_000))),
        ));
    } catch {
        /* liveness is best-effort */
    }
}
