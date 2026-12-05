import { test } from "node:test";
import assert from "node:assert/strict";
import { chunkForCommentary, delegationPrompt, followDelegation, speakable, type Delegation } from "../../src/lib/voice-call-engine";

const asked = "2026-12-06T10:00:00.000Z";
const base: Delegation = { id: "d1", messageId: "m-1", startedAt: Date.parse(asked), spoken: 0, lastThought: "" };
const question = { senderType: "human", text: "How many agents?", createdAt: asked, clientMessageId: "M-1" };
const reply = (text: string, at = "2026-12-06T10:00:05.000Z") => ({ senderType: "agent", text, createdAt: at });

test("speakable strips markdown a voice can't say", () => {
    assert.equal(speakable("## Team\n- **Forge** runs [builds](https://x.y)\n```js\nx()\n```\nDone."), "Team Forge runs builds Done.");
});

test("followDelegation thinks while the agent works, then speaks its finished reply", () => {
    const working = followDelegation(base, { messages: [question], streaming: null, running: { summary: "Listing agents" }, now: base.startedAt + 1000 });
    assert.equal(working.think, "Still working: Listing agents. Not done yet.");
    assert.equal(working.speak, null);
    assert.equal(working.done, false);
    const same = followDelegation(working.delegation, { messages: [question], streaming: null, running: { summary: "Listing agents" }, now: base.startedAt + 2000 });
    assert.equal(same.think, null, "the same step is not repeated");
    const done = followDelegation(working.delegation, { messages: [question, reply("There are **4** agents.")], streaming: null, running: null, now: base.startedAt + 6000 });
    assert.equal(done.speak, "There are 4 agents.");
    assert.equal(done.done, true);
});

test("followDelegation speaks a streaming answer by whole sentences, never twice", () => {
    const first = followDelegation(base, { messages: [question], streaming: "Four agents. Forge is buil", running: { summary: null }, now: base.startedAt });
    assert.equal(first.speak, "Four agents.");
    const rest = followDelegation(first.delegation, { messages: [question, reply("Four agents. Forge is building.")], streaming: null, running: null, now: base.startedAt });
    assert.equal(rest.speak, " Forge is building.");
    assert.equal(rest.done, true);
});

test("followDelegation ignores replies older than the request and [no-reply]", () => {
    const old = followDelegation(base, { messages: [reply("Earlier answer.", "2026-12-06T09:59:00.000Z"), question, reply("[no-reply]")], streaming: null, running: null, now: base.startedAt });
    assert.equal(old.speak, null);
    assert.equal(old.done, false);
    assert.equal(followDelegation(base, { messages: [], streaming: null, running: null, now: base.startedAt + 601_000 }).done, true, "gives up after 10 minutes");
});

test("commentary chunks and delegation prompt", () => {
    assert.deepEqual(chunkForCommentary("One. Two.", 5), ["One.", "Two."]);
    const { prompt, context } = delegationPrompt([
        { speaker: "user", text: "How many ", startMs: 0, endMs: 1 }, { speaker: "user", text: "agents?", startMs: 1, endMs: 2 },
        { speaker: "assistant", text: "Let me check.", startMs: 3, endMs: 4 },
    ]);
    assert.equal(prompt, "How many agents?");
    assert.equal(context, "User: How many agents?\nVoice assistant: Let me check.");
});
