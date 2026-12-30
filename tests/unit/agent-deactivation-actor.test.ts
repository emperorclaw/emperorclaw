import test from "node:test";
import assert from "node:assert/strict";
import { restActingAgentRef } from "../../src/lib/action-policy";
import { isDeactivated } from "../../src/lib/agent-operating-state";

const q = (query: string) => new URLSearchParams(query);

test("restActingAgentRef reads the acting agent the way each request names it", () => {
    assert.equal(restActingAgentRef("GET", "/api/mcp/messages/sync", q("agentId=Ada"), null), "Ada");
    assert.equal(restActingAgentRef("POST", "/api/mcp/agents/heartbeat", null, { agentId: "Ada" }), "Ada");
    assert.equal(restActingAgentRef("POST", "/api/mcp/runtime/register", null, { agentId: "Ada" }), "Ada");
    assert.equal(restActingAgentRef("POST", "/api/mcp/runtime/register", null, { senderId: "Ada" }), "Ada");
    assert.equal(restActingAgentRef("POST", "/api/mcp/runtime/register", null, { from_user_id: "Ada" }), "Ada");
    assert.equal(restActingAgentRef("POST", "/api/mcp/agents/00000000-0000-0000-0000-000000000001/memory", null, {}), "00000000-0000-0000-0000-000000000001");
    assert.equal(restActingAgentRef("POST", "/api/mcp/agents/00000000-0000-0000-0000-000000000001/memory?agentId=Ada", q("agentId=Ada"), null), "Ada");
});

test("restActingAgentRef never mistakes a target for the actor", () => {
    // PATCH /agents/{id}: the path id is the subject, not the actor.
    assert.equal(restActingAgentRef("PATCH", "/api/mcp/agents/00000000-0000-0000-0000-000000000001", null, {}), null);
    assert.equal(restActingAgentRef("GET", "/api/mcp/agents/00000000-0000-0000-0000-000000000001", null, null), null);
    // A message recipient is a target.
    assert.equal(restActingAgentRef("POST", "/api/mcp/messages/send", null, { targetAgentId: "Ada", text: "hi" }), null);
    // Assigning a task is not acting as the assignee.
    assert.equal(restActingAgentRef("POST", "/api/mcp/tasks/abc/assign", null, { agentId: "Ada", mode: "assign" }), null);
    // An agent request's agent is the recipient.
    assert.equal(restActingAgentRef("POST", "/api/mcp/requests", null, { agentId: "Ada", prompt: "x" }), null);
    // Claiming acts as the agent.
    assert.equal(restActingAgentRef("POST", "/api/mcp/tasks/abc/assign", null, { agentId: "Ada", mode: "claim" }), "Ada");
    assert.equal(restActingAgentRef("POST", "/api/mcp/tasks/claim", null, { agentId: "Ada" }), "Ada");
    // Sending a message acts as from_user_id first, then agentId.
    assert.equal(restActingAgentRef("POST", "/api/mcp/messages/send", null, { from_user_id: "Ada", agentId: "Bob" }), "Ada");
});

test("restActingAgentRef keeps GET subjects and filters readable for an operator, but refuses work and secrets", () => {
    const id = "00000000-0000-0000-0000-000000000001";
    // Reads where the id names the subject or filters a collection.
    assert.equal(restActingAgentRef("GET", `/api/mcp/agents/${id}/memory`, null, null), null);
    assert.equal(restActingAgentRef("GET", `/api/mcp/agents/${id}/memory`, q("agentId=Ada"), null), null);
    assert.equal(restActingAgentRef("GET", "/api/mcp/tasks", q("agentId=Ada"), null), null);
    assert.equal(restActingAgentRef("GET", "/api/mcp/artifacts", q("agentId=Ada"), null), null);
    // Work, secrets, resources and integration leases still act as the named agent.
    assert.equal(restActingAgentRef("GET", "/api/mcp/messages/sync", q("agentId=Ada"), null), "Ada");
    assert.equal(restActingAgentRef("GET", "/api/mcp/voice/requests", q("agentId=Ada"), null), "Ada");
    assert.equal(restActingAgentRef("GET", "/api/mcp/runtime/env-vars", q("agentId=Ada"), null), "Ada");
    assert.equal(restActingAgentRef("GET", "/api/mcp/resources", q("agentId=Ada"), null), "Ada");
    assert.equal(restActingAgentRef("GET", `/api/mcp/agents/${id}/integrations`, null, null), id);
});

test("isDeactivated names only the deactivated state", () => {
    assert.equal(isDeactivated({ operatingState: "deactivated" }), true);
    assert.equal(isDeactivated({ operatingState: "paused" }), false);
    assert.equal(isDeactivated({ operatingState: "active" }), false);
    assert.equal(isDeactivated(null), false);
});
