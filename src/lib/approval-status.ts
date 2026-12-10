import { TASK_STATES } from "./task-state";

/**
 * Approval lifecycle vocabulary and pure decision helpers.
 *
 * Kept free of any database or React import so the same rules drive the
 * server (lib/approvals.ts), the agent-facing MCP API, the Approvals page and
 * the dashboard Action inbox, and so they can be unit-tested without a DB.
 */

export const APPROVAL_STATUSES = ["pending", "approved", "rejected", "dismissed", "expired"] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** A human's decision on an approval. `expired` is set by the sweep, not by hand. */
export type ApprovalDecision = "approved" | "rejected" | "dismissed";

/**
 * Action types with an effect outside the company or that is hard to undo.
 * Descriptive vocabulary (labels, copy) — it does NOT decide expiry any more:
 * expiry is default-include and excludes only {@link TASK_CLOSURE_ACTION_TYPES},
 * so an action type missing from this list can no longer become immortal.
 */
export const EXTERNAL_ACTION_TYPES = ["send_email", "publish", "spend", "delete", "deploy"] as const;
export type ExternalActionType = (typeof EXTERNAL_ACTION_TYPES)[number];

/**
 * The asks whose staleness is harmless — and therefore the only exclusion from
 * expiry.
 *
 * A `task_done` ask is a sign-off on live work. Expiring it would discard a
 * decision the human never refused and force the card to be raised again for
 * nothing, so it waits as long as it needs to. Everything else is an intent to
 * act, and a stale intent must never stay approvable.
 *
 * That is why the sweep is default-include rather than a list of types to
 * expire: a missing list entry used to mean "immortal", and a `deploy` ask
 * raised through `request_approval` (which writes no `metadata.kind`) sat
 * pending for 35 days. Adding a closure ask means adding it here — the SQL sweep
 * and the pure predicate both derive from this list.
 */
export const TASK_CLOSURE_ACTION_TYPES = ["task_done"] as const;

export function isTaskClosureAsk(actionType: string | null | undefined): boolean {
    return (TASK_CLOSURE_ACTION_TYPES as readonly (string | null | undefined)[]).includes(actionType);
}

/** A pending external action older than this expires without a decision (48h). */
export const EXTERNAL_APPROVAL_TTL_MS = 48 * 60 * 60 * 1000;

export const EXPIRED_RESOLUTION_NOTE = "Expired after 48h without a decision";

/**
 * May the requesting agent act? Only an explicit "approved" says yes. Every
 * other state — including "dismissed" and "expired" — means do NOT act.
 */
export function mayProceed(status: string | null | undefined): boolean {
    return status === "approved";
}

export function isExternalAction(actionType: string | null | undefined): boolean {
    return Boolean(actionType) && (EXTERNAL_ACTION_TYPES as readonly string[]).includes(actionType as string);
}

/**
 * Is a pending approval a stale ask that the sweep should expire?
 *
 * Default-include: every ask expires on the TTL except a task closure
 * ({@link TASK_CLOSURE_ACTION_TYPES}). The rule deliberately does not ask what
 * kind of action it is, so an unknown type, a `deploy`, or a card that carries
 * no type at all cannot slip through — and the owners/admins fallback tier needs
 * no special case, because routing never enters this predicate.
 */
export function isExpirableApproval(
    input: { status: string; actionType: string; requestedAtMs: number },
    nowMs: number,
): boolean {
    return input.status === "pending"
        && !isTaskClosureAsk(input.actionType)
        && nowMs - input.requestedAtMs > EXTERNAL_APPROVAL_TTL_MS;
}

/** Is a pending approval old enough that approving it needs a second look? (Any action type.) */
export function isStaleApproval(requestedAtMs: number, nowMs: number): boolean {
    return nowMs - requestedAtMs > EXTERNAL_APPROVAL_TTL_MS;
}

/** Whole days a request has been waiting, at least 1 — for the confirmation copy. */
export function approvalAgeDays(requestedAtMs: number, nowMs: number): number {
    return Math.max(1, Math.floor((nowMs - requestedAtMs) / (24 * 60 * 60 * 1000)));
}

/**
 * The task state a resolution moves the linked tasks to, or null to leave them
 * untouched.
 *
 * - approved + task_done: close the task.
 * - approved (any other action): "go ahead" — the task goes back to in_progress.
 * - rejected: back to the agent to revise.
 * - dismissed / expired: LEAVE THE TASK AS IT IS. A dismissal means the action
 *   is obsolete, so there is nothing to rework and nothing to complete; the
 *   least-destructive path is no state change. (The task still sits where the
 *   approval request put it — `review` — and a human decides what to do with
 *   it, but the agent is explicitly told not to act.)
 */
export function resolutionTaskState(
    status: ApprovalDecision | "expired",
    actionType: string,
): typeof TASK_STATES.done | typeof TASK_STATES.inProgress | null {
    if (status === "dismissed" || status === "expired") return null;
    return status === "approved" && actionType === "task_done" ? TASK_STATES.done : TASK_STATES.inProgress;
}

/**
 * The message the requesting agent receives about a decision, and whether the
 * message is worth waking it for. Approved `task_done` is the only case with
 * nothing left to do (deliveryState "resolved"); everything else is queued so
 * the runtime acts on it. Dismissal and expiry both tell the agent, in plain
 * words, NOT to perform the action.
 */
export function approvalDecisionMessage(input: {
    status: ApprovalDecision | "expired";
    actionType: string;
    refs: string;
    note?: string | null;
}): { text: string; deliveryState: "queued" | "resolved" } {
    const note = input.note && input.note.trim() ? input.note.trim() : null;
    const quoted = note ? `: "${note}"` : ".";

    if (input.status === "approved") {
        const next = input.actionType === "task_done"
            ? "The task is closed. Nothing else to do unless the note asks for it."
            : "Go ahead with it now, then update the task (note what you did, attach the evidence) and close it when its acceptance criteria are met.";
        return {
            text: `Approval granted for ${input.refs}${quoted}\n\n${next}`,
            deliveryState: input.actionType === "task_done" ? "resolved" : "queued",
        };
    }

    if (input.status === "rejected") {
        return {
            text: `Approval rejected for ${input.refs}${quoted}\n\nRevise according to the note, update the task, and request approval again when it's ready.`,
            deliveryState: "queued",
        };
    }

    if (input.status === "dismissed") {
        return {
            text: `Approval dismissed for ${input.refs} — do NOT perform this action; it is obsolete.${note ? ` Note: "${note}"` : ""}`,
            deliveryState: "queued",
        };
    }

    return {
        text: `Approval expired for ${input.refs} — do NOT perform this action. Ask again if it is still needed.`,
        deliveryState: "queued",
    };
}

/**
 * "Decisions waiting on a human": the single definition behind the sidebar
 * badge, the dashboard throne/Action inbox and the Approvals page's "Waiting on
 * you". It is exactly what the Approvals page can show and act on:
 *
 * - a pending approval with at least one live linked task (not deleted, in a
 *   live project). One approval is one decision, however many tasks it covers.
 *   A pending approval whose tasks are all gone (or that never had any) has
 *   nothing to show or decide, so it does not count — except a standalone one
 *   (an agent asking to run one action), which is about the action itself;
 * - an "implicit" decision: an open task flagged human-approval-required that
 *   no approval request covers yet (the caller only passes tasks never linked
 *   to any approval; tasks covered by a counted approval are dropped here).
 *
 * Stale external approvals still count until the sweep expires them: the page
 * shows them and asks for a second look before approving.
 */
export function selectPendingDecisions<A extends { id: string }, T extends { id: string }>(input: {
    /** Pending approvals, in display order. */
    pending: A[];
    links: { approvalId: string; taskId: string }[];
    /** Live (not deleted, live project) tasks linked to the pending approvals. */
    liveLinkedTasks: T[];
    /** Live open tasks that require approval and have no approval request. */
    approvalRequiredTasks: T[];
    /** Approvals that stand on their own without a task (an agent's ask-first action permission). */
    standalone?: (approval: A) => boolean;
}): { approvals: { approval: A; tasks: T[] }[]; implicit: T[]; count: number } {
    const liveById = new Map(input.liveLinkedTasks.map((t) => [t.id, t]));
    const taskIdsByApproval = new Map<string, string[]>();
    for (const link of input.links) {
        const list = taskIdsByApproval.get(link.approvalId) ?? [];
        if (!list.includes(link.taskId)) list.push(link.taskId);
        taskIdsByApproval.set(link.approvalId, list);
    }

    const covered = new Set<string>();
    const approvals: { approval: A; tasks: T[] }[] = [];
    const seen = new Set<string>();
    for (const approval of input.pending) {
        if (seen.has(approval.id)) continue;
        seen.add(approval.id);
        const tasks = (taskIdsByApproval.get(approval.id) ?? []).flatMap((id) => liveById.get(id) ?? []);
        if (tasks.length === 0 && !input.standalone?.(approval)) continue;
        for (const t of tasks) covered.add(t.id);
        approvals.push({ approval, tasks });
    }

    const implicit: T[] = [];
    for (const task of input.approvalRequiredTasks) {
        if (covered.has(task.id)) continue;
        covered.add(task.id);
        implicit.push(task);
    }

    return { approvals, implicit, count: approvals.length + implicit.length };
}
