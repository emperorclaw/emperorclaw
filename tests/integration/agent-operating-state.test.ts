import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { dbAvailable, getDb, getSchema, makeRequest, resetDb, seedAgent, seedCompanyWithToken, seedPricing } from "./_helper";
import { actAs, call, seedHuman, seedMcpToken } from "./_access-helper";

/**
 * A person's
 * pause lives in operating_state, apart from the budget meter's budget_status.
 */
const maybe = dbAvailable ? test : test.skip;

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function pauseAgent(companyId: string, agentId: string, userId: string | null, paused: boolean) {
    const { setAgentPaused } = await import("@/lib/agent-lifecycle");
    const { humanActor } = await import("@/lib/audit");
    return setAgentPaused({ companyId, agentId, actor: humanActor(userId), paused });
}

maybe("(a) a person's pause survives the monthly budget rollover", async () => {
    await resetDb();
    const { companyId, userId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, {
        monthlyBudgetCents: 1000, monthlyCostCents: 500, lastResetMonth: "2020-01",
    });
    await pauseAgent(companyId, agent.id, userId, true);

    const { readAgentBudget } = await import("@/lib/agent-budget");
    const result = await readAgentBudget(companyId, agent.id);
    assert.ok(result);
    assert.equal(result.operatingState, "paused");
    assert.equal(result.budgetStatus, "active", "the meter resets its own month");
    assert.equal(result.monthlyCostCents, 0);
    assert.equal(result.lastResetMonth, new Date().toISOString().slice(0, 7));
    assert.equal(result.executionAllowed, false);
    assert.equal(result.budgetBlockReason, "Paused by a person");
});

maybe("(b) a person's pause survives readAgentBudget with reported costs and an old meter stamp", async () => {
    await resetDb();
    const db = await getDb();
    const { agentRuns } = await getSchema();
    const { companyId, userId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, {
        budgetStatus: "paused", budgetPausedMeterVersion: 1,
        monthlyBudgetCents: 100_000, monthlyCostCents: 90_000,
        lastResetMonth: new Date().toISOString().slice(0, 7),
    });
    await pauseAgent(companyId, agent.id, userId, true);
    await db.insert(agentRuns).values({
        id: randomUUID(), companyId, agentId: agent.id, status: "succeeded", costCents: 10, startedAt: new Date(),
    });

    const { readAgentBudget } = await import("@/lib/agent-budget");
    const result = await readAgentBudget(companyId, agent.id);
    assert.ok(result);
    assert.equal(result.operatingState, "paused", "the person's pause is not reconciled away");
    assert.equal(result.budgetStatus, "active", "the old-meter budget pause is reconciled from the ledger");
    assert.equal(result.monthlyCostCents, 10);
    assert.equal(result.executionAllowed, false);
    assert.equal(result.budgetBlockReason, "Paused by a person");
});

maybe("(c) saving a budget cap (even with the old budgetStatus: active patch) does not lift a person's pause", async () => {
    await resetDb();
    await seedPricing("deepseek-v4-flash", 14, 28);
    const { companyId, userId } = await seedCompanyWithToken();
    await seedHuman(companyId, "owner");
    const admin = await seedHuman(companyId, "admin");
    const agent = await seedAgent(companyId, { monthlyBudgetCents: 500 });
    await pauseAgent(companyId, agent.id, userId, true);
    actAs(admin);
    const agentRoute = await import("@/app/api/agents/[id]/route");
    const res = await call(agentRoute.PATCH, `/api/agents/${agent.id}`, {
        method: "PATCH", params: { id: agent.id },
        body: { monthlyBudgetCents: 2500, budgetStatus: "active" },
    });
    actAs(null);
    assert.equal(res.status, 200, res.text);
    assert.equal((res.json.agent as { operatingState: string }).operatingState, "paused");
    assert.equal((res.json.agent as { monthlyBudgetCents: number }).monthlyBudgetCents, 2500);

    const { readAgentBudget } = await import("@/lib/agent-budget");
    const result = await readAgentBudget(companyId, agent.id);
    assert.equal(result?.operatingState, "paused");
    assert.equal(result?.executionAllowed, false);
    assert.equal(result?.budgetBlockReason, "Paused by a person");
});

maybe("(d) a budget pause still works and still resets monthly", async () => {
    await resetDb();
    const db = await getDb();
    const { agents } = await getSchema();
    const { eq } = await import("drizzle-orm");
    await seedPricing("deepseek-v4-flash", 14, 28);
    const { companyId, rawToken } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { llmModel: "deepseek-v4-flash", monthlyBudgetCents: 40 });
    const report = await import("@/app/api/mcp/agents/report-usage/route");
    const reported = await report.POST(makeRequest("http://localhost/api/mcp/agents/report-usage", {
        method: "POST", headers: bearer(rawToken),
        body: { agentId: agent.id, inputTokens: 1_000_000, outputTokens: 1_000_000 },
    }));
    assert.equal(reported.status, 200, await reported.clone().text());
    assert.equal((await reported.json()).budgetStatus, "paused");
    const [afterReport] = await db.select().from(agents).where(eq(agents.id, agent.id));
    assert.equal(afterReport.budgetStatus, "paused");
    assert.equal(afterReport.operatingState, "active");

    const { readAgentBudget } = await import("@/lib/agent-budget");
    const blocked = await readAgentBudget(companyId, agent.id);
    assert.equal(blocked?.executionAllowed, false);
    assert.equal(blocked?.operatingState, "active");
    assert.match(String(blocked?.budgetBlockReason), /^Budget exhausted/);

    await db.update(agents).set({ lastResetMonth: "2020-01" }).where(eq(agents.id, agent.id));
    const rolled = await readAgentBudget(companyId, agent.id);
    assert.equal(rolled?.budgetStatus, "active");
    assert.equal(rolled?.executionAllowed, true);
    assert.equal(rolled?.operatingState, "active");
    assert.equal(rolled?.budgetBlockReason, null);
});

maybe("(e) sync with a company-wide token withholds work while paused and delivers it in order after resume", async () => {
    await resetDb();
    const { companyId, userId, rawToken } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Paused One", provider: "hermes" });
    const { ensureDirectThread, appendThreadMessage } = await import("@/lib/control-plane");
    const thread = await ensureDirectThread(companyId, agent.id);
    const base = Date.parse("2026-12-01T10:00:00.000Z");
    const first = await appendThreadMessage({
        companyId, threadId: thread.id, senderType: "human", senderId: userId, targetAgentId: agent.id,
        text: "first while paused", deliveryState: "queued", createdAt: new Date(base + 1000),
    });
    const second = await appendThreadMessage({
        companyId, threadId: thread.id, senderType: "human", senderId: userId, targetAgentId: agent.id,
        text: "second while paused", deliveryState: "queued", createdAt: new Date(base + 2000),
    });
    const since = new Date(base).toISOString();
    await pauseAgent(companyId, agent.id, userId, true);

    const sync = await import("@/app/api/mcp/messages/sync/route");
    const readSync = async (abortAfterMs: number | null) => {
        const controller = new AbortController();
        const timer = abortAfterMs === null ? null : setTimeout(() => controller.abort(), abortAfterMs);
        const req = new NextRequest(
            `http://localhost/api/mcp/messages/sync?mode=all&agentId=${agent.id}&since=${encodeURIComponent(since)}`,
            { headers: bearer(rawToken), signal: controller.signal },
        );
        const res = await sync.GET(req);
        if (timer) clearTimeout(timer);
        assert.equal(res.status, 200);
        return await res.json() as { messages: { id: string }[] };
    };

    const whilePaused = await readSync(150);
    assert.deepEqual(whilePaused.messages, [], "no work is handed out while paused");

    const db = await getDb();
    const { threadMessages } = await getSchema();
    const { eq } = await import("drizzle-orm");
    const queued = await db.select({ deliveryState: threadMessages.deliveryState }).from(threadMessages).where(eq(threadMessages.threadId, thread.id));
    assert.deepEqual(queued.map((m) => m.deliveryState), ["queued", "queued"], "messages stay queued on the server");

    await pauseAgent(companyId, agent.id, userId, false);
    const afterResume = await readSync(5000);
    assert.deepEqual(afterResume.messages.map((m) => m.id), [first.id, second.id], "delivered in order after resume");
});

maybe("(f) an agent-bound token cannot lift a person's pause", async () => {
    await resetDb();
    const { companyId, userId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Bound" });
    const boundToken = await seedMcpToken(companyId, agent.id);
    await pauseAgent(companyId, agent.id, userId, true);
    const mcpAgentRoute = await import("@/app/api/mcp/agents/[id]/route");
    for (const body of [{ operatingState: "active" }, { budgetStatus: "active" }]) {
        const res = await call(mcpAgentRoute.PATCH, `/api/mcp/agents/${agent.id}`, {
            method: "PATCH", params: { id: agent.id }, body,
            headers: { ...bearer(boundToken), "idempotency-key": randomUUID() },
        });
        assert.equal(res.status, 403, res.text);
    }
    const db = await getDb();
    const { agents } = await getSchema();
    const { eq } = await import("drizzle-orm");
    const [row] = await db.select().from(agents).where(eq(agents.id, agent.id));
    assert.equal(row.operatingState, "paused");
});

maybe("(g) the migration backfill SQL classifies old person pauses and leaves budget pauses alone", async () => {
    await resetDb();
    const db = await getDb();
    const { companyId } = await seedCompanyWithToken();
    const personNoBudget = await seedAgent(companyId, { monthlyBudgetCents: null, budgetStatus: "paused", budgetPausedMeterVersion: null });
    const personUnder = await seedAgent(companyId, { monthlyBudgetCents: 1000, monthlyCostCents: 500, budgetStatus: "paused", budgetPausedMeterVersion: null });
    const personZeroBudget = await seedAgent(companyId, { monthlyBudgetCents: 0, monthlyCostCents: 0, budgetStatus: "paused", budgetPausedMeterVersion: null });
    const exhausted = await seedAgent(companyId, { monthlyBudgetCents: 1000, monthlyCostCents: 1000, budgetStatus: "paused", budgetPausedMeterVersion: null });
    const overSpent = await seedAgent(companyId, { monthlyBudgetCents: 1000, monthlyCostCents: 1200, budgetStatus: "paused", budgetPausedMeterVersion: null });
    const stamped = await seedAgent(companyId, { monthlyBudgetCents: 1000, monthlyCostCents: 500, budgetStatus: "paused", budgetPausedMeterVersion: 2 });
    const active = await seedAgent(companyId, { monthlyBudgetCents: 1000, monthlyCostCents: 500, budgetStatus: "active", budgetPausedMeterVersion: null });

    const dir = path.join(process.cwd(), "src", "db", "migrations");
    const [file] = (await import("node:fs")).readdirSync(dir).filter((name) => /^\d+_agent-operating-state\.sql$/.test(name));
    assert.ok(file, "the agent-operating-state migration exists");
    const sqlText = readFileSync(path.join(dir, file), "utf8");
    const backfill = sqlText.split("--> statement-breakpoint")
        .map((part) => part.trim())
        .find((part) => part.includes('UPDATE "agents"') && part.includes('"operating_state"'));
    assert.ok(backfill, "the migration has the backfill UPDATE");
    const { sql } = await import("drizzle-orm");
    // Twice: the backfill must be idempotent.
    await db.execute(sql.raw(backfill));
    await db.execute(sql.raw(backfill));

    const { agents } = await getSchema();
    const { inArray } = await import("drizzle-orm");
    const rows = await db.select({ id: agents.id, operatingState: agents.operatingState, budgetStatus: agents.budgetStatus }).from(agents)
        .where(inArray(agents.id, [personNoBudget.id, personUnder.id, personZeroBudget.id, exhausted.id, overSpent.id, stamped.id, active.id]));
    const byId = new Map(rows.map((row) => [row.id, row]));
    // "stamped": the old preflight stamped a person's pause too, so the stamp proves nothing.
    for (const id of [personNoBudget.id, personUnder.id, personZeroBudget.id, stamped.id]) {
        assert.equal(byId.get(id)?.operatingState, "paused", "an old person pause becomes operating_state paused");
        assert.equal(byId.get(id)?.budgetStatus, "active", "and leaves the budget column to the meter");
    }
    for (const id of [exhausted.id, overSpent.id, active.id]) {
        assert.equal(byId.get(id)?.operatingState, "active", "every other row is left alone");
    }
    assert.equal(byId.get(exhausted.id)?.budgetStatus, "paused");
    assert.equal(byId.get(overSpent.id)?.budgetStatus, "paused");
    assert.equal(byId.get(active.id)?.budgetStatus, "active");

    // The column already allows the deactivated value slice 2 will use.
    await db.update(agents).set({ operatingState: "deactivated" }).where(inArray(agents.id, [active.id]));
});

maybe("a company-wide token cannot lift a person's pause either", async () => {
    await resetDb();
    const { companyId, userId, rawToken } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Shared token" });
    await pauseAgent(companyId, agent.id, userId, true);
    const route = await import("@/app/api/mcp/agents/[id]/route");
    const res = await call(route.PATCH, `/api/mcp/agents/${agent.id}`, {
        method: "PATCH", params: { id: agent.id }, body: { operatingState: "active" },
        headers: { ...bearer(rawToken), "idempotency-key": randomUUID() },
    });
    assert.equal(res.status, 403, res.text);
    const { readAgentBudget } = await import("@/lib/agent-budget");
    assert.equal((await readAgentBudget(companyId, agent.id))?.operatingState, "paused");
});

maybe("a paused runner skips its automation's slots without pausing the automation", async () => {
    await resetDb();
    const { companyId, userId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Resting" });
    await pauseAgent(companyId, agent.id, userId, true);
    const db = await getDb();
    const { pipelines, pipelineRuns } = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { runScheduledPipelines } = await import("@/lib/pipeline-runs");
    const [pipeline] = await db.insert(pipelines).values({
        companyId, name: "Hourly", slug: `hourly-${randomUUID().slice(0, 8)}`, status: "active", trigger: "cron", scheduledBy: "emperor",
        triggerConfig: { cron: "0 * * * *", timezone: "UTC" }, ownerAgentId: agent.id, nextRunAt: new Date("2026-12-01T10:00:00Z"),
    } as typeof pipelines.$inferInsert).returning();
    for (let i = 0; i < 4; i++) {
        const [outcome] = await runScheduledPipelines(new Date(Date.UTC(2026, 11, 1, 10 + i, 1)));
        assert.equal(outcome?.outcome, "skipped");
    }
    const [after] = await db.select().from(pipelines).where(eq(pipelines.id, pipeline.id));
    assert.equal(after.status, "active", "it runs again once the agent is resumed");
    const runs = await db.select().from(pipelineRuns).where(eq(pipelineRuns.pipelineId, pipeline.id));
    assert.deepEqual(runs.map((run) => run.status), ["skipped"], "repeats share one row");
});

maybe("daily reviews and stall reminders skip a paused agent and return on resume", async () => {
    await resetDb();
    const { companyId, userId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Resting", provider: "hermes" });
    const db = await getDb();
    const { projects, tasks } = await getSchema();
    const [project] = await db.insert(projects).values({ companyId, goal: "Launch", status: "active" }).returning();
    await db.insert(tasks).values({
        companyId, projectId: project.id, taskType: "work", state: "in_progress", assignedAgentId: agent.id,
        inputJson: { title: "Write the report" }, updatedAt: new Date(Date.now() - 3 * 24 * 3_600_000),
    });
    const { reviewCompany } = await import("@/lib/agent-routines");
    const { runStallSweep } = await import("@/lib/stall-sweep");
    await pauseAgent(companyId, agent.id, userId, true);
    assert.equal(await reviewCompany(companyId), 0);
    assert.equal(await runStallSweep(), 0);
    await pauseAgent(companyId, agent.id, userId, false);
    assert.ok(await runStallSweep() > 0, "the same task is reminded once the agent is resumed");
    assert.equal(await reviewCompany(companyId), 1);
});
