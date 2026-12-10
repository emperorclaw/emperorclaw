import { test } from "node:test";
import assert from "node:assert/strict";
import {
    EXTERNAL_ACTION_TYPES,
    EXTERNAL_APPROVAL_TTL_MS,
    TASK_CLOSURE_ACTION_TYPES,
    isTaskClosureAsk,
    approvalAgeDays,
    approvalDecisionMessage,
    isExpirableApproval,
    isExternalAction,
    isStaleApproval,
    mayProceed,
    resolutionTaskState,
    selectPendingDecisions,
} from "../../src/lib/approval-status";

const H = 3_600_000;

test("mayProceed is true only for an explicit approval", () => {
    assert.equal(mayProceed("approved"), true);
    for (const status of ["pending", "rejected", "dismissed", "expired", null, undefined]) {
        assert.equal(mayProceed(status), false, `${status} must not proceed`);
    }
});

test("a deploy ask is a governed external action that expires like any other", () => {
    // The type a release belongs to: governed, and never immortal.
    assert.equal(isExternalAction("deploy"), true);
    assert.equal(isTaskClosureAsk("deploy"), false);
    const asked = 1_000_000;
    assert.equal(isExpirableApproval({ status: "pending", actionType: "deploy", requestedAtMs: asked }, asked + 49 * H), true);
    assert.equal(isExpirableApproval({ status: "pending", actionType: "deploy", requestedAtMs: asked }, asked + 1 * H), false);
    assert.equal(isExternalAction("task_done"), false);
});

test("external actions are the outward/irreversible ones, never task_done", () => {
    for (const action of EXTERNAL_ACTION_TYPES) assert.equal(isExternalAction(action), true);
    assert.equal(isExternalAction("task_done"), false);
    assert.equal(isExternalAction(null), false);
    assert.ok(!(EXTERNAL_ACTION_TYPES as readonly string[]).includes("task_done"));
});

test("isExpirableApproval: every ask expires on the TTL except a task closure", () => {
    const now = 100 * H;
    const ask = (actionType: string, stale = true) => ({
        status: "pending",
        actionType,
        requestedAtMs: now - (stale ? EXTERNAL_APPROVAL_TTL_MS + H : EXTERNAL_APPROVAL_TTL_MS - H),
    });

    // Default-include: a stale intent to act expires whether or not anyone
    // remembered to list the type. `deploy` and a request_approval card carrying
    // an unlisted key are the two shapes that used to stay pending for weeks.
    for (const actionType of [
        "send_email", "publish", "spend", "delete",
        "deploy", "release", "post_social", "spend_money", "delete_data",
        "some_future_key", "",
    ]) {
        assert.equal(isExpirableApproval(ask(actionType), now), true, `${actionType || "<empty>"} must expire on the TTL`);
    }

    // The one documented exception: a closure sign-off waits as long as it needs to.
    assert.equal(isExpirableApproval(ask("task_done"), now), false, "a task_done ask never auto-expires");

    assert.equal(isExpirableApproval(ask("deploy", false), now), false, "under 48h stays pending");
    assert.equal(isExpirableApproval({ ...ask("deploy"), status: "approved" }, now), false, "resolved approvals never expire");
    assert.equal(isExpirableApproval({ ...ask("deploy"), status: "dismissed" }, now), false, "only pending asks are swept");
});

test("the expiry exclusion is exactly the closure asks and nothing else", () => {
    assert.deepEqual([...TASK_CLOSURE_ACTION_TYPES], ["task_done"], "adding a closure ask is a deliberate, reviewable edit");
    assert.equal(isTaskClosureAsk("task_done"), true);
    for (const actionType of ["deploy", "publish", "send_email", "spend", "delete", "", "task_done_x", null, undefined]) {
        assert.equal(isTaskClosureAsk(actionType), false, `${String(actionType)} is an intent to act`);
    }
});

test("isStaleApproval and approvalAgeDays flag any approval older than 48h", () => {
    const now = 100 * H;
    assert.equal(isStaleApproval(now - 48 * H + H, now), false);
    assert.equal(isStaleApproval(now - 48 * H - H, now), true);
    assert.equal(approvalAgeDays(now - 4 * 24 * H, now), 4);
    assert.equal(approvalAgeDays(now - H, now), 1, "never reports 0 days");
});

test("resolutionTaskState: dismiss/expire leave the task untouched, reject/approve move it", () => {
    assert.equal(resolutionTaskState("dismissed", "send_email"), null);
    assert.equal(resolutionTaskState("expired", "send_email"), null);
    assert.equal(resolutionTaskState("rejected", "send_email"), "in_progress");
    assert.equal(resolutionTaskState("approved", "send_email"), "in_progress");
    assert.equal(resolutionTaskState("approved", "task_done"), "done");
});

test("approvalDecisionMessage: dismissal tells the agent not to act, with the note", () => {
    const message = approvalDecisionMessage({
        status: "dismissed",
        actionType: "send_email",
        refs: "[Email](emperor://task/t1)",
        note: "No longer needed",
    });
    assert.match(message.text, /^Approval dismissed for \[Email\]\(emperor:\/\/task\/t1\) — do NOT perform this action; it is obsolete\./);
    assert.match(message.text, /No longer needed/);
    assert.equal(message.deliveryState, "queued", "the agent is woken so it stops waiting");

    const noNote = approvalDecisionMessage({ status: "dismissed", actionType: "publish", refs: "[Post](emperor://task/t2)" });
    assert.match(noNote.text, /do NOT perform this action/);
    assert.ok(!noNote.text.includes('Note: ""'));
});

test("approvalDecisionMessage: expiry tells the agent not to act and to ask again", () => {
    const message = approvalDecisionMessage({ status: "expired", actionType: "send_email", refs: "[Email](emperor://task/t1)" });
    assert.match(message.text, /^Approval expired for \[Email\]\(emperor:\/\/task\/t1\) — do NOT perform this action\. Ask again if it is still needed\.$/);
    assert.equal(message.deliveryState, "queued");
});

test("approvalDecisionMessage: approved task_done resolves; other approvals queue", () => {
    const closed = approvalDecisionMessage({ status: "approved", actionType: "task_done", refs: "x" });
    assert.equal(closed.deliveryState, "resolved");
    assert.match(closed.text, /^Approval granted for x\./);
    const action = approvalDecisionMessage({ status: "approved", actionType: "send_email", refs: "x", note: "go" });
    assert.equal(action.deliveryState, "queued");
    assert.match(action.text, /Approval granted for x: "go"/);
});

test("pending decisions: one per approval with a live task, plus uncovered approval-required tasks", () => {
    const t = (id: string) => ({ id });
    const result = selectPendingDecisions({
        pending: [{ id: "multi" }, { id: "orphan" }, { id: "dead" }, { id: "multi" }],
        links: [
            { approvalId: "multi", taskId: "t1" }, { approvalId: "multi", taskId: "t2" },
            { approvalId: "dead", taskId: "deleted-task" },
        ],
        // "deleted-task" is soft-deleted, so the loader never returns it.
        liveLinkedTasks: [t("t1"), t("t2")],
        approvalRequiredTasks: [t("t2"), t("flagged"), t("flagged")],
    });
    assert.deepEqual(result.approvals.map((a) => [a.approval.id, a.tasks.map((x) => x.id)]), [["multi", ["t1", "t2"]]],
        "a two-task approval is one decision; taskless and dead-task approvals cannot be shown or decided");
    assert.deepEqual(result.implicit.map((x) => x.id), ["flagged"], "covered and duplicate tasks are not implicit decisions");
    assert.equal(result.count, 2);
});

test("pending decisions: nothing waiting is zero", () => {
    const result = selectPendingDecisions({ pending: [{ id: "orphan" }], links: [], liveLinkedTasks: [], approvalRequiredTasks: [] });
    assert.equal(result.count, 0);
});
