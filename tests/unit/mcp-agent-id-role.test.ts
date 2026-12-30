import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { MCP_AGENT_ID_TOOLS, mcpAgentIdNamesActor } from "../../src/lib/action-policy";

const toolsDir = path.join(__dirname, "../../src/lib/mcp-server/tools");

/** Tools whose input schema declares an `agentId` argument, scanned from source. */
function toolsWithAgentIdArg(): string[] {
    const names = new Set<string>();
    for (const file of readdirSync(toolsDir).filter((f) => f.endsWith(".ts"))) {
        const source = readFileSync(path.join(toolsDir, file), "utf8");
        for (const match of source.matchAll(/registerTool\(\s*"([a-z_]+)",\s*\{([\s\S]*?)\},\s*async\s*\(/g)) {
            if (/\bagentId\s*:\s*z\./.test(match[2])) names.add(match[1]);
        }
    }
    return [...names].sort();
}

test("every MCP tool with an agentId argument is classified as actor or subject", () => {
    const scanned = toolsWithAgentIdArg();
    assert.ok(scanned.length >= 10, `found ${scanned.length} tools with agentId; the scan is broken`);
    assert.deepEqual(scanned.filter((name) => !(name in MCP_AGENT_ID_TOOLS)), [], "tools with an agentId argument missing from MCP_AGENT_ID_TOOLS");
    assert.deepEqual(Object.keys(MCP_AGENT_ID_TOOLS).filter((name) => !scanned.includes(name)), [], "classified tools that no longer take agentId");
});

test("the table marks acting tools, including read tools, and never subjects or filters", () => {
    for (const name of ["check_action", "send_message", "get_group", "create_group", "request_approval", "add_task_note", "claim_task", "update_objective"]) {
        assert.equal(MCP_AGENT_ID_TOOLS[name], "actor", name);
        assert.equal(mcpAgentIdNamesActor(name), true, name);
    }
    for (const name of ["get_agent", "get_agent_health", "get_organization", "update_agent", "list_objectives", "read_thread", "get_knowledge_context", "create_automation", "run_automation"]) {
        assert.equal(MCP_AGENT_ID_TOOLS[name], "subject", name);
        assert.equal(mcpAgentIdNamesActor(name), false, name);
    }
    assert.equal(mcpAgentIdNamesActor("list_projects"), false, "unknown tools never act through agentId");
});
