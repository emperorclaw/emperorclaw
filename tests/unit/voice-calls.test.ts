import { test } from "node:test";
import assert from "node:assert/strict";
import { answerVoiceRequest, nextVoiceRequests, parseVoiceDelegation, requestVoiceSession, resetVoiceCalls } from "../../src/lib/voice-calls";

const company = "c1", agent = "a1";

test("a call request reaches the waiting bridge once and its answer reaches the caller", async () => {
    resetVoiceCalls();
    const waiting = nextVoiceRequests(company, agent, 2000);
    const call = requestVoiceSession({ companyId: company, agentId: agent, agentName: "Builder", sdp: "v=0 offer", history: [] }, 2000);
    const [request] = await waiting;
    assert.equal(request.sdp, "v=0 offer");
    assert.deepEqual(await nextVoiceRequests(company, agent, 0), [], "claimed requests are not handed out twice");
    assert.equal(answerVoiceRequest(company, "other", request.id, { ok: true, sdp: "x", sessionId: null }), false, "another agent cannot answer");
    assert.equal(answerVoiceRequest(company, agent, request.id, { ok: true, sdp: "v=0 answer", sessionId: "s1" }), true);
    assert.deepEqual(await call, { ok: true, sdp: "v=0 answer", sessionId: "s1" });
    assert.equal(answerVoiceRequest(company, agent, request.id, { ok: true, sdp: "late", sessionId: null }), false);
});

test("an unanswered call fails instead of hanging", async () => {
    resetVoiceCalls();
    const result = await requestVoiceSession({ companyId: company, agentId: agent, agentName: "Builder", sdp: "v=0", history: [] }, 30);
    assert.equal(result.ok, false);
    assert.deepEqual(await nextVoiceRequests(company, agent, 0), []);
});

test("voice delegation metadata is validated", () => {
    assert.equal(parseVoiceDelegation({ callId: "nope", delegationId: "d" }), null);
    assert.deepEqual(parseVoiceDelegation({ callId: "11111111-1111-4111-8111-111111111111", delegationId: "del_1", context: "user: hi" }),
        { callId: "11111111-1111-4111-8111-111111111111", delegationId: "del_1", context: "user: hi" });
});
