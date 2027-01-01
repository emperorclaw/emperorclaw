import test from "node:test";
import assert from "node:assert/strict";
import { agentStandstill, isPaused, isStopped, resolveOperatingPauseRequest } from "../../src/lib/agent-operating-state";
import { withholdsPausedWork } from "../../src/lib/realtime-delivery";

test("isPaused reads the person's operating state, never the budget meter", () => {
    assert.equal(isPaused({ operatingState: "paused", budgetStatus: "active" }), true);
    assert.equal(isPaused({ operatingState: "active", budgetStatus: "paused" }), false);
    assert.equal(isPaused({ operatingState: "deactivated", budgetStatus: "active" }), false);
    assert.equal(isPaused(null), false);
});

test("isStopped needs both deactivated and offline status", () => {
    assert.equal(isStopped({ operatingState: "deactivated", status: "offline" }), true);
    assert.equal(isStopped({ operatingState: "deactivated", status: "online" }), false);
    assert.equal(isStopped({ operatingState: "active", status: "offline" }), false);
    assert.equal(isStopped({ operatingState: "paused", status: "offline" }), false);
    assert.equal(isStopped({}), false);
    assert.equal(isStopped(null), false);
    assert.equal(isStopped(undefined), false);
});

test("agentStandstill names the cause once, deactivated first", () => {
    assert.equal(agentStandstill({ operatingState: "active", budgetStatus: "active" }), null);
    assert.equal(agentStandstill({ operatingState: "paused", budgetStatus: "active" }), "paused");
    assert.equal(agentStandstill({ operatingState: "paused", budgetStatus: "paused" }), "paused");
    assert.equal(agentStandstill({ operatingState: "deactivated", budgetStatus: "active" }), "deactivated");
    assert.equal(agentStandstill({ operatingState: "deactivated", budgetStatus: "paused" }), "deactivated");
    assert.equal(agentStandstill({ operatingState: "active", budgetStatus: "paused" }), "budget");
    assert.equal(agentStandstill(null), null);
});

test("compatibility mapping: a person's pause never writes budgetStatus paused", () => {
    assert.deepEqual(resolveOperatingPauseRequest({ budgetStatus: "paused" }), { paused: true });
    assert.deepEqual(resolveOperatingPauseRequest({ operatingState: "paused" }), { paused: true });
    assert.deepEqual(resolveOperatingPauseRequest({ operatingState: "active" }), { paused: false });
    assert.ok("error" in resolveOperatingPauseRequest({ operatingState: "deactivated" }));
    assert.ok("error" in resolveOperatingPauseRequest({ operatingState: "sleeping" }));
    assert.ok("error" in resolveOperatingPauseRequest({ operatingState: "active", budgetStatus: "paused" }));
});

test("compatibility mapping: budgetStatus active only lifts the budget pause; mobile lifts both", () => {
    assert.deepEqual(resolveOperatingPauseRequest({ budgetStatus: "active" }), { budgetStatus: "active" });
    assert.deepEqual(resolveOperatingPauseRequest({ budgetStatus: "active" }), { budgetStatus: "active" });
    // Still budget active: nothing changes, and it can never touch operatingState.
    assert.deepEqual(resolveOperatingPauseRequest({ budgetStatus: "active" }), { budgetStatus: "active" });
    // Mobile { paused: false } sends both fields.
    assert.deepEqual(resolveOperatingPauseRequest({ operatingState: "active", budgetStatus: "active" }), { paused: false, budgetStatus: "active" });
});

test("realtime socket withholds work for a paused agent but passes only runtime controls, so its sync cursor stays put", () => {
    const socket = { agentId: "agent-1", operatingState: "paused" };
    const threadMessage = (message: Record<string, unknown>) => ({ payload: { type: "thread_message", message } });
    assert.equal(withholdsPausedWork(threadMessage({ senderType: "human", deliveryState: "queued" }), socket), true);
    assert.equal(withholdsPausedWork(threadMessage({ senderType: "human", targetAgentId: "agent-1" }), socket), true);
    assert.equal(withholdsPausedWork(threadMessage({ senderType: "system", metadataJson: { runtimeControl: { action: "kill" } } }), socket), false);
    assert.equal(withholdsPausedWork(threadMessage({ senderType: "agent", senderId: "agent-1" }), socket), true);
    assert.equal(withholdsPausedWork(threadMessage({ senderType: "agent", senderId: "agent-2" }), socket), true);
    assert.equal(withholdsPausedWork(threadMessage({ senderType: "human", targetAgentId: "agent-2" }), socket), true);
    assert.equal(withholdsPausedWork(threadMessage({ senderType: "human", deliveryState: "cancelled" }), socket), true);
    assert.equal(withholdsPausedWork(threadMessage({ senderType: "human" }), { agentId: "agent-1", operatingState: "active" }), false);
    assert.equal(withholdsPausedWork({ payload: { type: "agent_updated" } }, socket), false);
});
