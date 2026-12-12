import { test } from "node:test";
import assert from "node:assert/strict";
import { assistantLabelFromTokenName, GENERIC_ASSISTANT_LABEL } from "../../src/lib/mcp-assistant-label";
import { OPERATOR_GUIDE } from "../../src/lib/mcp-server/instructions";

test("well-known assistant connections are named on the person's messages", () => {
    assert.equal(assistantLabelFromTokenName("oauth:Claude"), "Claude");
    assert.equal(assistantLabelFromTokenName("oauth:ChatGPT"), "ChatGPT");
    assert.equal(assistantLabelFromTokenName("oauth:OpenAI Connector"), "ChatGPT");
    assert.equal(assistantLabelFromTokenName("Claude Code on Mac"), "Claude");
});

test("any other token name reads as a generic assistant", () => {
    assert.equal(assistantLabelFromTokenName("berry5 4gb"), GENERIC_ASSISTANT_LABEL);
    assert.equal(assistantLabelFromTokenName(null), GENERIC_ASSISTANT_LABEL);
    assert.equal(assistantLabelFromTokenName("oauth:"), GENERIC_ASSISTANT_LABEL);
});

test("the assistant guide tells it to talk as the person, not as an agent", () => {
    assert.match(OPERATOR_GUIDE, /no `agentId`/);
    assert.match(OPERATOR_GUIDE, /Never send as an agent/);
});
