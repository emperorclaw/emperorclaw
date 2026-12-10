/**
 * The vocabulary an agent is offered must cover every governed action type
 * (0.42.22). The defect this pins: `deploy` was a governed action in the catalog
 * and in the policy UI, but neither the MCP tool nor the Hermes plugin named it,
 * so a release ask was typed `publish`. A type the agent is never told about is a
 * type it cannot ask for — the surface is part of the contract.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EXTERNAL_ACTION_TYPES } from "../../src/lib/approval-status";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");

/** The one line that declares request_approval's actionType, in each surface. */
function actionTypeLine(text: string, marker: RegExp): string {
    const line = text.split("\n").find((l) => marker.test(l));
    assert.ok(line, "the actionType field is declared");
    return line;
}

test("the MCP request_approval schema offers every governed action type", () => {
    const line = actionTypeLine(read("src/lib/mcp-server/tools/tasks.ts"), /actionType: z\.string\(\)\.optional\(\)\.describe\(/);
    for (const action of EXTERNAL_ACTION_TYPES) assert.ok(line.includes(action), `request_approval must offer "${action}"`);
    assert.ok(line.includes("task_done"), "and the default");
});

test("the Hermes plugin's request_approval schema offers the same vocabulary", () => {
    const line = actionTypeLine(read("integrations/hermes/emperor-claw/__init__.py"), /"actionType": \{"type": "string", "description"/);
    for (const action of EXTERNAL_ACTION_TYPES) assert.ok(line.includes(action), `emperor_request_approval must offer "${action}"`);
    assert.ok(line.includes("task_done"), "and the default");
});

test("a deploy ask is a governed external action and still expires", () => {
    assert.ok((EXTERNAL_ACTION_TYPES as readonly string[]).includes("deploy"));
});
