/**
 * A governed deploy ask is creatable and decidable (0.42.22).
 *
 * `deploy` is the type a release belongs to, and a release ask used to be born
 * as `publish` only because the tool never offered `deploy`. This pins the whole
 * path: the MCP tool and REST both accept `deploy`, the card records the type,
 * routing gives it a real approver chain (not the chain-less legacy shape that
 * `decide_approval` answers 404 on), an approver can decide it, and the task
 * resumes rather than closing.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dbAvailable, getDb, getSchema, resetDb, seedAgent } from "./_helper";
import { actAs, bearer, call, mcpClientFor, seedHuman, seedMcpToken } from "./_access-helper";

const maybe = dbAvailable ? test : test.skip;

const parse = (text: string) => JSON.parse(text) as Record<string, unknown>;

async function world() {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const [creator] = await db.insert(schema.users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(schema.companies).values({ name: "Deploy Co", createdByUserId: creator.id }).returning();
    const companyId = company.id;
    const owner = await seedHuman(companyId, "owner");
    const qa = await seedAgent(companyId, { name: "Qa" });
    const [project] = await db.insert(schema.projects).values({ companyId, goal: "Ship 0.42.22", status: "active" }).returning();
    const [task] = await db.insert(schema.tasks).values({
        companyId, projectId: project.id, taskType: "work", state: "in_progress", assignedAgentId: qa.id,
        inputJson: { title: "Release 0.42.22 to production" },
    }).returning();
    return { companyId, owner, qa, task, db, schema, eq };
}

type World = Awaited<ReturnType<typeof world>>;

async function row(w: World, approvalId: string) {
    return (await w.db.select().from(w.schema.approvals).where(w.eq(w.schema.approvals.id, approvalId)))[0];
}

const rationale = "Ships the deploy-ask fix: v0.42.22 to brain.malecu.eu, /api/health readback, rollback = previous image.";

maybe("request_approval over the MCP tool path records a deploy ask with a real approver chain", async () => {
    const w = await world();
    const qa = await mcpClientFor(w.companyId, w.qa.id);
    const res = await qa.tool("request_approval", { taskId: w.task.id, rationale, actionType: "deploy" });
    assert.equal(res.isError, false, res.text);
    const body = parse(res.text);
    assert.equal(body.status, "pending");
    const approvalId = (body.approval as { id: string }).id;

    const stored = await row(w, approvalId);
    assert.equal(stored.actionType, "deploy", "the card records the type it was asked for");
    assert.ok(stored.approverKind, "the ask is routed, not chain-less");
    assert.ok(Array.isArray(stored.approverChainJson) && (stored.approverChainJson as unknown[]).length > 0, "the chain is stored");
});

maybe("the REST path accepts actionType=deploy and the card is decidable by an approver", async () => {
    const w = await world();
    const token = await seedMcpToken(w.companyId, w.qa.id);
    const route = await import("@/app/api/mcp/approvals/route");
    const res = await call(route.POST as never, "/api/mcp/approvals", {
        method: "POST",
        headers: bearer(token),
        body: { taskId: w.task.id, rationale, actionType: "deploy" },
    });
    assert.equal(res.status, 201, res.text);
    const approvalId = (res.json.approval as { id: string }).id;
    assert.equal((await row(w, approvalId)).actionType, "deploy");

    // The owner decides it through the normal card path.
    actAs(w.owner);
    const patch = await import("@/app/api/approvals/[id]/route");
    const decided = await call(patch.PATCH as never, `/api/approvals/${approvalId}`, {
        method: "PATCH", params: { id: approvalId }, body: { status: "approved", resolutionNote: "Go." },
    });
    assert.equal(decided.status, 200, decided.text);
    const after = await row(w, approvalId);
    assert.equal(after.status, "approved");
    assert.ok(after.resolvedAt, "an approved deploy ask is terminal, not left pending");
    assert.equal(after.resolverUserId, w.owner.userId);

    const [task] = await w.db.select().from(w.schema.tasks).where(w.eq(w.schema.tasks.id, w.task.id));
    assert.equal(task.state, "in_progress", "an approved deploy resumes the task instead of closing it");
});
