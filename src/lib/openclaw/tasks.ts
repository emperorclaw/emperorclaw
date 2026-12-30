import { randomUUID } from "crypto";
import { and, asc, desc, eq, inArray, isNull, notInArray, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import {
  agents,
  approvalTaskLinks,
  approvals,
  projects,
  recurringTaskDefinitions,
  taskEvents,
  tasks,
} from "@/db/schema";
import { createApprovalRequest, getLatestPendingApproval, taskHasPendingApproval } from "@/lib/approvals";
import { normalizeAgentRef, resolveAgentId } from "@/lib/mcp";
import { assertAgentTakesWork } from "@/lib/agent-lifecycle";
import { taskAssignmentDenial, taskStateChangeDenial, validateTaskStateTransition } from "@/lib/project-workflow";
import { broadcastMcpEvent } from "@/lib/pubsub";
import { isTerminalTaskState, normalizeTaskState, TASK_STATES, TERMINAL_TASK_STATES, type PersistedTaskState, type TaskState } from "@/lib/task-state";
import { normalizeTaskSpec } from "@/lib/openclaw/task-spec";
import { getTaskAssignee, resolveTaskAssignee } from "@/lib/task-assignee";
import { getAgentScope, getAllowedProjectIds, isProjectAllowed, scopeCondition } from "@/lib/agent-scope";
import { notifyTaskAssigned } from "@/lib/notifications";
import { wakeAgentOnTaskAssignment } from "@/lib/task-wake";
import { queueTaskOutcomeReport } from "@/lib/organization-routing";
import { recordTaskChange, SYSTEM_ACTOR, type AuditActor } from "@/lib/audit";
import { lengthError, TASK_TITLE_MAX } from "@/lib/input-limits";

type ClaimTaskInput = {
  companyId: string;
  agentId: string;
  strictOwnerRole?: boolean;
  allowedRoles?: string[];
  /**
   * Session identity to record as the lease owner. Defaults to the agent, which
   * cannot distinguish two sessions of the same agent.
   */
  owner?: string | null;
};

type CreateTaskInput = {
  companyId: string;
  projectId: string;
  taskType: string;
  templateVersion?: string | null;
  contractVersion?: string | null;
  inputJson?: Record<string, unknown> | null;
  priority?: number;
  proofRequired?: boolean;
  humanApprovalRequired?: boolean;
  proofTypesJson?: unknown;
  blockedByTaskIds?: string[];
  taskKind?: string;
  recurringTaskDefinitionId?: string | null;
  source?: string;
  assignee?: unknown;
  assignedAgentId?: string | null;
  actorType?: "agent" | "human" | "system";
  actorId?: string | null;
  /**
   * Set to false when the caller posts its own targeted brief for this task
   * (agent requests, onboarding first job): the generic assignment wake would
   * be a second message for the same event.
   */
  wake?: boolean;
};

type FinalizeTaskInput = {
  companyId: string;
  taskId: string;
  agentId: string;
  state: unknown;
  outputJson?: unknown;
  comment?: string | null;
  approvalRationale?: string | null;
  confidence?: number;
};

type AssignTaskInput = {
  /** Session identity for claim mode; defaults to the agent id. */
  owner?: string | null;
  companyId: string;
  taskId: string;
  agentId: string;
  mode?: "assign" | "claim";
  /** Who assigned it, for the activity log (default: the claiming or acting agent). */
  actor?: AuditActor;
  /** Authenticated caller, distinct from the target agent. */
  actorAgentId?: string | null;
};

type UpdateTaskInput = {
  companyId: string;
  taskId: string;
  title?: string;
  goal?: string;
  priority?: number;
  assignee?: unknown;
  assignedAgentId?: string | null;
  state?: unknown;
  inputJson?: Record<string, unknown> | null;
  /** Required when moving a task into `blocked`; cleared when it leaves. */
  blockedReason?: string | null;
  /**
   * Replace the task's dependencies. `undefined` leaves them alone and `[]`
   * clears them. Typed `unknown` on purpose: the route hands over what the
   * client sent and `resolveBlockedByTaskIds` refuses a malformed list instead
   * of filtering it into something the caller never asked for.
   */
  blockedByTaskIds?: unknown;
  actorType?: "agent" | "human" | "system";
  actorId?: string | null;
  /** Overrides actorType/actorId in the activity log (an MCP token id). */
  actor?: AuditActor;
};

/** A task blocked by more than this is a plan, not a dependency list. */
export const TASK_MAX_DEPENDENCIES = 50;

type BlockedByResolution =
  | { ok: true; ids: string[] }
  | { ok: false; error: string };

/**
 * Normalizes a `blockedByTaskIds` write and refuses everything that would make
 * the dependency graph a lie:
 *
 * - a malformed list (not an array, or entries that are not ids);
 * - an id outside this company or already deleted — the claim guard joins the
 *   dependency to the task row, so a dangling id silently blocks nothing while
 *   the board claims the task is waiting;
 * - the task itself;
 * - a cycle, which would keep every task in it unclaimable with no way to see
 *   why from the board.
 *
 * The company's task rows are read in one query: the graph is one row per task
 * and the cycle check needs the whole graph anyway, so that same read answers
 * existence and ownership too.
 */
export async function resolveBlockedByTaskIds(input: {
  companyId: string;
  taskId: string;
  raw: unknown;
}): Promise<BlockedByResolution> {
  if (!Array.isArray(input.raw)) {
    return { ok: false, error: "blockedByTaskIds must be an array of task ids." };
  }

  const ids: string[] = [];
  for (const value of input.raw) {
    if (typeof value !== "string" || !value.trim()) {
      return { ok: false, error: "blockedByTaskIds must contain task ids only." };
    }
    const id = value.trim();
    if (!ids.includes(id)) ids.push(id);
  }

  if (ids.length > TASK_MAX_DEPENDENCIES) {
    return { ok: false, error: `A task can be blocked by at most ${TASK_MAX_DEPENDENCIES} tasks.` };
  }
  if (ids.includes(input.taskId)) {
    return { ok: false, error: "A task cannot be blocked by itself." };
  }
  if (ids.length === 0) {
    return { ok: true, ids };
  }

  const graph = new Map<string, string[]>();
  const rows = await db.select({
    id: tasks.id,
    blockedByTaskIds: tasks.blockedByTaskIds,
  }).from(tasks).where(
    and(eq(tasks.companyId, input.companyId), isNull(tasks.deletedAt)),
  );
  for (const row of rows) {
    graph.set(row.id, dependencyIds(row.blockedByTaskIds));
  }

  const missing = ids.filter((id) => !graph.has(id));
  if (missing.length > 0) {
    return { ok: false, error: `Blocked-by task not found in this company: ${missing.join(", ")}` };
  }

  graph.set(input.taskId, ids);
  const cycle = findDependencyCycle(input.taskId, graph);
  if (cycle) {
    return { ok: false, error: `Dependency cycle: ${cycle.join(" -> ")}` };
  }

  return { ok: true, ids };
}

function dependencyIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * Walks task -> blocked-by edges from `start` and returns the closed path when
 * `start` is reachable from itself, or null. `visited` keeps it linear on a
 * diamond-shaped graph.
 */
function findDependencyCycle(start: string, graph: Map<string, string[]>): string[] | null {
  const path: string[] = [start];
  const onPath = new Set<string>([start]);
  const visited = new Set<string>();

  const walk = (id: string): string[] | null => {
    for (const next of graph.get(id) ?? []) {
      if (next === start) return [...path, start];
      if (onPath.has(next) || visited.has(next)) continue;
      visited.add(next);
      path.push(next);
      onPath.add(next);
      const cycle = walk(next);
      if (cycle) return cycle;
      path.pop();
      onPath.delete(next);
    }
    return null;
  };

  return walk(start);
}

export async function claimNextTaskForAgent(input: ClaimTaskInput) {
  const strictOwnerRole = input.strictOwnerRole !== false;
  const allowedRoles = Array.isArray(input.allowedRoles) ? input.allowedRoles : [];
  const internalAgentId = await resolveAgentId(input.companyId, input.agentId);
  await assertAgentTakesWork(input.companyId, internalAgentId, { status: 409 });
  const leaseSession = normalizeLeaseSession(input.owner);

  const [agent] = await db.select({
    id: agents.id,
    role: agents.role,
  }).from(agents).where(
    and(eq(agents.companyId, input.companyId), eq(agents.id, internalAgentId), isNull(agents.deletedAt)),
  ).limit(1);

  if (!agent) {
    throw new Error("Agent not found");
  }

  const agentRole = agent.role || null;
  if (allowedRoles.length > 0 && (!agentRole || !allowedRoles.includes(agentRole))) {
    return { message: "No tasks available for this role policy", task: null };
  }

  // Restricted agents may only claim tasks under their scoped projects.
  const scope = await getAgentScope(input.companyId, internalAgentId);
  const allowedProjectIds = await getAllowedProjectIds(input.companyId, scope);
  const projectScopeSql = allowedProjectIds === null
    ? sql`true`
    : allowedProjectIds.size === 0
      ? sql`false`
      : sql`t.project_id = ANY(ARRAY[${sql.join([...allowedProjectIds].map((id) => sql`${id}::uuid`), sql`, `)}])`;

  const result = await db.execute(sql`
    UPDATE tasks
    SET
      state = ${TASK_STATES.inProgress},
      assigned_agent_id = ${internalAgentId},
      assigned_member_id = NULL,
      lease_owner = ${internalAgentId},
      lease_session = ${leaseSession},
      lease_until = NOW() + make_interval(secs => ${TASK_LEASE_DEFAULT_TTL_SECONDS}::int),
      processing_started_at = NOW(),
      updated_at = NOW()
    WHERE id = (
      SELECT t.id FROM tasks t
      WHERE t.company_id = ${input.companyId}
        AND (
          t.state = ${TASK_STATES.inbox}
          OR (
            t.state = ${TASK_STATES.inProgress}
            AND t.assigned_agent_id = ${internalAgentId}
            AND t.lease_until IS NULL
          )
        )
        AND t.deleted_at IS NULL
        AND t.assigned_member_id IS NULL
        AND (t.assigned_agent_id IS NULL OR t.assigned_agent_id = ${internalAgentId})
        AND ${projectScopeSql}
        AND (
          ${strictOwnerRole === false} = true
          OR COALESCE(t.input_json->>'ownerRole', '') = ''
          OR t.input_json->>'ownerRole' = COALESCE(${agentRole}, '')
        )
        AND (
          jsonb_array_length(t.blocked_by_task_ids) = 0
          OR NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(t.blocked_by_task_ids) AS blocked_id
            JOIN tasks b ON b.id = blocked_id::uuid
            WHERE b.state != 'done'
          )
        )
        AND (
          COALESCE((
            SELECT COUNT(DISTINCT t2.assigned_agent_id)
            FROM tasks t2
            WHERE t2.company_id = t.company_id
              AND t2.project_id = t.project_id
              AND t2.state = ${TASK_STATES.inProgress}
              AND t2.assigned_agent_id IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM agents da
                WHERE da.id = t2.assigned_agent_id
                  AND da.operating_state = 'deactivated'
              )
          ), 0) < COALESCE((
            SELECT p.max_active_agents
            FROM projects p
            WHERE p.id = t.project_id
          ), 9999)
        )
      ORDER BY t.priority DESC, t.created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING *;
  `);

  if (!result.rows || result.rows.length === 0) {
    return { message: "No tasks available", task: null };
  }

  // RETURNING * also carries the SQL-only search_vector column (migration
  // 0064); it is an index, never part of the task the agent sees.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { search_vector: _searchVector, ...task } = result.rows[0] as Record<string, unknown>;
  await db.insert(taskEvents).values({
    companyId: input.companyId,
    taskId: String(task.id),
    eventType: "task_claimed",
    actorType: "agent",
    actorId: internalAgentId,
  });
  await recordTaskChange(input.companyId, { type: "agent", id: internalAgentId }, { id: String(task.id), assignedAgentId: internalAgentId }, { id: String(task.id), projectId: task.project_id as string, taskType: task.task_type as string, state: task.state as string, assignedAgentId: internalAgentId, inputJson: task.input_json });

  await broadcastMcpEvent(input.companyId, { type: "task_updated", task });
  return { message: "Task claimed successfully", task };
}

export async function assignTaskToAgent(input: AssignTaskInput) {
  const internalAgentId = await resolveAgentId(input.companyId, input.agentId);
  const mode = input.mode === "claim" ? "claim" : "assign";
  await assertAgentTakesWork(input.companyId, internalAgentId, { status: 409 });

  const [existingTask] = await db.select().from(tasks).where(
    and(eq(tasks.id, input.taskId), eq(tasks.companyId, input.companyId), isNull(tasks.deletedAt)),
  ).limit(1);

  if (!existingTask) {
    return { status: 404 as const, error: "Task not found" };
  }

  const scope = await getAgentScope(input.companyId, internalAgentId);
  const allowedProjectIds = await getAllowedProjectIds(input.companyId, scope);
  if (allowedProjectIds !== null && !allowedProjectIds.has(existingTask.projectId)) {
    return { status: 403 as const, error: "Task's project is outside this agent's scope" };
  }

  const state = mode === "claim" ? TASK_STATES.inProgress : existingTask.state;
  const now = new Date();
  const sameAgent = existingTask.assignedAgentId === internalAgentId && !existingTask.assignedMemberId;
  const leaseOwner = mode === "claim"
    ? internalAgentId
    : sameAgent
      ? existingTask.leaseOwner
      : null;
  const leaseSession = mode === "claim"
    ? normalizeLeaseSession(input.owner)
    : sameAgent
      ? existingTask.leaseSession
      : null;
  const leaseUntil = mode === "claim"
    ? new Date(now.getTime() + 10 * 60 * 1000)
    : sameAgent
      ? existingTask.leaseUntil
      : null;

  const [task] = await db.update(tasks).set({
    assignedAgentId: internalAgentId,
    assignedMemberId: null,
    state,
    leaseOwner,
    leaseSession,
    leaseUntil,
    processingStartedAt: mode === "claim" ? (existingTask.processingStartedAt || now) : existingTask.processingStartedAt,
    updatedAt: now,
  }).where(
    and(eq(tasks.id, input.taskId), eq(tasks.companyId, input.companyId)),
  ).returning();

  await db.insert(taskEvents).values({
    companyId: input.companyId,
    taskId: input.taskId,
    eventType: mode === "claim" ? "task_claimed" : "task_assigned",
    actorType: mode === "claim" || input.actorAgentId ? "agent" : "system",
    actorId: mode === "claim" ? internalAgentId : input.actorAgentId ?? null,
    payloadJson: {
      mode,
      assignedAgentId: internalAgentId,
      previousState: existingTask.state,
      nextState: task.state,
    },
  });
  await recordTaskChange(input.companyId, input.actor ?? (mode === "claim" ? { type: "agent", id: internalAgentId } : input.actorAgentId ? { type: "agent", id: input.actorAgentId } : SYSTEM_ACTOR), existingTask, task);

  await broadcastMcpEvent(input.companyId, { type: "task_updated", task });
  // "claim" is the claiming agent taking it for itself (no wake); an explicit
  // "assign" of a task to a *different* agent wakes the new owner.
  if (mode !== "claim" && existingTask.assignedAgentId !== internalAgentId) {
    await wakeAgentOnTaskAssignment({
      companyId: input.companyId,
      task,
      actorAgentId: input.actorAgentId,
      reason: existingTask.assignedAgentId ? "reassigned" : "assigned",
    });
  }
  return { status: 200 as const, task };
}

/** The agent behind an update: the explicit actor, else the audit actor (MCP passes only that). */
function actorAgentIdOf(input: Pick<UpdateTaskInput, "actorType" | "actorId" | "actor">): string | null {
  if (input.actorType === "agent") return input.actorId ?? null;
  return input.actor?.type === "agent" ? input.actor.id ?? null : null;
}

export async function updateTaskForCompany(input: UpdateTaskInput) {
  const [existingTask] = await db.select().from(tasks).where(
    and(eq(tasks.id, input.taskId), eq(tasks.companyId, input.companyId), isNull(tasks.deletedAt)),
  ).limit(1);

  if (!existingTask) {
    return { status: 404 as const, error: "Task not found" };
  }

  const assignmentWasRequested = input.assignee !== undefined || input.assignedAgentId !== undefined;
  let resolvedAssignedAgentId = existingTask.assignedAgentId;
  let resolvedAssignedMemberId = existingTask.assignedMemberId;

  if (input.assignee !== undefined) {
    const resolved = await resolveTaskAssignee(input.companyId, input.assignee);
    resolvedAssignedAgentId = resolved.assignedAgentId;
    resolvedAssignedMemberId = resolved.assignedMemberId;
  } else if (typeof input.assignedAgentId === "string" && normalizeAgentRef(input.assignedAgentId)) {
    const resolved = await resolveTaskAssignee(input.companyId, {
      type: "agent",
      id: normalizeAgentRef(input.assignedAgentId),
    });
    resolvedAssignedAgentId = resolved.assignedAgentId;
    resolvedAssignedMemberId = null;
  } else if (input.assignedAgentId === null) {
    resolvedAssignedAgentId = null;
    resolvedAssignedMemberId = null;
  }

  const normalizedState = input.state === undefined ? existingTask.state : normalizeTaskState(input.state);
  if (input.state !== undefined && !normalizedState) {
    return { status: 400 as const, error: "Invalid state" };
  }

  // A done/failed/dead-letter task is terminal on this path too: only the
  // dedicated finalize/approval flows may close work, never a reopen edit.
  if (normalizedState && normalizedState !== existingTask.state && isTerminalTaskState(existingTask.state as PersistedTaskState)) {
    return { status: 409 as const, error: "A done or failed task cannot be reopened." };
  }

  // A status change is an approval and a reassignment is a claim of
  // accountability, so both must be attributable: the assignee moving its own
  // work, the project lead routing/deciding, a person in the UI, or a trusted
  // system job with no token behind it. A token that resolves to no agent is
  // refused with its tokenId instead of being stored as "system" — the shape of
  // the 15:47:06 and 15:47:10 writes on task c87002d6.
  // The signed actor wins over the bare actorType/actorId pair: it is the same
  // identity plus the token that backed it, and without that tokenId a refusal
  // cannot name the writer. Callers that pass both (lib/mcp-server/tools/tasks.ts)
  // are exactly the case that used to lose the token.
  const rawActor = input.actor
    ? { type: input.actor.type as string, id: input.actor.id ?? null, tokenId: input.actor.tokenId ?? null }
    : input.actorType
      ? { type: input.actorType as string, id: input.actorId ?? null, tokenId: null as string | null }
      : null;
  const signature = rawActor && (rawActor.type === "agent" || rawActor.type === "human" || rawActor.type === "system")
    ? { type: rawActor.type as "agent" | "human" | "system", id: rawActor.id, tokenId: rawActor.tokenId }
    : null;

  const stateChanges = Boolean(normalizedState && normalizedState !== existingTask.state);
  const assigneeChanges = assignmentWasRequested
    && (resolvedAssignedAgentId ?? null) !== (existingTask.assignedAgentId ?? null);

  if (stateChanges || assignmentWasRequested) {
    const [ownerProject] = await db.select({ leadAgentId: projects.leadAgentId }).from(projects).where(
      and(eq(projects.id, existingTask.projectId), eq(projects.companyId, input.companyId)),
    ).limit(1);
    const ownerPolicy = { leadAgentId: ownerProject?.leadAgentId ?? null };

    if (stateChanges) {
      const denial = taskStateChangeDenial({ project: ownerPolicy, task: existingTask, signature });
      if (denial) {
        return { status: 403 as const, error: denial };
      }
    }

    // The gate runs whenever the caller asked for an assignee, not only when the
    // value differs: a write that changes nothing still needs an identity, and
    // skipping it there returned 200 to a token that cannot name its agent.
    if (assignmentWasRequested) {
      const denial = taskAssignmentDenial({
        project: ownerPolicy,
        task: existingTask,
        nextAssignedAgentId: resolvedAssignedAgentId,
        signature,
      });
      if (denial) {
        return { status: 403 as const, error: denial };
      }
    }
  }

  const currentInput = (existingTask.inputJson && typeof existingTask.inputJson === "object") ? existingTask.inputJson as Record<string, unknown> : {};
  const mergedInputJson: Record<string, unknown> = { ...currentInput, ...(input.inputJson && typeof input.inputJson === "object" ? input.inputJson : {}) };

  // "Blocked" is only meaningful with a stated reason. The reason may arrive as
  // a top-level field or inside inputJson; leaving blocked clears it. Bumping
  // updatedAt (below) is what restarts the stall/review progress clock.
  if (normalizedState === TASK_STATES.blocked) {
    const incomingReason = typeof input.blockedReason === "string" && input.blockedReason.trim()
      ? input.blockedReason.trim()
      : typeof mergedInputJson.blockedReason === "string" && mergedInputJson.blockedReason.trim()
        ? (mergedInputJson.blockedReason as string).trim()
        : typeof currentInput.blockedReason === "string" && currentInput.blockedReason.trim()
          ? (currentInput.blockedReason as string).trim()
          : "";
    if (!incomingReason) {
      return { status: 400 as const, error: "A blocker reason is required to mark a task blocked." };
    }
    mergedInputJson.blockedReason = incomingReason;
  } else if (existingTask.state === TASK_STATES.blocked && "blockedReason" in mergedInputJson) {
    delete mergedInputJson.blockedReason;
  }

  const normalizedSpec = normalizeTaskSpec({
    taskType: existingTask.taskType,
    title: input.title,
    goal: input.goal,
    inputJson: mergedInputJson,
  });
  // Only a new title is checked, so an older over-long one can still be edited around.
  const nextTitle = (normalizedSpec.inputJson as Record<string, unknown>).title;
  const titleError = nextTitle !== currentInput.title ? lengthError("title", nextTitle, TASK_TITLE_MAX) : null;
  if (titleError) {
    return { status: 400 as const, error: titleError };
  }

  // A dependency write used to be accepted by the PATCH handlers and dropped
  // before the UPDATE: 200, nothing written, and the caller believed the task
  // was blocked (reported 2026-11-22 against 0.42.9). The column is the one
  // the claim guard reads, so the write lands here — validated as a whole
  // before the UPDATE, which is what keeps a refused write off the row.
  let nextBlockedByTaskIds = dependencyIds(existingTask.blockedByTaskIds);
  if (input.blockedByTaskIds !== undefined) {
    const resolved = await resolveBlockedByTaskIds({
      companyId: input.companyId,
      taskId: input.taskId,
      raw: input.blockedByTaskIds,
    });
    if (!resolved.ok) {
      return { status: 400 as const, error: resolved.error };
    }
    nextBlockedByTaskIds = resolved.ids;
  }

  const previousAssignee = getTaskAssignee(existingTask);
  const nextAssignee = getTaskAssignee({
    assignedAgentId: resolvedAssignedAgentId,
    assignedMemberId: resolvedAssignedMemberId,
  });
  const assignmentChanged = previousAssignee?.type !== nextAssignee?.type || previousAssignee?.id !== nextAssignee?.id;
  const preservingActiveAgent = Boolean(
    existingTask.assignedAgentId &&
    resolvedAssignedAgentId === existingTask.assignedAgentId &&
    !resolvedAssignedMemberId,
  );
  // A terminal task can never hold a lease. The hold is not merely useless
  // once the work is over: the board, the stall sweep and every other session
  // of the agent read it as live work, and a `done` row kept owner, session
  // and expiry because the PATCH that finished it was not on the list of paths
  // that released the mutex (2026-11-22, task 52497C91).
  //
  // Written against the *resulting* state, not only against a transition, so a
  // write to an already-terminal row heals the leases inherited from before the
  // fix instead of faithfully preserving them.
  const leaseEnds = isTerminalTaskState((normalizedState ?? existingTask.state) as PersistedTaskState);
  const revokeLease = leaseEnds || (assignmentWasRequested && !preservingActiveAgent);

  const [task] = await db.update(tasks).set({
    priority: typeof input.priority === "number" ? input.priority : existingTask.priority,
    assignedAgentId: resolvedAssignedAgentId,
    assignedMemberId: resolvedAssignedMemberId,
    leaseOwner: revokeLease ? null : existingTask.leaseOwner,
    leaseSession: revokeLease ? null : existingTask.leaseSession,
    leaseUntil: revokeLease ? null : existingTask.leaseUntil,
    state: normalizedState || existingTask.state,
    inputJson: normalizedSpec.inputJson,
    blockedByTaskIds: nextBlockedByTaskIds,
    updatedAt: new Date(),
  }).where(
    and(eq(tasks.id, input.taskId), eq(tasks.companyId, input.companyId)),
  ).returning();

  await db.insert(taskEvents).values({
    companyId: input.companyId,
    taskId: input.taskId,
    eventType: assignmentChanged ? "task_reassigned" : "task_updated",
    // MCP routes pass only `actor` (the token's bound agent); without this
    // fallback an agent's own state change showed as "System" on the timeline.
    actorType: input.actorType || input.actor?.type || "system",
    actorId: input.actorId || input.actor?.id || null,
    payloadJson: {
      title: input.title,
      goal: input.goal,
      priority: input.priority,
      assignedAgentId: input.assignedAgentId,
      previousAssignee,
      assignee: nextAssignee,
      state: normalizedState,
      blockedByTaskIds: input.blockedByTaskIds !== undefined ? nextBlockedByTaskIds : undefined,
      previousBlockedByTaskIds: input.blockedByTaskIds !== undefined ? dependencyIds(existingTask.blockedByTaskIds) : undefined,
      readiness: normalizedSpec.readiness,
      missingFields: normalizedSpec.missingFields,
    },
  });
  await recordTaskChange(input.companyId, input.actor ?? { type: input.actorType || "system", id: input.actorId || null }, existingTask, task);

  await broadcastMcpEvent(input.companyId, { type: "task_updated", task });
  await notifyTaskAssigned(input.companyId, task, existingTask.assignedMemberId);
  // Wake the agent only when the owner actually became a different agent; a
  // title/priority/state edit that keeps the assignee must not re-wake it.
  if (assignmentChanged && resolvedAssignedAgentId) {
    await wakeAgentOnTaskAssignment({
      companyId: input.companyId,
      task,
      actorAgentId: input.actorType === "agent" ? input.actorId : null,
      actorUserId: input.actorType === "human" ? input.actorId : null,
      reason: "reassigned",
    });
  }
  // Work flows up the chart: an agent's done/blocked reaches its chart manager (off the request path).
  queueTaskOutcomeReport({ companyId: input.companyId, task, previousState: existingTask.state, actorAgentId: actorAgentIdOf(input) });
  return { status: 200 as const, task };
}

export async function createTaskForProject(input: CreateTaskInput) {
  const [project] = await db.select().from(projects).where(
    and(eq(projects.id, input.projectId), eq(projects.companyId, input.companyId), isNull(projects.deletedAt)),
  ).limit(1);

  if (!project) {
    throw new Error("RELATIONSHIP_VIOLATION");
  }

  const initialAssignee = input.assignee !== undefined
    ? await resolveTaskAssignee(input.companyId, input.assignee)
    : input.assignedAgentId
      ? await resolveTaskAssignee(input.companyId, { type: "agent", id: input.assignedAgentId })
      : { assignedAgentId: null, assignedMemberId: null };

  const normalizedSpec = normalizeTaskSpec({
    taskType: input.taskType,
    inputJson: input.inputJson || {},
  });
  const titleError = lengthError("title", (normalizedSpec.inputJson as Record<string, unknown>).title, TASK_TITLE_MAX);
  if (titleError) throw new Error(titleError);

  const [task] = await db.insert(tasks).values({
    id: randomUUID(),
    companyId: input.companyId,
    projectId: input.projectId,
    recurringTaskDefinitionId: input.recurringTaskDefinitionId || null,
    taskKind: input.taskKind || "standard",
    taskType: input.taskType,
    templateVersion: input.templateVersion || null,
    contractVersion: input.contractVersion || null,
    state: TASK_STATES.inbox,
    priority: input.priority || 0,
    assignedAgentId: initialAssignee.assignedAgentId,
    assignedMemberId: initialAssignee.assignedMemberId,
    proofRequired: Boolean(input.proofRequired),
    humanApprovalRequired: typeof input.humanApprovalRequired === "boolean"
      ? input.humanApprovalRequired
      : Boolean(project.requireApprovalForDone),
    proofTypesJson: input.proofTypesJson ?? [],
    inputJson: normalizedSpec.inputJson,
    blockedByTaskIds: input.blockedByTaskIds || [],
  }).returning();

  await db.insert(taskEvents).values({
    companyId: input.companyId,
    taskId: task.id,
    eventType: "task_generated",
    actorType: input.actorType || "system",
    actorId: input.actorId || null,
    payloadJson: {
      source: input.source || "mcp_api",
      assignee: getTaskAssignee(initialAssignee),
      recurringTaskDefinitionId: input.recurringTaskDefinitionId || null,
      readiness: normalizedSpec.readiness,
      missingFields: normalizedSpec.missingFields,
    },
  });

  await broadcastMcpEvent(input.companyId, { type: "new_task", task });
  await notifyTaskAssigned(input.companyId, task);
  if (input.wake !== false) await wakeAgentOnTaskAssignment({
    companyId: input.companyId,
    task,
    actorAgentId: input.actorType === "agent" ? input.actorId : null,
    actorUserId: input.actorType === "human" ? input.actorId : null,
    reason: "assigned",
  });
  return { task, project };
}

export async function finalizeTaskForAgent(input: FinalizeTaskInput) {
  const nextState = normalizeTaskState(input.state);
  if (!nextState) {
    return { status: 400 as const, error: "Invalid state" };
  }

  const internalAgentId = await resolveAgentId(input.companyId, input.agentId);
  const [existingTask] = await db.select().from(tasks).where(
    and(eq(tasks.id, input.taskId), eq(tasks.companyId, input.companyId)),
  ).limit(1);

  if (!existingTask) {
    return { status: 404 as const, error: "Task not found" };
  }

  if (existingTask.assignedAgentId !== internalAgentId) {
    return { status: 409 as const, error: "Only the assigned agent can complete this task" };
  }

  const [project] = await db.select().from(projects).where(
    and(eq(projects.id, existingTask.projectId), eq(projects.companyId, input.companyId)),
  ).limit(1);

  if (!project) {
    return { status: 404 as const, error: "Project not found" };
  }

  const hasPendingApproval = await taskHasPendingApproval(input.companyId, input.taskId);
  const transitionError = validateTaskStateTransition({
    project,
    task: existingTask,
    requestedState: nextState,
    actorAgentId: internalAgentId,
    hasPendingApproval,
    comment: input.comment,
  });

  if (transitionError) {
    return { status: 409 as const, error: transitionError };
  }

  if (
    nextState === TASK_STATES.done &&
    (existingTask.humanApprovalRequired || project.requireApprovalForDone)
  ) {
    const approval = await createApprovalRequest({
      companyId: input.companyId,
      projectId: project.id,
      taskIds: [input.taskId],
      requesterAgentId: internalAgentId,
      rationale: input.approvalRationale || input.comment || `Approval requested to complete task ${input.taskId}.`,
      confidence: input.confidence || 0,
      actionType: "task_done",
      metadataJson: {
        requestedState: nextState,
        taskType: existingTask.taskType,
      },
    });

    return {
      status: 409 as const,
      error: "Task requires approval before done",
      approval: approval || await getLatestPendingApproval(input.companyId, input.taskId),
    };
  }

  const [task] = await db.update(tasks).set({
    state: nextState,
    outputJson: input.outputJson ?? existingTask.outputJson,
    updatedAt: new Date(),
    // A finished task must not keep any part of the hold: leaving lease_until
    // (or the session) behind made 161 done rows look claimed in production.
    leaseOwner: null,
    leaseSession: null,
    leaseUntil: null,
  }).where(
    and(eq(tasks.id, input.taskId), eq(tasks.companyId, input.companyId)),
  ).returning();

  await db.insert(taskEvents).values({
    companyId: input.companyId,
    taskId: input.taskId,
    eventType: `task_${nextState}`,
    actorType: "agent",
    actorId: internalAgentId,
    payloadJson: {
      state: nextState,
      output: input.outputJson ?? null,
      comment: input.comment || null,
    },
  });
  await recordTaskChange(input.companyId, { type: "agent", id: internalAgentId }, existingTask, task);

  await broadcastMcpEvent(input.companyId, { type: "task_updated", task });
  queueTaskOutcomeReport({ companyId: input.companyId, task, previousState: existingTask.state, actorAgentId: internalAgentId, ...(input.comment?.trim() ? { detail: input.comment } : {}) });
  return { status: 200 as const, task };
}

export const TASK_NOTE_MAX_CHARS = 4000;

export async function addTaskNote(input: {
  companyId: string;
  taskId: string;
  note: string;
  kind?: "progress" | "handoff" | "blocker";
  actorAgentId?: string | null;
}) {
  const note = String(input.note ?? "").slice(0, TASK_NOTE_MAX_CHARS);
  if (!note.trim()) throw new Error("note is required");

  const [task] = await db.select({ id: tasks.id, projectId: tasks.projectId }).from(tasks).where(
    and(eq(tasks.id, input.taskId), eq(tasks.companyId, input.companyId), isNull(tasks.deletedAt)),
  ).limit(1);
  if (!task) throw new Error("Task not found");

  // A restricted agent may only annotate tasks under its scoped projects —
  // a note counts as visible progress, so it must not be farmable outside scope.
  if (input.actorAgentId) {
    const scope = await getAgentScope(input.companyId, input.actorAgentId);
    const allowedProjectIds = await getAllowedProjectIds(input.companyId, scope);
    if (!isProjectAllowed(allowedProjectIds, task.projectId)) {
      throw new Error("Task's project is outside this agent's scope");
    }
  }

  const [event] = await db.insert(taskEvents).values({
    companyId: input.companyId,
    taskId: input.taskId,
    eventType: "task_note",
    actorType: input.actorAgentId ? "agent" : "system",
    actorId: input.actorAgentId || null,
    payloadJson: { note, kind: input.kind || "progress" },
  }).returning();

  // A note is activity on the task: advance updatedAt so the stall sweep and
  // the progress-aware loop guard both see it as movement.
  await db.update(tasks).set({ updatedAt: new Date() }).where(
    and(eq(tasks.id, input.taskId), eq(tasks.companyId, input.companyId)),
  );

  await broadcastMcpEvent(input.companyId, {
    type: "task_note_added",
    taskId: input.taskId,
    projectId: task.projectId,
    event,
  });

  return event;
}

export async function listTasksForCompany(input: {
  companyId: string;
  limit: number;
  state?: string | null;
  projectId?: string | null;
  // Filter to tasks assigned to this agent id (added for the Hermes bridge's
  // "my open tasks" injection; optional and backward compatible).
  assignedAgentId?: string | null;
  // null/undefined = unrestricted; a Set (possibly empty) restricts to those
  // project ids. Comes from an agent's scope — see src/lib/agent-scope.ts.
  projectIdFilter?: Set<string> | null;
}) {
  const conditions = [
    eq(tasks.companyId, input.companyId),
    isNull(tasks.deletedAt),
  ];

  if (input.state) {
    const normalized = normalizeTaskState(input.state);
    if (!normalized) {
      throw new Error("Invalid state");
    }
    conditions.push(eq(tasks.state, normalized));
  }

  if (input.projectId) {
    conditions.push(eq(tasks.projectId, input.projectId));
  }

  if (input.assignedAgentId) {
    conditions.push(eq(tasks.assignedAgentId, input.assignedAgentId));
  }

  if (input.projectIdFilter) {
    conditions.push(
      input.projectIdFilter.size === 0
        ? sql`false`
        : inArray(tasks.projectId, [...input.projectIdFilter])
    );
  }

  return db.select().from(tasks)
    .where(and(...conditions))
    .orderBy(desc(tasks.createdAt))
    .limit(input.limit);
}

/**
 * Compact, bounded task picture for chat/status turns.
 *
 * This deliberately summarizes on the server: handing an agent every open
 * task for a "what is pending?" question makes a single slow turn monopolize
 * its bridge queue. Call get_task for the one item that needs full detail.
 */
export async function getTaskOverviewForCompany(input: {
  companyId: string;
  projectId?: string | null;
  maxItems?: number;
  /** Restrict to these projects (a scoped agent); null/undefined = no restriction. */
  projectIdFilter?: Set<string> | null;
}) {
  const maxItems = Math.min(Math.max(input.maxItems || 10, 1), 25);
  const baseConditions: SQL<unknown>[] = [
    eq(tasks.companyId, input.companyId),
    isNull(tasks.deletedAt),
  ];
  if (input.projectId) baseConditions.push(eq(tasks.projectId, input.projectId));
  const scopedProjects = scopeCondition(input.projectIdFilter ?? null, tasks.projectId);
  if (scopedProjects) baseConditions.push(scopedProjects);

  const isActive = sql`${tasks.state} NOT IN (${TASK_STATES.done}, ${TASK_STATES.failed})`;
  const hasUnresolvedDependency = sql`EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(COALESCE(${tasks.blockedByTaskIds}, '[]'::jsonb)) AS dependency_id(id)
    JOIN tasks dependency
      ON dependency.id::text = dependency_id.id
     AND dependency.company_id = ${input.companyId}::uuid
     AND dependency.deleted_at IS NULL
     AND dependency.state <> ${TASK_STATES.done}
  )`;
  const hasPendingApproval = sql`EXISTS (
    SELECT 1
    FROM ${approvalTaskLinks}
    JOIN ${approvals} ON ${approvals.id} = ${approvalTaskLinks.approvalId}
    WHERE ${approvalTaskLinks.companyId} = ${input.companyId}::uuid
      AND ${approvalTaskLinks.taskId} = ${tasks.id}
      AND ${approvals.status} = 'pending'
  )`;

  const [stateRows, blockedCountRows, approvalCountRows, priorities, blocked, pendingApprovals] = await Promise.all([
    db.select({ state: tasks.state, count: sql<number>`count(*)::int` })
      .from(tasks).where(and(...baseConditions)).groupBy(tasks.state),
    db.select({ count: sql<number>`count(*)::int` })
      .from(tasks).where(and(...baseConditions, isActive, hasUnresolvedDependency)),
    db.select({ count: sql<number>`count(*)::int` })
      .from(tasks).where(and(...baseConditions, isActive, hasPendingApproval)),
    db.select().from(tasks).where(and(...baseConditions, isActive))
      .orderBy(desc(tasks.priority), asc(tasks.createdAt)).limit(maxItems),
    db.select().from(tasks).where(and(...baseConditions, isActive, hasUnresolvedDependency))
      .orderBy(desc(tasks.priority), asc(tasks.createdAt)).limit(maxItems),
    db.select().from(tasks).where(and(...baseConditions, isActive, hasPendingApproval))
      .orderBy(desc(tasks.priority), asc(tasks.createdAt)).limit(maxItems),
  ]);

  const byState: Record<string, number> = {};
  for (const row of stateRows) byState[row.state] = Number(row.count);
  const total = Object.values(byState).reduce((sum, count) => sum + count, 0);
  const activeTotal = Object.entries(byState)
    .filter(([state]) => state !== TASK_STATES.done && state !== TASK_STATES.failed)
    .reduce((sum, [, count]) => sum + count, 0);
  const blockedTotal = Number(blockedCountRows[0]?.count || 0);
  const pendingApprovalTotal = Number(approvalCountRows[0]?.count || 0);

  type OverviewTask = typeof priorities[number];
  const compact = (task: OverviewTask, flags?: { blocked?: boolean; pendingApproval?: boolean }) => {
    const spec = task.inputJson && typeof task.inputJson === "object" ? task.inputJson as Record<string, unknown> : {};
    const title = [spec.title, spec.goal, spec.description, task.taskType]
      .find((value) => typeof value === "string" && value.trim()) as string;
    return {
      id: task.id,
      title: title.slice(0, 180),
      state: task.state,
      priority: task.priority,
      projectId: task.projectId,
      assignee: getTaskAssignee(task),
      blockedByTaskIds: Array.isArray(task.blockedByTaskIds) ? task.blockedByTaskIds : [],
      blocked: flags?.blocked || false,
      pendingApproval: flags?.pendingApproval || false,
      updatedAt: task.updatedAt,
    };
  };

  return {
    total,
    activeTotal,
    byState,
    blockedTotal,
    pendingApprovalTotal,
    // Compatibility aliases for the first overview release. The values now
    // mean an actual pending approval, not merely a task configuration flag.
    approvalRequiredTotal: pendingApprovalTotal,
    priorities: priorities.map((task) => compact(task)),
    blocked: blocked.map((task) => compact(task, { blocked: true })),
    pendingApprovals: pendingApprovals.map((task) => compact(task, { pendingApproval: true })),
    approvalRequired: pendingApprovals.map((task) => compact(task, { pendingApproval: true })),
    truncated: {
      priorities: activeTotal > priorities.length,
      blocked: blockedTotal > blocked.length,
      pendingApprovals: pendingApprovalTotal > pendingApprovals.length,
    },
  };
}

export async function listRecurringTaskDefinitionsForProject(companyId: string, projectId: string) {
  return db.select().from(recurringTaskDefinitions).where(and(
    eq(recurringTaskDefinitions.companyId, companyId),
    eq(recurringTaskDefinitions.projectId, projectId),
    isNull(recurringTaskDefinitions.deletedAt),
  )).orderBy(desc(recurringTaskDefinitions.createdAt));
}

export async function getRecurringTaskDefinitionForProject(companyId: string, projectId: string, recurringTaskId: string) {
  const [definition] = await db.select().from(recurringTaskDefinitions).where(and(
    eq(recurringTaskDefinitions.companyId, companyId),
    eq(recurringTaskDefinitions.projectId, projectId),
    eq(recurringTaskDefinitions.id, recurringTaskId),
    isNull(recurringTaskDefinitions.deletedAt),
  )).limit(1);
  return definition || null;
}

export async function createRecurringTaskDefinition(input: {
  companyId: string;
  projectId: string;
  agentId?: string | null;
  name: string;
  taskType: string;
  cronExpression?: string | null;
  payloadJson?: Record<string, unknown> | null;
  priority?: number;
  proofRequired?: boolean;
  humanApprovalRequired?: boolean;
  proofTypesJson?: unknown;
  nextRunAt?: Date | null;
}) {
  const internalAgentId = input.agentId ? await resolveAgentId(input.companyId, input.agentId) : null;
  const [definition] = await db.insert(recurringTaskDefinitions).values({
    id: randomUUID(),
    companyId: input.companyId,
    projectId: input.projectId,
    createdByAgentId: internalAgentId,
    name: input.name,
    taskType: input.taskType,
    cronExpression: input.cronExpression || null,
    payloadJson: input.payloadJson || {},
    priority: input.priority || 0,
    proofRequired: Boolean(input.proofRequired),
    humanApprovalRequired: Boolean(input.humanApprovalRequired),
    proofTypesJson: input.proofTypesJson ?? [],
    nextRunAt: input.nextRunAt || null,
  }).returning();

  await broadcastMcpEvent(input.companyId, {
    type: "recurring_task_definition_created",
    definition,
  });

  return definition;
}

export async function updateRecurringTaskDefinition(input: {
  companyId: string;
  projectId: string;
  recurringTaskId: string;
  patch: Partial<{
    name: string;
    taskType: string;
    cronExpression: string | null;
    payloadJson: Record<string, unknown>;
    priority: number;
    proofRequired: boolean;
    humanApprovalRequired: boolean;
    proofTypesJson: unknown;
    active: boolean;
    nextRunAt: Date | null;
  }>;
}) {
  const existing = await getRecurringTaskDefinitionForProject(input.companyId, input.projectId, input.recurringTaskId);
  if (!existing) return null;

  const [definition] = await db.update(recurringTaskDefinitions).set({
    name: input.patch.name ?? existing.name,
    taskType: input.patch.taskType ?? existing.taskType,
    cronExpression: input.patch.cronExpression === undefined ? existing.cronExpression : input.patch.cronExpression,
    payloadJson: input.patch.payloadJson ?? existing.payloadJson,
    priority: input.patch.priority ?? existing.priority,
    proofRequired: input.patch.proofRequired ?? existing.proofRequired,
    humanApprovalRequired: input.patch.humanApprovalRequired ?? existing.humanApprovalRequired,
    proofTypesJson: input.patch.proofTypesJson ?? existing.proofTypesJson,
    active: input.patch.active ?? existing.active,
    nextRunAt: input.patch.nextRunAt === undefined ? existing.nextRunAt : input.patch.nextRunAt,
    updatedAt: new Date(),
  }).where(eq(recurringTaskDefinitions.id, existing.id)).returning();

  await broadcastMcpEvent(input.companyId, {
    type: "recurring_task_definition_updated",
    definition,
  });

  return definition;
}

export async function archiveRecurringTaskDefinition(companyId: string, projectId: string, recurringTaskId: string) {
  const existing = await getRecurringTaskDefinitionForProject(companyId, projectId, recurringTaskId);
  if (!existing) return null;

  const [definition] = await db.update(recurringTaskDefinitions).set({
    active: false,
    deletedAt: new Date(),
    updatedAt: new Date(),
  }).where(eq(recurringTaskDefinitions.id, existing.id)).returning();

  await broadcastMcpEvent(companyId, {
    type: "recurring_task_definition_archived",
    definition,
  });

  return definition;
}

export async function spawnRecurringTaskInstance(input: {
  companyId: string;
  projectId: string;
  recurringTaskId: string;
  source?: string;
}) {
  const definition = await getRecurringTaskDefinitionForProject(input.companyId, input.projectId, input.recurringTaskId);
  if (!definition) {
    throw new Error("Recurring task definition not found");
  }

  const { task } = await createTaskForProject({
    companyId: input.companyId,
    projectId: input.projectId,
    taskType: definition.taskType,
    priority: definition.priority,
    proofRequired: definition.proofRequired,
    humanApprovalRequired: definition.humanApprovalRequired,
    proofTypesJson: definition.proofTypesJson,
    inputJson: definition.payloadJson as Record<string, unknown>,
    recurringTaskDefinitionId: definition.id,
    taskKind: "standard",
    source: input.source || "recurring_task_spawn",
  });

  const [updatedDefinition] = await db.update(recurringTaskDefinitions).set({
    lastSpawnedTaskId: task.id,
    lastRunAt: new Date(),
    updatedAt: new Date(),
  }).where(eq(recurringTaskDefinitions.id, definition.id)).returning();

  await broadcastMcpEvent(input.companyId, {
    type: "recurring_task_spawned",
    definition: updatedDefinition,
    task,
  });

  return { definition: updatedDefinition, task };
}

/**
 * Task lease = mutex per (agent, task).
 *
 * The lease belongs to the agent (`lease_owner`) and records the session inside
 * it (`lease_session`): two Hermes sessions of one agent carry the same agentId,
 * so the agent alone cannot tell them apart, and the session alone cannot say who
 * holds the task. Callers pass their session/runtime id as `owner`; without one
 * the lease is agent-level.
 *
 * Acquisition is one conditional UPDATE (compare-and-set), so exactly one
 * session wins and the loser learns who holds it. A plain PATCH cannot do this:
 * it used to accept `leaseOwner`, answer 200 and drop the field.
 */
export const TASK_LEASE_DEFAULT_TTL_SECONDS = 900;
export type LeasedTaskRow = typeof tasks.$inferSelect;
export const TASK_LEASE_MAX_TTL_SECONDS = 3600;

export type TaskLeaseFailure = {
  status: 403 | 404 | 409;
  error: string;
  /** The agent that holds the lease. */
  leaseOwner?: string | null;
  /** The session of that agent that holds it, when the caller named one. */
  leaseSession?: string | null;
  leaseUntil?: Date | null;
};

/** The lease belongs to an agent and names the session inside it. */
export type TaskLease = {
  owner: string;
  session: string | null;
  until: Date | null;
  ttlSeconds: number;
};

/**
 * The session identity inside the lease. The agent id alone cannot tell two
 * sessions of the same agent apart, and a session id alone cannot say which
 * agent holds the task — the lease stores both (case c87002d6).
 */
export function normalizeLeaseSession(owner: unknown): string | null {
  if (typeof owner !== "string") return null;
  const value = owner.trim();
  return value ? value.slice(0, 200) : null;
}

function normalizeLeaseTtl(seconds: unknown): number {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return TASK_LEASE_DEFAULT_TTL_SECONDS;
  const whole = Math.floor(seconds);
  if (whole < 1) return TASK_LEASE_DEFAULT_TTL_SECONDS;
  return Math.min(whole, TASK_LEASE_MAX_TTL_SECONDS);
}

/**
 * Take (or renew) the lease on a task this agent owns.
 *
 * Succeeds when the lease is free, expired, held by *this* session of this
 * agent, or when the caller asked for `takeover` (the escape hatch for a
 * session that died holding it). Otherwise returns 409 with the holder — the
 * agent and the session inside it — so the caller can stand down instead of
 * duplicating the work. Two sessions of the same agent exclude each other just
 * like two agents do; the lease is per (agent, task), not per session.
 */
export async function acquireTaskLease(input: {
  companyId: string;
  taskId: string;
  agentId: string;
  owner?: string | null;
  ttlSeconds?: number | null;
  takeover?: boolean;
}): Promise<{ task: typeof tasks.$inferSelect; lease: TaskLease } | TaskLeaseFailure> {
  const internalAgentId = await resolveAgentId(input.companyId, input.agentId);
  await assertAgentTakesWork(input.companyId, internalAgentId, { status: 409 });
  const session = normalizeLeaseSession(input.owner);
  const ttlSeconds = normalizeLeaseTtl(input.ttlSeconds);
  const takeover = input.takeover === true;

  // One conditional UPDATE, and the builder rather than raw SQL: `RETURNING *`
  // hands back snake_case keys, so the old cast to `$inferSelect` produced a row
  // whose `leaseUntil` was `undefined` — the endpoint then answered 200 with a
  // null expiry and a task the runtimes could not read (case a5f27f1c).
  const [leased] = await db.update(tasks).set({
    leaseOwner: internalAgentId,
    leaseSession: session,
    leaseUntil: sql`NOW() + make_interval(secs => ${ttlSeconds}::int)`,
    updatedAt: sql`NOW()`,
  }).where(and(
    eq(tasks.id, input.taskId),
    eq(tasks.companyId, input.companyId),
    isNull(tasks.deletedAt),
    eq(tasks.assignedAgentId, internalAgentId),
    // Finished work is not claimable. Without this a single POST re-armed the
    // lease on a `done` row right after the transition released it.
    notInArray(tasks.state, [...TERMINAL_TASK_STATES]),
    sql`(
      ${takeover}::boolean = true
      OR ${tasks.leaseOwner} IS NULL
      OR ${tasks.leaseUntil} IS NULL
      OR ${tasks.leaseUntil} <= NOW()
      OR (${tasks.leaseOwner} = ${internalAgentId} AND ${tasks.leaseSession} IS NOT DISTINCT FROM ${session})
    )`,
  )).returning();

  if (leased) {
    await db.insert(taskEvents).values({
      companyId: input.companyId,
      taskId: input.taskId,
      eventType: "task_lease_acquired",
      actorType: "agent",
      actorId: internalAgentId,
      payloadJson: { owner: internalAgentId, session, ttlSeconds, takeover },
    });
    await broadcastMcpEvent(input.companyId, { type: "task_updated", task: leased });
    return { task: leased, lease: { owner: internalAgentId, session, until: leased.leaseUntil ?? null, ttlSeconds } };
  }

  return diagnoseLeaseFailure(input.companyId, input.taskId, internalAgentId);
}

/** Release our own lease. Idempotent: releasing a lease nobody holds is a 200. */
export async function releaseTaskLease(input: {
  companyId: string;
  taskId: string;
  agentId: string;
  owner?: string | null;
}): Promise<{ task: typeof tasks.$inferSelect } | TaskLeaseFailure> {
  const internalAgentId = await resolveAgentId(input.companyId, input.agentId);
  const session = normalizeLeaseSession(input.owner);

  const conditions = [
    eq(tasks.id, input.taskId),
    eq(tasks.companyId, input.companyId),
    isNull(tasks.deletedAt),
    eq(tasks.assignedAgentId, internalAgentId),
    eq(tasks.leaseOwner, internalAgentId),
  ];
  // A session only releases its own hold; without one, the agent releases whatever it holds.
  if (session) conditions.push(eq(tasks.leaseSession, session));

  const [released] = await db.update(tasks).set({
    leaseOwner: null,
    leaseSession: null,
    leaseUntil: null,
    updatedAt: new Date(),
  }).where(and(...conditions)).returning();

  if (released) {
    await db.insert(taskEvents).values({
      companyId: input.companyId,
      taskId: input.taskId,
      eventType: "task_lease_released",
      actorType: "agent",
      actorId: internalAgentId,
      payloadJson: { owner: internalAgentId, session },
    });
    await broadcastMcpEvent(input.companyId, { type: "task_updated", task: released });
    return { task: released };
  }

  const [existing] = await db.select().from(tasks).where(and(
    eq(tasks.id, input.taskId),
    eq(tasks.companyId, input.companyId),
    isNull(tasks.deletedAt),
  )).limit(1);

  if (!existing) return { status: 404, error: "Task not found" };
  if (existing.assignedAgentId !== internalAgentId) {
    return { status: 403, error: "Task is not assigned to this agent" };
  }
  // Same agent, another session's lease: refuse instead of stealing it.
  if (existing.leaseOwner) {
    const heldByUs = existing.leaseOwner === internalAgentId;
    const sessionMatches = !session || !existing.leaseSession || existing.leaseSession === session;
    if (!heldByUs || !sessionMatches) {
      const until = existing.leaseUntil ? existing.leaseUntil.toISOString() : "unknown";
      return {
        status: 409,
        error: heldByUs
          ? `Task lease is held by another session (${existing.leaseSession}) until ${until}`
          : `Task lease is held by agent ${existing.leaseOwner} until ${until}`,
        leaseOwner: existing.leaseOwner,
        leaseSession: existing.leaseSession ?? null,
        leaseUntil: existing.leaseUntil,
      };
    }
  }
  return { task: existing };
}

/** Turns a CAS miss into a precise reason, with the current holder when known. */
async function diagnoseLeaseFailure(
  companyId: string,
  taskId: string,
  internalAgentId: string,
): Promise<TaskLeaseFailure> {
  const [existing] = await db.select().from(tasks).where(and(
    eq(tasks.id, taskId),
    eq(tasks.companyId, companyId),
    isNull(tasks.deletedAt),
  )).limit(1);

  if (!existing) return { status: 404, error: "Task not found" };
  if (existing.assignedAgentId !== internalAgentId) {
    return { status: 403, error: "Task is not assigned to this agent" };
  }
  if (isTerminalTaskState(existing.state as PersistedTaskState)) {
    return {
      status: 409,
      error: `Task is ${existing.state}: a finished task holds no lease, so it cannot be claimed or renewed.`,
    };
  }
  const until = existing.leaseUntil ? existing.leaseUntil.toISOString() : "unknown";
  const holder = existing.leaseOwner ?? internalAgentId;
  const session = existing.leaseSession ?? null;
  return {
    status: 409,
    error: `Task is leased by ${holder === internalAgentId ? "another session of this agent" : `agent ${holder}`}`
      + `${session ? ` (session ${session})` : ""} until ${until}; retry after it releases or pass takeover: true`,
    leaseOwner: holder,
    leaseSession: session,
    leaseUntil: existing.leaseUntil ?? null,
  };
}

export function parseRequestedTaskState(input: unknown): TaskState | null {
  return normalizeTaskState(input);
}
