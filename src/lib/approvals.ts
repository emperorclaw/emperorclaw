import { randomUUID } from "crypto";
import { and, desc, eq, inArray, isNull, lt, ne, notExists, notInArray, sql } from "drizzle-orm";
import { ALWAYS_ALLOWED_KEY, isActionApproval, wasAlwaysAllowed } from "./action-policy-rules";
import { updateActionPolicies } from "./action-policy-server";
import { actionLabel } from "./action-policy";
import { db } from "@/db";
import { agents, approvalTaskLinks, approvals, companies, companyMembers, projects, taskEvents, tasks, users } from "@/db/schema";
import { broadcastMcpEvent } from "./pubsub";
import { TASK_STATES } from "./task-state";
import { notifyApprovalApprovers, routingColumnsForAsk } from "./approval-routing-server";
import {
  approvalDecisionMessage,
  ApprovalDecision,
  EXPIRED_RESOLUTION_NOTE,
  EXTERNAL_APPROVAL_TTL_MS,
  resolutionTaskState,
  selectPendingDecisions,
  TASK_CLOSURE_ACTION_TYPES,
} from "./approval-status";
import { auditTaskTitle, humanActor, recordAudits, taskChangeEntries } from "@/lib/audit";
import { queueTaskOutcomeReport } from "@/lib/organization-routing";
import { ApprovalThreadError, approvalDecisionThread, markApprovalCardDecided, postApprovalCard, resolveApprovalThread } from "./approval-card";
import { APPROVAL_DECISION_FOR_KEY, approvalDecisionNoticeText } from "./approval-card-copy";
import { agentDeciders } from "./approval-routing";

export async function createApprovalRequest(input: {
  companyId: string;
  projectId: string;
  taskIds: string[];
  requesterAgentId?: string | null;
  rationale?: string | null;
  confidence?: number;
  actionType?: string;
  metadataJson?: Record<string, unknown>;
  // The thread for the approval card (resolveApprovalThread); omitted: the
  // requester's direct thread. No card without a requesting agent.
  cardThreadId?: string | null;
}) {
  // Who decides, resolved once (lib/approval-routing.ts). Only an agent's ask
  // is routed; a person's ask keeps today's rule (owners and admins).
  const routing = input.requesterAgentId
    ? await routingColumnsForAsk(input.companyId, { requesterAgentId: input.requesterAgentId, projectId: input.projectId, actionType: input.actionType || "task_done", metadataJson: input.metadataJson, taskIds: input.taskIds })
    : {};

  // One pending ask per task, also under concurrency: the check and the insert
  // run under per-task advisory locks (sorted, so two multi-task asks cannot
  // deadlock), so a concurrent identical ask reuses this approval instead of
  // creating a second one (with a second card).
  const { approval, created } = await db.transaction(async (tx) => {
    for (const taskId of [...new Set(input.taskIds)].sort()) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`approval-task:${input.companyId}:${taskId}`}))`);
    }
    const existingPending = await tx.select({
      approvalId: approvalTaskLinks.approvalId,
    }).from(approvalTaskLinks)
      .innerJoin(approvals, eq(approvals.id, approvalTaskLinks.approvalId))
      .where(and(
        eq(approvalTaskLinks.companyId, input.companyId),
        inArray(approvalTaskLinks.taskId, input.taskIds),
        eq(approvals.status, "pending"),
      ))
      .limit(1);

    if (existingPending.length > 0) {
      const [existing] = await tx.select().from(approvals).where(
        eq(approvals.id, existingPending[0].approvalId),
      ).limit(1);
      return { approval: existing ?? null, created: false };
    }

    const [inserted] = await tx.insert(approvals).values({
      id: randomUUID(),
      companyId: input.companyId,
      projectId: input.projectId,
      requesterAgentId: input.requesterAgentId || null,
      actionType: input.actionType || "task_done",
      rationale: input.rationale || null,
      confidence: input.confidence || 0,
      metadataJson: input.metadataJson || {},
      ...routing,
    }).returning();

    await tx.insert(approvalTaskLinks).values(
      input.taskIds.map((taskId) => ({
        companyId: input.companyId,
        approvalId: inserted.id,
        taskId,
      })),
    );
    return { approval: inserted, created: true };
  });

  if (!approval) return null;

  if (created) {
    await broadcastMcpEvent(input.companyId, {
      type: "approval_created",
      approval,
      taskIds: input.taskIds,
    });
    await notifyApprovalApprovers(input.companyId, approval);
  }

  // The card, once: postApprovalCard is a no-op when the approval has one. A
  // reused ask gets a card (an ask from before cards) only when the same
  // agent asks again, so the thread checked for this caller is its own.
  if (created || approval.requesterAgentId === (input.requesterAgentId || null)) {
    return postApprovalCard({ companyId: input.companyId, approval, threadId: input.cardThreadId });
  }
  return approval;
}

type ResolveApprovalInput = {
  companyId: string;
  approvalId: string;
  resolverUserId?: string | null;
  /** An agent approver deciding (decide_approval); then resolverUserId is null. */
  resolverAgentId?: string | null;
  /** Decide only while the ask is still at this escalation level (the one the caller checked). */
  expectedEscalationLevel?: number;
  status: ApprovalDecision;
  resolutionNote?: string | null;
  /**
   * "Always allow" (0.30.1): also set the requesting agent's own permission for
   * this action to "allowed". The caller (PATCH /api/approvals/[id]) checks it
   * is an action ask and the person may change the agent's permissions.
   */
  alwaysAllow?: boolean;
  /** Why the person may decide it (lib/approval-routing.ts decisionBasis), kept in the audit as `decidedAs`. */
  decidedAs?: string | null;
};

export async function resolveApproval(input: ResolveApprovalInput) {
  return (await resolveApprovalOutcome(input)).approval;
}

/**
 * Decide an approval. `decided` is false when it was already decided (the
 * first decision wins; a repeat or a race loser changes nothing) or does not
 * exist; `approval` is then the stored row, or null.
 */
export async function resolveApprovalOutcome(input: ResolveApprovalInput): Promise<{ approval: typeof approvals.$inferSelect | null; decided: boolean }> {
  const alwaysAllow = input.alwaysAllow === true && input.status === "approved" && !input.resolverAgentId;
  const resolverAgentId = input.resolverUserId ? null : input.resolverAgentId || null;
  const actor = resolverAgentId ? { type: "agent" as const, id: resolverAgentId } : humanActor(input.resolverUserId);
  let [approval] = await db.update(approvals).set({
    status: input.status,
    resolverUserId: input.resolverUserId || null,
    resolverAgentId,
    resolutionNote: input.resolutionNote || null,
    resolvedAt: new Date(),
  }).where(and(
    eq(approvals.companyId, input.companyId),
    eq(approvals.id, input.approvalId),
    // A decision is final: resolving an already-resolved approval is a no-op.
    eq(approvals.status, "pending"),
    ...(input.expectedEscalationLevel !== undefined ? [eq(approvals.escalationLevel, input.expectedEscalationLevel)] : []),
  )).returning();

  if (!approval) {
    const [existing] = await db.select().from(approvals).where(and(eq(approvals.companyId, input.companyId), eq(approvals.id, input.approvalId))).limit(1);
    return { approval: existing ?? null, decided: false };
  }

  // Only the request that decided it changes the permission (a repeat is a no-op above).
  // The approval is marked "always allowed" only once the permission is saved,
  // so the card and the agent's message never claim a permission that failed:
  // on failure it stays an ordinary one-use approval.
  if (alwaysAllow && approval.requesterAgentId && input.resolverUserId) {
    try {
      await updateActionPolicies({
        companyId: input.companyId,
        agentId: approval.requesterAgentId,
        changes: { [approval.actionType]: "allowed" },
        actorUserId: input.resolverUserId,
      });
      const [marked] = await db.update(approvals)
        .set({ metadataJson: sql`${approvals.metadataJson} || ${JSON.stringify({ [ALWAYS_ALLOWED_KEY]: true })}::jsonb` })
        .where(and(eq(approvals.companyId, input.companyId), eq(approvals.id, approval.id)))
        .returning();
      if (marked) approval = marked;
    } catch (error) {
      console.warn("[approvals] could not save always-allow:", error instanceof Error ? error.message : error);
    }
  }

  const linkedTaskRows = await loadLinkedTasks(input.companyId, approval.id);
  const taskIds = linkedTaskRows.map((row) => row.task.id);

  // Approving "close this task" closes it. Approving any other action (send,
  // spend, publish, delete) means "go ahead": the task goes back to work.
  // A rejection returns it to the agent to revise. A dismissal (and an expiry,
  // resolved the same way by expireStaleApprovals) leaves the linked task
  // exactly where it is: the action is obsolete, so there is nothing to rework
  // and nothing to complete, and the least-destructive path is no change.
  const nextState = resolutionTaskState(input.status, approval.actionType);

  if (nextState) {
    for (const row of linkedTaskRows) {
      if (row.task.state === TASK_STATES.done && nextState === TASK_STATES.done) {
        continue;
      }

      const [updatedTask] = await db.update(tasks).set({
        state: nextState,
        leaseOwner: null,
        leaseSession: null,
        leaseUntil: null,
        updatedAt: new Date(),
      }).where(eq(tasks.id, row.task.id)).returning();

      await db.insert(taskEvents).values({
        companyId: input.companyId,
        taskId: row.task.id,
        eventType: `task_${nextState}`,
        actorType: resolverAgentId ? "agent" : "human",
        actorId: resolverAgentId ?? (input.resolverUserId || null),
        payloadJson: {
          approvalId: approval.id,
          approvalStatus: input.status,
          note: input.resolutionNote || null,
        },
      });

      await broadcastMcpEvent(input.companyId, {
        type: "task_updated",
        task: updatedTask,
      });
      // An approved close is the requesting agent's done: it flows up the chart too.
      if (updatedTask) queueTaskOutcomeReport({ companyId: input.companyId, task: updatedTask, previousState: row.task.state, actorAgentId: approval.requesterAgentId ?? null });
    }
  }

  await recordAudits([
    { companyId: input.companyId, actor, action: `approval.${input.status}`, target: { type: "approval", id: approval.id }, before: { status: "pending" }, after: { status: input.status, actionType: approval.actionType, taskIds }, meta: { label: linkedTaskRows[0] ? auditTaskTitle(linkedTaskRows[0].task) : null, count: taskIds.length, projectId: approval.projectId, ...(approval.approverKind ? { approverKind: approval.approverKind, escalationLevel: approval.escalationLevel } : {}), ...(input.decidedAs && input.resolverUserId ? { decidedAs: input.decidedAs } : {}) } },
    ...(nextState ? linkedTaskRows.flatMap((row) => taskChangeEntries(input.companyId, actor, row.task, { ...row.task, state: nextState })) : []),
  ]);
  await broadcastMcpEvent(input.companyId, {
    type: "approval_updated",
    approval,
    taskIds,
  });
  await tellAgentAboutDecision(input.companyId, approval, linkedTaskRows.map((r) => r.task));

  return { approval, decided: true };
}

/** The linked tasks of an approval, with their projects, for refs and effects. */
async function loadLinkedTasks(companyId: string, approvalId: string) {
  const linked = await db.select({
    taskId: approvalTaskLinks.taskId,
  }).from(approvalTaskLinks).where(eq(approvalTaskLinks.approvalId, approvalId));

  const taskIds = linked.map((item) => item.taskId);
  if (taskIds.length === 0) return [];

  return db.select({
    task: tasks,
    project: projects,
  }).from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(
      eq(tasks.companyId, companyId),
      inArray(tasks.id, taskIds),
    ));
}

/** Approvals expired per sweep tick; a backlog drains over several ticks. */
const EXPIRE_BATCH_SIZE = 200;

/**
 * Expire pending approvals that have waited longer than
 * {@link EXTERNAL_APPROVAL_TTL_MS}. A stale ask must never be acted on just
 * because a human pressed the one button the UI offered days later.
 *
 * Default-include: everything expires except a task closure
 * ({@link TASK_CLOSURE_ACTION_TYPES}), so an action type nobody listed —
 * `deploy`, a `request_approval` card that carries no `metadata.kind`, a key
 * added next year — cannot become immortal by omission. Routing is deliberately
 * not part of this predicate: a card on the owners/admins fallback expires like
 * any other, which is the only self-propelled exit that tier has, since
 * escalateStaleApprovals skips `approverKind = admins`.
 *
 * Runs from the periodic sweep (see lifecycle.ts); the update is guarded on
 * `pending`, so a concurrent human decision wins and a repeat pass is a no-op.
 * Returns how many approvals expired.
 */
export async function expireStaleApprovals(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - EXTERNAL_APPROVAL_TTL_MS);
  const candidates = await db.select().from(approvals).where(and(
    eq(approvals.status, "pending"),
    // Default-include: only a task closure may wait. Mirrors isExpirableApproval.
    notInArray(approvals.actionType, [...TASK_CLOSURE_ACTION_TYPES]),
    lt(approvals.requestedAt, cutoff),
  )).orderBy(approvals.requestedAt).limit(EXPIRE_BATCH_SIZE);

  let expired = 0;
  for (const candidate of candidates) {
    // One failing row (notification, broadcast) must not stop the rest of the batch.
    try {
      const [approval] = await db.update(approvals).set({
        status: "expired",
        resolverUserId: null,
        resolutionNote: EXPIRED_RESOLUTION_NOTE,
        resolvedAt: now,
      }).where(and(
        eq(approvals.id, candidate.id),
        eq(approvals.companyId, candidate.companyId),
        eq(approvals.status, "pending"),
      )).returning();

      if (!approval) continue;
      expired += 1;

      const linkedTaskRows = await loadLinkedTasks(candidate.companyId, approval.id);
      await broadcastMcpEvent(candidate.companyId, {
        type: "approval_updated",
        approval,
        taskIds: linkedTaskRows.map((row) => row.task.id),
      });
      await tellAgentAboutDecision(candidate.companyId, approval, linkedTaskRows.map((r) => r.task));
    } catch (error) {
      console.error(`[approvals] failed to expire approval ${candidate.id}:`, error);
    }
  }

  return expired;
}

/** Routed approvals checked per sweep tick; a backlog drains over several ticks. */
const ESCALATE_BATCH_SIZE = 200;

/** The thread note when an ask moves up ("Waiting longer than 30 min — escalated to Jose."). Pure. */
export function escalationNoteText(minutes: number, toName: string): string {
  const wait = minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`;
  return `Waiting longer than ${wait} — escalated to ${toName.replace(/@/g, "")}.`;
}

/**
 * Move routed asks up the approver chain when the current approver has not
 * decided within the company's escalation time (default 30 minutes): agent →
 * its manager → … → people → owners and admins. An agent step whose
 * authority no longer holds is skipped. The update is guarded on `pending`
 * and the current level, so a concurrent decision or a second instance wins
 * and a repeat pass is a no-op. The 48 h expiry (expireStaleApprovals) still
 * applies. Runs from the periodic sweep (lifecycle.ts). Returns how many asks moved.
 */
export async function escalateStaleApprovals(now = new Date()): Promise<number> {
  const { DEFAULT_ESCALATE_AFTER_MINUTES, ESCALATE_MINUTES_PATTERN, MAX_ESCALATE_AFTER_MINUTES, MIN_ESCALATE_AFTER_MINUTES, approverChainOf, approverColumns, nextEscalationLevel, normalizeCompanyApprovalSettings, waitingOnText, waitingOnTextForAgent } = await import("./approval-routing");
  const { agentAuthorityNow, approvalNames, settleApprovalWakes } = await import("./approval-routing-server");
  // Each company's own timeout, read exactly as clampEscalateAfterMinutes reads
  // it in JS (same pattern, clamp and default), so a company with a long
  // timeout never fills the batch with asks not yet due.
  const minutesSql = sql`CASE WHEN (${companies.approvalSettingsJson}->>'escalateAfterMinutes') ~ ${ESCALATE_MINUTES_PATTERN}
    THEN GREATEST(${MIN_ESCALATE_AFTER_MINUTES}, LEAST(${MAX_ESCALATE_AFTER_MINUTES}, (${companies.approvalSettingsJson}->>'escalateAfterMinutes')::int))
    ELSE ${DEFAULT_ESCALATE_AFTER_MINUTES} END`;
  const candidates = await db.select({ approval: approvals, settings: companies.approvalSettingsJson }).from(approvals)
    .innerJoin(companies, eq(companies.id, approvals.companyId))
    .where(and(
      eq(approvals.status, "pending"),
      sql`${approvals.approverKind} IS NOT NULL`,
      ne(approvals.approverKind, "admins"),
      sql`COALESCE(${approvals.escalatedAt}, ${approvals.requestedAt}) <= ${now.toISOString()}::timestamp - make_interval(mins => ${minutesSql})`,
    )).orderBy(approvals.requestedAt).limit(ESCALATE_BATCH_SIZE);

  let escalated = 0;
  for (const { approval: candidate, settings } of candidates) {
    try {
      const minutes = normalizeCompanyApprovalSettings(settings).escalateAfterMinutes;
      const since = candidate.escalatedAt ?? candidate.requestedAt;
      if (now.getTime() - since.getTime() < minutes * 60_000) continue;
      const steps = approverChainOf(candidate);
      const level = candidate.escalationLevel ?? 0;
      const taskIds = (await db.select({ taskId: approvalTaskLinks.taskId }).from(approvalTaskLinks).where(eq(approvalTaskLinks.approvalId, candidate.id))).map((l) => l.taskId);
      const qualified = new Map<string, boolean>();
      for (const step of steps.slice(level + 1)) {
        if (step.kind === "agent" && !qualified.has(step.agentId)) qualified.set(step.agentId, (await agentAuthorityNow(candidate.companyId, candidate, step.agentId, taskIds)).ok);
      }
      const next = nextEscalationLevel(steps, level, (agentId) => qualified.get(agentId) === true);
      if (next === null) continue;

      const [approval] = await db.update(approvals).set({ ...approverColumns(steps, next), escalatedAt: now }).where(and(
        eq(approvals.id, candidate.id),
        eq(approvals.companyId, candidate.companyId),
        eq(approvals.status, "pending"),
        eq(approvals.escalationLevel, level),
      )).returning();
      if (!approval) continue;
      escalated += 1;

      const names = await approvalNames(candidate.companyId);
      // The audit (owners and admins) names people; the chat note, which agents read, never does.
      await recordAudits([{ companyId: candidate.companyId, actor: { type: "system", id: null }, action: "approval.escalated", target: { type: "approval", id: approval.id }, before: { escalationLevel: level }, after: { escalationLevel: next, approverKind: approval.approverKind }, meta: { from: waitingOnText(steps[level] ?? null, names), to: waitingOnText(steps[next], names), minutes } }]);
      await broadcastMcpEvent(candidate.companyId, { type: "approval_updated", approval, taskIds });
      // Agents passed over are not woken for it any more (they may still decide it).
      await settleApprovalWakes(candidate.companyId, approval.id, approval.approverAgentId);
      await notifyApprovalApprovers(candidate.companyId, approval, { escalatedFrom: steps[level] ?? null });
      await postEscalationNote(candidate.companyId, approval, escalationNoteText(minutes, waitingOnTextForAgent(steps[next], names.agent)));
    } catch (error) {
      console.error(`[approvals] failed to escalate approval ${candidate.id}:`, error);
    }
  }
  return escalated;
}

/** The one-line escalation note under the card (its thread), addressed to nobody. */
async function postEscalationNote(companyId: string, approval: typeof approvals.$inferSelect, text: string): Promise<void> {
  try {
    const thread = await approvalDecisionThread(companyId, approval);
    if (!thread) return;
    const { appendThreadMessage } = await import("./control-plane");
    const note = await appendThreadMessage({
      companyId,
      threadId: thread.id,
      senderType: "system",
      targetAgentId: null,
      text,
      deliveryState: "resolved",
      metadataJson: { approvalEscalation: approval.escalationLevel, approvalId: approval.id, ...(approval.cardMessageId ? { [APPROVAL_DECISION_FOR_KEY]: approval.cardMessageId } : {}) },
    });
    await broadcastMcpEvent(companyId, { type: "thread_message", threadId: thread.id, message: note });
  } catch (error) {
    console.warn("[approvals] could not post the escalation note:", error instanceof Error ? error.message : error);
  }
}

/**
 * Deciding (and listing what to decide) needs a token bound to the deciding
 * agent. A company-wide token naming an agent is refused: anyone holding it
 * could act as any boss. Such an agent leaves the ask, and it escalates to a person.
 */
export const APPROVER_TOKEN_REQUIRED = "Approving needs this agent's own token: a shared (company-wide) connection can't decide approvals. Leave the request; it moves up to a person.";

export class ApprovalDecisionError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/**
 * An agent approver decides (the decide_approval tool). It must be one of the
 * agents the ask has reached (the current approver, or an earlier one), and
 * its authority is checked again now: it is above the requester, never the
 * requester, active, allowed to do the action itself and able to use the
 * project. Anything else: 404 (not its approval) or 403 (why). First decision
 * wins: a loser gets 409 "Already decided by <name>".
 */
export async function decideApprovalAsAgent(input: { companyId: string; approvalId: string; agentId: string; decision: "approve" | "deny"; note?: string | null }) {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!UUID.test(input.approvalId)) throw new ApprovalDecisionError("Approval not found", 404);
  const [current] = await db.select().from(approvals).where(and(eq(approvals.companyId, input.companyId), eq(approvals.id, input.approvalId))).limit(1);
  // Never the requester, whatever the chain says.
  if (current && current.requesterAgentId === input.agentId) throw new ApprovalDecisionError("You can't decide your own request.", 403);
  if (!current || !current.approverKind || !agentDeciders(current).includes(input.agentId)) throw new ApprovalDecisionError("Approval not found", 404);
  if (current.status !== "pending") throw new ApprovalDecisionError(await alreadyDecidedText(input.companyId, current), 409);
  const taskIds = (await db.select({ taskId: approvalTaskLinks.taskId }).from(approvalTaskLinks).where(eq(approvalTaskLinks.approvalId, current.id))).map((l) => l.taskId);
  const { agentAuthorityNow } = await import("./approval-routing-server");
  const { authorityRefusalText } = await import("./approval-routing");
  const authority = await agentAuthorityNow(input.companyId, current, input.agentId, taskIds);
  if (!authority.ok) {
    throw new ApprovalDecisionError(`You can't decide this approval: ${authorityRefusalText(authority.reason)}. Leave it; it moves up to the next approver.`, 403);
  }
  const outcome = await resolveApprovalOutcome({
    companyId: input.companyId,
    approvalId: input.approvalId,
    resolverAgentId: input.agentId,
    status: input.decision === "approve" ? "approved" : "rejected",
    resolutionNote: input.note?.trim() ? input.note.trim().slice(0, 2000) : null,
    // Atomic with what was checked: decided only while still at the checked step.
    expectedEscalationLevel: current.escalationLevel,
  });
  if (!outcome.approval) throw new ApprovalDecisionError("Approval not found", 404);
  if (!outcome.decided) {
    if (outcome.approval.status === "pending") throw new ApprovalDecisionError("The approval moved to another approver while you decided. Check it again with list_pending_approvals.", 409);
    throw new ApprovalDecisionError(await alreadyDecidedText(input.companyId, outcome.approval, { forAgent: true }), 409);
  }
  return outcome.approval;
}

/**
 * "Already decided by Jose (approved)." for the loser of a race. An agent
 * (forAgent) learns an agent decider's name, never a person's ("a person").
 */
export async function alreadyDecidedText(companyId: string, approval: typeof approvals.$inferSelect, options: { forAgent?: boolean } = {}): Promise<string> {
  if (approval.status === "expired") return "Already expired without a decision.";
  const name = options.forAgent && !approval.resolverAgentId ? (approval.resolverUserId ? "a person" : null) : await deciderName(companyId, approval);
  return name ? `Already decided by ${name}${approval.resolverAgentId ? " (agent)" : ""} (${approval.status}).` : `Already ${approval.status}.`;
}

/** At most this many asks per list_pending_approvals answer (after filtering). */
const PENDING_FOR_AGENT_MAX = 50;
/** Rows read per page while filtering (reached steps and authority). */
const PENDING_FOR_AGENT_PAGE = 200;

/**
 * The asks an agent may decide now (list_pending_approvals): its step has
 * been reached and its authority holds right now (agentAuthorityNow, the same
 * check decide_approval makes), filtered before the limit so the list is
 * exactly what it may decide, oldest first.
 */
export async function listPendingApprovalsForAgent(companyId: string, agentId: string) {
  const { agentAuthorityNow } = await import("./approval-routing-server");
  const mine: (typeof approvals.$inferSelect)[] = [];
  const linksOf = async (ids: string[]) => ids.length ? db.select({ approvalId: approvalTaskLinks.approvalId, taskId: approvalTaskLinks.taskId }).from(approvalTaskLinks).where(inArray(approvalTaskLinks.approvalId, ids)) : [];
  for (let offset = 0; mine.length < PENDING_FOR_AGENT_MAX; offset += PENDING_FOR_AGENT_PAGE) {
    const page = await db.select().from(approvals).where(and(
      eq(approvals.companyId, companyId),
      eq(approvals.status, "pending"),
      sql`${approvals.approverChainJson} @> ${JSON.stringify([{ kind: "agent", agentId }])}::jsonb`,
    )).orderBy(approvals.requestedAt, approvals.id).limit(PENDING_FOR_AGENT_PAGE).offset(offset);
    const reached = page.filter((row) => row.requesterAgentId !== agentId && agentDeciders(row).includes(agentId));
    const pageLinks = await linksOf(reached.map((row) => row.id));
    for (const row of reached) {
      if (mine.length >= PENDING_FOR_AGENT_MAX) break;
      const taskIds = pageLinks.filter((l) => l.approvalId === row.id).map((l) => l.taskId);
      if ((await agentAuthorityNow(companyId, row, agentId, taskIds)).ok) mine.push(row);
    }
    if (page.length < PENDING_FOR_AGENT_PAGE) break;
  }
  if (!mine.length) return [];
  const { approvalCardLabelFor } = await import("./approval-card");
  const requesterIds = [...new Set(mine.flatMap((row) => row.requesterAgentId ? [row.requesterAgentId] : []))];
  const requesters = requesterIds.length ? await db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, requesterIds)) : [];
  const links = await linksOf(mine.map((row) => row.id));
  return Promise.all(mine.map(async (row) => ({
    approvalId: row.id,
    requestedBy: requesters.find((r) => r.id === row.requesterAgentId)?.name ?? null,
    requesterAgentId: row.requesterAgentId,
    actionType: row.actionType,
    what: await approvalCardLabelFor(companyId, row),
    rationale: row.rationale,
    taskIds: links.filter((l) => l.approvalId === row.id).map((l) => l.taskId),
    projectId: row.projectId,
    requestedAt: row.requestedAt.toISOString(),
    assignedToYouNow: row.approverAgentId === agentId,
  })));
}

/**
 * Every decision waiting on a human in a company (see selectPendingDecisions
 * for the definition). The sidebar badge, the dashboard and the Approvals page
 * all read this, so their counts always agree.
 */
export async function listPendingDecisions(companyId: string) {
  const pending = await db.select().from(approvals)
    .where(and(eq(approvals.companyId, companyId), eq(approvals.status, "pending")))
    .orderBy(desc(approvals.requestedAt));
  const links = pending.length > 0
    ? await db.select({ approvalId: approvalTaskLinks.approvalId, taskId: approvalTaskLinks.taskId }).from(approvalTaskLinks)
      .where(and(eq(approvalTaskLinks.companyId, companyId), inArray(approvalTaskLinks.approvalId, pending.map((a) => a.id))))
    : [];
  const linkedTaskIds = [...new Set(links.map((l) => l.taskId))];

  const [liveLinked, approvalRequired] = await Promise.all([
    linkedTaskIds.length > 0
      ? db.select({ task: tasks }).from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(and(eq(tasks.companyId, companyId), inArray(tasks.id, linkedTaskIds), isNull(tasks.deletedAt), isNull(projects.deletedAt)))
      : Promise.resolve([]),
    db.select({ task: tasks }).from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(
        eq(tasks.companyId, companyId),
        eq(tasks.humanApprovalRequired, true),
        ne(tasks.state, TASK_STATES.done),
        isNull(tasks.deletedAt),
        isNull(projects.deletedAt),
        // Never asked about: a task with any approval (even a resolved one) is
        // tracked through that approval, not as an implicit decision.
        notExists(db.select({ one: sql`1` }).from(approvalTaskLinks).where(eq(approvalTaskLinks.taskId, tasks.id))),
      ))
      .orderBy(tasks.updatedAt),
  ]);

  return selectPendingDecisions({
    pending,
    links,
    liveLinkedTasks: liveLinked.map((r) => r.task),
    approvalRequiredTasks: approvalRequired.map((r) => r.task),
    standalone: isActionApproval,
  });
}

export async function listApprovalsForCompany(companyId: string) {
  const rows = await db.select({
    approval: approvals,
    projectGoal: projects.goal,
  }).from(approvals)
    // Action-permission asks have no project.
    .leftJoin(projects, eq(projects.id, approvals.projectId))
    .where(eq(approvals.companyId, companyId))
    .orderBy(desc(approvals.requestedAt));

  const taskLinks = await db.select().from(approvalTaskLinks).where(eq(approvalTaskLinks.companyId, companyId));
  const taskIdsByApproval = taskLinks.reduce<Record<string, string[]>>((acc, link) => {
    if (!acc[link.approvalId]) acc[link.approvalId] = [];
    acc[link.approvalId].push(link.taskId);
    return acc;
  }, {});

  return rows.map((row) => ({
    ...row.approval,
    projectGoal: row.projectGoal,
    taskIds: taskIdsByApproval[row.approval.id] || [],
  }));
}

export async function getApprovalDetail(companyId: string, approvalId: string) {
  const [approval] = await db.select().from(approvals).where(and(
    eq(approvals.companyId, companyId),
    eq(approvals.id, approvalId),
  )).limit(1);

  if (!approval) return null;

  const links = await db.select().from(approvalTaskLinks).where(eq(approvalTaskLinks.approvalId, approvalId));
  const linkedTaskIds = links.map((link) => link.taskId);
  const linkedTasks = linkedTaskIds.length > 0
    ? await db.select().from(tasks).where(inArray(tasks.id, linkedTaskIds))
    : [];

  return {
    approval,
    tasks: linkedTasks,
  };
}

export async function taskHasPendingApproval(companyId: string, taskId: string) {
  const rows = await db.select({
    approvalId: approvalTaskLinks.approvalId,
  }).from(approvalTaskLinks)
    .innerJoin(approvals, eq(approvals.id, approvalTaskLinks.approvalId))
    .where(and(
      eq(approvalTaskLinks.companyId, companyId),
      eq(approvalTaskLinks.taskId, taskId),
      eq(approvals.status, "pending"),
    ))
    .limit(1);

  return rows.length > 0;
}

export async function getLatestPendingApproval(companyId: string, taskId: string) {
  const [approval] = await db.select({
    id: approvals.id,
    status: approvals.status,
    rationale: approvals.rationale,
    confidence: approvals.confidence,
  }).from(approvalTaskLinks)
    .innerJoin(approvals, eq(approvals.id, approvalTaskLinks.approvalId))
    .where(and(
      eq(approvalTaskLinks.companyId, companyId),
      eq(approvalTaskLinks.taskId, taskId),
      eq(approvals.status, "pending"),
    ))
    .orderBy(desc(approvals.requestedAt))
    .limit(1);

  return approval || null;
}

export class ApprovalRequestError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/**
 * An agent asks a person to sign off on tasks (spend money, send something
 * external, publish, delete, or close work that needs approval). Validates
 * the tasks belong to the company and share one project, creates or reuses
 * the pending approval, and moves the tasks to review while they wait.
 */
export async function requestApprovalForTasks(input: {
  companyId: string;
  taskIds: string[];
  requesterAgentId?: string | null;
  rationale?: string | null;
  actionType?: string;
  confidence?: number;
  // Where the ask was made (lib/approval-card.ts resolveApprovalThread).
  threadId?: unknown;
  replyToMessageId?: unknown;
}) {
  const taskIds = [...new Set(input.taskIds.filter((id) => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id)))];
  if (taskIds.length === 0) throw new ApprovalRequestError("taskIds are required", 400);
  const rows = await db.select({ id: tasks.id, projectId: tasks.projectId, state: tasks.state }).from(tasks)
    .where(and(eq(tasks.companyId, input.companyId), inArray(tasks.id, taskIds), isNull(tasks.deletedAt)));
  if (rows.length !== taskIds.length) throw new ApprovalRequestError("Task not found", 404);
  const projectIds = [...new Set(rows.map((r) => r.projectId))];
  if (projectIds.length !== 1) throw new ApprovalRequestError("An approval covers tasks of one project", 400);
  if (!input.rationale || !input.rationale.trim()) throw new ApprovalRequestError("Say what needs approval and why (rationale)", 400);

  let cardThreadId: string | null;
  try {
    cardThreadId = await resolveApprovalThread({
      companyId: input.companyId,
      requesterAgentId: input.requesterAgentId ?? null,
      threadId: input.threadId,
      replyToMessageId: input.replyToMessageId,
    });
  } catch (error) {
    if (error instanceof ApprovalThreadError) throw new ApprovalRequestError(error.message, error.status);
    throw error;
  }

  const approval = await createApprovalRequest({
    companyId: input.companyId,
    projectId: projectIds[0],
    taskIds,
    requesterAgentId: input.requesterAgentId ?? null,
    rationale: input.rationale.trim().slice(0, 2000),
    confidence: input.confidence ?? 0,
    actionType: input.actionType || "task_done",
    metadataJson: { createdBy: "agent_request" },
    cardThreadId,
  });

  // Waiting on a person is the review state.
  const moved = await db.update(tasks).set({ state: TASK_STATES.review, updatedAt: new Date() }).where(and(
    eq(tasks.companyId, input.companyId),
    inArray(tasks.id, taskIds),
    ne(tasks.state, TASK_STATES.done),
  )).returning();
  const actor = input.requesterAgentId ? { type: "agent" as const, id: input.requesterAgentId } : humanActor(null);
  await recordAudits(moved.flatMap((task) => taskChangeEntries(input.companyId, actor, { ...task, state: rows.find((r) => r.id === task.id)?.state ?? null }, task)));
  return approval;
}

/** The decision on an ask-first action, for the agent that asked. */
function actionDecisionMessage(approval: typeof approvals.$inferSelect): { text: string; deliveryState: "queued" } {
  const label = actionLabel(approval.actionType);
  const note = approval.resolutionNote?.trim() ? `: "${approval.resolutionNote.trim()}"` : ".";
  const text = approval.status === "approved" && wasAlwaysAllowed(approval.metadataJson)
    ? `Approval ${approval.id} granted for "${label}"${note}\n\nRepeat the call now, and you may now do this without asking: "${label}" is always allowed for you from now on.`
    : approval.status === "approved"
    ? `Approval ${approval.id} granted for "${label}"${note}\n\nRepeat the exact same call once now (same arguments; for check_action, the same details). It is good for one use within 24 hours.`
    : approval.status === "expired"
      ? `Approval ${approval.id} for "${label}" expired without a decision — do NOT do it. Ask again only if it is still needed.`
      : `Approval ${approval.id} for "${label}" was ${approval.status}${note}\n\nDo NOT do it, and don't repeat the same request unchanged.`;
  return { text, deliveryState: "queued" };
}

/** The display name of the person (or agent) who decided, or null (expired, or no name set). */
export async function deciderName(companyId: string, approval: typeof approvals.$inferSelect): Promise<string | null> {
  if (approval.resolverAgentId) {
    const [agent] = await db.select({ name: agents.name }).from(agents).where(and(eq(agents.id, approval.resolverAgentId), eq(agents.companyId, companyId))).limit(1);
    return agent?.name?.trim() || null;
  }
  if (!approval.resolverUserId) return null;
  const [user] = await db.select({ displayName: users.displayName }).from(users)
    .innerJoin(companyMembers, and(eq(companyMembers.userId, users.id), eq(companyMembers.companyId, companyId)))
    .where(eq(users.id, approval.resolverUserId)).limit(1);
  return user?.displayName?.trim() || null;
}

/**
 * The agent learns the decision right away (it used to find out only when it
 * next looked at the task): a message addressed to it, with the note and what
 * to do next, in its direct thread. When the approval card was posted in a
 * shared thread (a group, a task thread), the people there see a neutral
 * notice instead (outcome, who decided, approval id): the note and the task
 * links may be private to the agent and the deciders. Only the direct message
 * can wake the agent. An approval without a card (or whose thread is gone or
 * archived) uses the direct thread alone, as before.
 */
async function tellAgentAboutDecision(companyId: string, approval: typeof approvals.$inferSelect, linked: (typeof tasks.$inferSelect)[]) {
  await markApprovalCardDecided(companyId, approval);
  // A record's gated stage (typed-records): put the outcome on its history.
  if (approval.actionType === "record_gated_stage") {
    try {
      const { noteStageApprovalOutcome } = await import("./records");
      await noteStageApprovalOutcome(companyId, approval);
    } catch (error) {
      console.error(`[approvals] could not note the outcome on the record for ${approval.id}:`, error);
    }
  }
  // A boss agent that was asked and has not acted yet is not woken for it any more.
  if (approval.approverKind) {
    const { settleApprovalWakes } = await import("./approval-routing-server");
    await settleApprovalWakes(companyId, approval.id);
  }
  try {
    const agentId = approval.requesterAgentId ?? linked.find((t) => t.assignedAgentId)?.assignedAgentId ?? null;
    if (!agentId) return;
    const { appendThreadMessage, ensureDirectThread } = await import("./control-plane");
    const cardThread = await approvalDecisionThread(companyId, approval);
    const cardInDirect = Boolean(cardThread && cardThread.type === "direct" && cardThread.directAgentId === agentId);
    const thread = cardThread && cardInDirect ? cardThread : await ensureDirectThread(companyId, agentId, null);
    const sharedCardThread = cardThread && !cardInDirect ? cardThread : null;
    const refs = linked.map((t) => {
      const input = t.inputJson && typeof t.inputJson === "object" ? t.inputJson as Record<string, unknown> : {};
      const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : t.taskType;
      return `[${title.replace(/[[\]]/g, "")}](emperor://task/${t.id})`;
    }).join(", ");
    const message = isActionApproval(approval)
      ? actionDecisionMessage(approval)
      : approvalDecisionMessage({
        status: approval.status as ApprovalDecision | "expired",
        actionType: approval.actionType,
        refs,
        note: approval.resolutionNote,
      });
    const decider = approval.status === "expired" ? null : await deciderName(companyId, approval);
    const decision = await appendThreadMessage({
      companyId,
      threadId: thread.id,
      senderType: "system",
      targetAgentId: agentId,
      // Who decided: a person or a boss agent (approval routing).
      text: decider ? [message.text, `Decided by ${decider}${approval.resolverAgentId ? " (agent)" : ""}.`].join("\n\n") : message.text,
      // Queued (the runtime acts on it) unless there is nothing left to do.
      deliveryState: message.deliveryState,
      metadataJson: {
        approvalDecision: approval.status,
        approvalId: approval.id,
        ...(cardInDirect && approval.cardMessageId ? { [APPROVAL_DECISION_FOR_KEY]: approval.cardMessageId } : {}),
      },
    });
    await broadcastMcpEvent(companyId, { type: "thread_message", threadId: thread.id, message: decision });

    // The people in a shared card thread see the outcome right away, without the note.
    if (sharedCardThread) {
      const notice = await appendThreadMessage({
        companyId,
        threadId: sharedCardThread.id,
        senderType: "system",
        // Addressed to nobody and already delivered: the notice wakes no agent.
        targetAgentId: null,
        text: approvalDecisionNoticeText({ approvalId: approval.id, status: approval.status, deciderName: decider }),
        deliveryState: "resolved",
        metadataJson: {
          approvalDecision: approval.status,
          approvalId: approval.id,
          ...(approval.cardMessageId ? { [APPROVAL_DECISION_FOR_KEY]: approval.cardMessageId } : {}),
        },
      });
      await broadcastMcpEvent(companyId, { type: "thread_message", threadId: sharedCardThread.id, message: notice });
    }
  } catch (error) {
    console.warn("[approvals] could not tell the agent:", error instanceof Error ? error.message : error);
  }
}
