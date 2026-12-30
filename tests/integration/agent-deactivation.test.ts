import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { dbAvailable, getDb, getSchema, resetDb, seedAgent, seedCompanyWithToken } from "./_helper";
import { actAs, bearer, call, mcpClientFor, seedHuman, seedMcpToken } from "./_access-helper";

process.env.EMPEROR_CLAW_MASTER_KEY ??= "test-master-key";

const maybe = dbAvailable ? test : test.skip;

async function deactivate(companyId: string, agentId: string, userId: string | null = null, reason?: string) {
    const { deactivateAgent } = await import("@/lib/agent-lifecycle");
    const { humanActor } = await import("@/lib/audit");
    return deactivateAgent({ companyId, agentId, actor: humanActor(userId), reason });
}

async function reactivate(companyId: string, agentId: string, userId: string | null = null) {
    const { reactivateAgent } = await import("@/lib/agent-lifecycle");
    const { humanActor } = await import("@/lib/audit");
    return reactivateAgent({ companyId, agentId, actor: humanActor(userId) });
}

maybe("deactivation runs its side effects in one go and reactivation resumes nothing", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Sunset", provider: "hermes" });
    const other = await seedAgent(companyId, { name: "Boss", approvalSettingsJson: { mode: "agent", agentId: agent.id } });

    const { ensureDirectThread, appendThreadMessage } = await import("@/lib/control-plane");
    const thread = await ensureDirectThread(companyId, agent.id);
    const queued = await appendThreadMessage({
        companyId, threadId: thread.id, senderType: "human", senderId: userId, targetAgentId: agent.id,
        text: "waiting work", deliveryState: "queued",
    });
    const [project] = await db.insert(schema.projects).values({ companyId, goal: "Project", status: "active" }).returning();
    const [task] = await db.insert(schema.tasks).values({
        companyId, projectId: project.id, taskType: "work", state: "in_progress", assignedAgentId: agent.id,
        inputJson: { title: "Owned task" }, leaseOwner: agent.id, leaseSession: "sess-1",
        leaseUntil: new Date(Date.now() + 60_000), processingStartedAt: new Date(),
    }).returning();
    const [objective] = await db.insert(schema.agentObjectives).values({
        companyId, agentId: agent.id, objective: "Ship the release", status: "active",
        nextRunAt: new Date(Date.now() + 60_000),
    }).returning();
    const [pipeline] = await db.insert(schema.pipelines).values({
        companyId, name: "Nightly", ownerAgentId: agent.id, status: "active", trigger: "manual",
    }).returning();

    const { deactivationImpact } = await import("@/lib/agent-lifecycle");
    const impact = await deactivationImpact(companyId, agent.id);
    assert.equal(impact.openTasks.count, 1);
    assert.deepEqual(impact.openTasks.names, ["Owned task"]);
    assert.equal(impact.automations.count, 1);
    assert.deepEqual(impact.automations.names, ["Nightly"]);
    assert.equal(impact.objectives.count, 1);
    assert.deepEqual(impact.objectives.names, ["Ship the release"]);
    assert.equal(impact.isChosenApprover, true, "the chosen approver is reported");

    const result = await deactivate(companyId, agent.id, userId, "Left the company");
    assert.equal(result.changed, true);
    assert.equal(result.agent.operatingState, "deactivated");
    assert.equal(result.agent.operatingStateReason, "Left the company");
    assert.equal(result.agent.operatingStateChangedBy, userId);

    const [row] = await db.select().from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal(row.operatingState, "deactivated");
    const [messageAfter] = await db.select().from(schema.threadMessages).where(eq(schema.threadMessages.id, queued.id));
    assert.equal(messageAfter.deliveryState, "cancelled", "open chat work is cancelled");
    const kill = await db.select().from(schema.threadMessages).where(eq(schema.threadMessages.targetAgentId, agent.id));
    assert.ok(kill.some((m) => {
        const meta = m.metadataJson as { runtimeControl?: { action?: string } } | null;
        return m.senderType === "system" && m.deliveryState === "queued" && meta?.runtimeControl?.action === "kill";
    }), "an agent-wide kill command is queued");
    const [objectiveAfter] = await db.select().from(schema.agentObjectives).where(eq(schema.agentObjectives.id, objective.id));
    assert.equal(objectiveAfter.status, "paused");
    assert.equal(objectiveAfter.nextRunAt, null);
    const [pipelineAfter] = await db.select().from(schema.pipelines).where(eq(schema.pipelines.id, pipeline.id));
    assert.equal(pipelineAfter.status, "paused");
    const [taskAfter] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, task.id));
    assert.equal(taskAfter.assignedAgentId, agent.id, "the assignee is kept");
    assert.equal(taskAfter.leaseOwner, null);
    assert.equal(taskAfter.leaseSession, null);
    assert.equal(taskAfter.leaseUntil, null);
    assert.equal(taskAfter.processingStartedAt, null);

    const audits = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "agent.deactivated"));
    assert.equal(audits.length, 1);
    const payload = audits[0].payloadJson as { after?: Record<string, unknown>; meta?: Record<string, unknown> };
    assert.equal(payload.after?.openChatsCancelled, 1);
    assert.equal(payload.after?.objectivesPaused, 1);
    assert.equal(payload.after?.pipelinesPaused, 1);
    assert.equal(payload.after?.leasesReleased, 1);
    assert.equal(payload.meta?.reason, "Left the company");

    // Idempotent: a second deactivate changes nothing and records nothing new.
    const again = await deactivate(companyId, agent.id, userId);
    assert.equal(again.changed, false);
    assert.equal((await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "agent.deactivated"))).length, 1);

    const back = await reactivate(companyId, agent.id, userId);
    assert.equal(back.changed, true);
    assert.equal(back.agent.operatingState, "active");
    assert.equal(back.agent.operatingStateReason, null);
    const [objectiveResumed] = await db.select().from(schema.agentObjectives).where(eq(schema.agentObjectives.id, objective.id));
    assert.equal(objectiveResumed.status, "paused", "objectives stay paused");
    const [pipelineResumed] = await db.select().from(schema.pipelines).where(eq(schema.pipelines.id, pipeline.id));
    assert.equal(pipelineResumed.status, "paused", "automations stay paused");
    const [messageResumed] = await db.select().from(schema.threadMessages).where(eq(schema.threadMessages.id, queued.id));
    assert.equal(messageResumed.deliveryState, "cancelled", "cancelled work stays cancelled");
    void other;

    const { assertAgentTakesWork, AgentDeactivatedError } = await import("@/lib/agent-lifecycle");
    await deactivate(companyId, agent.id, userId);
    await assert.rejects(() => assertAgentTakesWork(companyId, agent.id), (e: unknown) =>
        e instanceof AgentDeactivatedError && e.code === "agent_deactivated" && e.status === 409);
    await assert.rejects(() => assertAgentTakesWork(companyId, agent.id, { status: 403 }), (e: unknown) =>
        e instanceof AgentDeactivatedError && e.code === "agent_deactivated" && e.status === 403);
});

maybe("acting is refused for a deactivated agent with both a bound and a company-wide token", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId, rawToken } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Deact", provider: "hermes", status: "offline" });
    const other = await seedAgent(companyId, { name: "Active", provider: "hermes" });
    const bound = await seedMcpToken(companyId, agent.id);
    const otherBound = await seedMcpToken(companyId, other.id);
    const { ensureDirectThread, appendThreadMessage } = await import("@/lib/control-plane");
    const thread = await ensureDirectThread(companyId, agent.id);
    await appendThreadMessage({
        companyId, threadId: thread.id, senderType: "human", senderId: userId, targetAgentId: agent.id,
        text: "work while deactivated", deliveryState: "queued",
    });
    const [project] = await db.insert(schema.projects).values({ companyId, goal: "Project", status: "active" }).returning();
    const [task] = await db.insert(schema.tasks).values({ companyId, projectId: project.id, taskType: "work", state: "inbox", inputJson: { title: "Task" } }).returning();
    const deactivation = await deactivate(companyId, agent.id, userId);

    const send = await import("@/app/api/mcp/messages/send/route");
    const heartbeat = await import("@/app/api/mcp/agents/heartbeat/route");
    const register = await import("@/app/api/mcp/runtime/register/route");
    const claim = await import("@/app/api/mcp/tasks/claim/route");
    const memory = await import("@/app/api/mcp/agents/[id]/memory/route");
    const resources = await import("@/app/api/mcp/resources/route");
    const leaseRoute = await import("@/app/api/mcp/resources/[id]/lease/route");
    const sync = await import("@/app/api/mcp/messages/sync/route");
    const control = await import("@/app/api/mcp/agents/control/route");
    const agentRoute = await import("@/app/api/mcp/agents/[id]/route");
    const listRoute = await import("@/app/api/mcp/agents/route");
    const assign = await import("@/app/api/mcp/tasks/[id]/assign/route");

    // A kill command is waiting for the runtime.
    const killPoll = await call(control.GET as never, `/api/mcp/agents/control?agentId=${agent.id}`, { headers: bearer(rawToken) });
    assert.equal(killPoll.status, 200);
    const commands = killPoll.json.commands as { id: string; metadataJson: { runtimeControl?: { action?: string } } }[];
    assert.ok(commands.some((c) => c.metadataJson?.runtimeControl?.action === "kill"));
    const ack = await call(control.POST as never, `/api/mcp/agents/control?agentId=${agent.id}`, { method: "POST", headers: bearer(rawToken), body: { commandId: commands[0].id } });
    assert.equal(ack.status, 200);

    for (const token of [bound, rawToken]) {
        const asCompany = token === rawToken;
        const asAgent = asCompany ? agent.id : undefined;
        const auth = bearer(token);

        const sendRes = await call(send.POST as never, "/api/mcp/messages/send", {
            method: "POST", headers: { ...auth, "idempotency-key": randomUUID() },
            body: { agentId: asAgent, text: "hello" },
        });
        assert.equal(sendRes.status, 403, sendRes.text);
        assert.equal(sendRes.json.code, "agent_deactivated");

        const beat = await call(heartbeat.POST as never, "/api/mcp/agents/heartbeat", { method: "POST", headers: auth, body: { agentId: agent.id, currentLoad: 1 } });
        assert.equal(beat.status, 403, beat.text);
        assert.equal(beat.json.code, "agent_deactivated");
        const [afterBeat] = await db.select({ status: schema.agents.status }).from(schema.agents).where(eq(schema.agents.id, agent.id));
        assert.notEqual(afterBeat.status, "online", "a refused heartbeat never sets it online");

        const reg = await call(register.POST as never, "/api/mcp/runtime/register", { method: "POST", headers: auth, body: { runtimeId: `rt-${randomUUID()}`, name: "Bridge", agentId: agent.id } });
        assert.equal(reg.status, 403, reg.text);

        const claimRes = await call(claim.POST as never, "/api/mcp/tasks/claim", {
            method: "POST", headers: { ...auth, "idempotency-key": randomUUID() }, body: { agentId: agent.id },
        });
        assert.equal(claimRes.status, 403, claimRes.text);

        const mem = await call(memory.POST as never, `/api/mcp/agents/${agent.id}/memory`, { method: "POST", headers: auth, body: { content: "remember this" }, params: { id: agent.id } });
        assert.equal(mem.status, 403, mem.text);

        const knowledge = await call(resources.GET as never, `/api/mcp/resources?agentId=${agent.id}`, { headers: auth });
        assert.equal(knowledge.status, 403, knowledge.text);
        assert.equal(knowledge.json.code, "agent_deactivated");

        const lease = await call(leaseRoute.POST as never, `/api/mcp/resources/${randomUUID()}/lease`, {
            method: "POST", headers: { ...auth, "idempotency-key": randomUUID() }, body: { agentId: asAgent ?? agent.id },
        });
        assert.equal(lease.status, 403, lease.text);

        const read = await call(agentRoute.GET as never, `/api/mcp/agents/${agent.id}`, { headers: auth, params: { id: agent.id } });
        assert.equal(read.status, 200, read.text);
        assert.equal((read.json.agent as { executionAllowed: boolean }).executionAllowed, false);
        assert.equal((read.json.agent as { operatingState: string }).operatingState, "deactivated");

        const list = await call(listRoute.GET as never, `/api/mcp/agents${asCompany ? `?agentId=${agent.id}` : ""}`, { headers: auth });
        assert.equal(list.status, 200, list.text);
        assert.ok((list.json.agents as { id: string }[]).some((a) => a.id === agent.id), "the list still includes it");

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 400);
        let settled = false;
        const req = new NextRequest(`http://localhost/api/mcp/messages/sync?agentId=${agent.id}&mode=all&since=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`, { headers: auth, signal: controller.signal });
        const pending = sync.GET(req).then((res) => { settled = true; return res; });
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(settled, false, "the long poll is held instead of answering at once");
        const synced = await pending;
        clearTimeout(timer);
        assert.equal(synced.status, 200, await synced.clone().text());
        assert.deepEqual((await synced.json()).messages, [], "sync gives no work");
    }

    // Legacy agents.upsert refuses a deactivated agent too.
    const legacy = await import("@/app/api/mcp/route");
    const upsert = await call(legacy.POST as never, "/api/mcp", {
        method: "POST", headers: bearer(rawToken),
        body: { jsonrpc: "2.0", id: 1, method: "agents.upsert", params: { name: agent.name } },
    });
    assert.equal(upsert.status, 403, upsert.text);
    assert.equal(upsert.json.code, "agent_deactivated");

    // MCP tools, reads included, and the write tools are refused.
    const client = await mcpClientFor(companyId, agent.id);
    const readTool = await client.tool("list_projects", {});
    assert.equal(readTool.isError, true);
    const writeTool = await client.tool("create_project", { goal: "Nope" });
    assert.equal(writeTool.isError, true);

    // Another active agent with the same company-wide token is unaffected, and may name the deactivated one only as a target (409).
    const otherBeat = await call(heartbeat.POST as never, "/api/mcp/agents/heartbeat", { method: "POST", headers: bearer(rawToken), body: { agentId: other.id, currentLoad: 0 } });
    assert.equal(otherBeat.status, 200, otherBeat.text);
    const targetAssign = await call(assign.POST as never, `/api/mcp/tasks/${task.id}/assign`, {
        method: "POST", headers: { ...bearer(rawToken), "idempotency-key": randomUUID() }, body: { agentId: agent.id, mode: "assign" }, params: { id: task.id },
    });
    assert.equal(targetAssign.status, 409, targetAssign.text);
    assert.equal(targetAssign.json.code, "agent_deactivated");
    const otherBoundRead = await call(agentRoute.GET as never, `/api/mcp/agents/${other.id}`, { headers: bearer(otherBound), params: { id: other.id } });
    assert.equal(otherBoundRead.status, 200);

    // Secrets and leases are refused directly too.
    const { resolveAgentSecretsForRuntime } = await import("@/lib/agent-secrets");
    await assert.rejects(() => resolveAgentSecretsForRuntime(companyId, agent.id), (e: { code?: string }) => e.code === "agent_deactivated");
    const { leaseScopedResource } = await import("@/lib/resources");
    await assert.rejects(() => leaseScopedResource({ companyId, resourceId: randomUUID(), agentId: agent.id }), (e: { code?: string }) => e.code === "agent_deactivated");
    const { mintAgentSetupToken } = await import("@/lib/hermes-provisioning");
    await assert.rejects(() => mintAgentSetupToken(companyId, "deact", agent.id), (e: { code?: string }) => e.code === "agent_deactivated");
    const { envVars } = { envVars: await import("@/app/api/mcp/runtime/env-vars/route") };
    const boundEnv = await call(envVars.GET as never, "/api/mcp/runtime/env-vars", { headers: bearer(bound) });
    assert.equal(boundEnv.status, 403, boundEnv.text);

    // Reactivation restores access with the same tokens.
    await reactivate(companyId, agent.id, userId);
    const beatAfter = await call(heartbeat.POST as never, "/api/mcp/agents/heartbeat", { method: "POST", headers: bearer(bound), body: { agentId: agent.id, currentLoad: 0 } });
    assert.equal(beatAfter.status, 200, beatAfter.text);
    const memAfter = await call(memory.POST as never, `/api/mcp/agents/${agent.id}/memory`, { method: "POST", headers: bearer(bound), body: { content: "back again" }, params: { id: agent.id } });
    assert.equal(memAfter.status, 201, memAfter.text);
    const clientAfter = await mcpClientFor(companyId, agent.id);
    const readAfter = await clientAfter.tool("list_projects", {});
    assert.equal(readAfter.isError, false, readAfter.text);
    void deactivation;
});

maybe("nobody can give a deactivated agent work, and mentions become unreachable", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { companyId, userId, rawToken } = await seedCompanyWithToken();
    const { eq } = await import("drizzle-orm");
    const owner = await seedHuman(companyId, "owner");
    const outsider = await seedHuman(companyId, "member");
    const agent = await seedAgent(companyId, { name: "Target", provider: "hermes" });
    await deactivate(companyId, agent.id, owner.userId);

    // Human chat POST refuses the direct message with 409.
    actAs(owner);
    try {
        const chat = await import("@/app/api/chat/route");
        const res = await call(chat.POST as never, "/api/chat", { method: "POST", body: { targetAgentId: agent.id, text: "hello" } });
        assert.equal(res.status, 409, res.text);
        assert.equal(res.json.code, "agent_deactivated");
    } finally {
        actAs(null);
    }

    // A human @mention is stored unreachable; a targeted message is refused.
    const { ensureDirectThread, ensureTeamThread, appendThreadMessage } = await import("@/lib/control-plane");
    const team = await ensureTeamThread(companyId);
    const mention = await appendThreadMessage({
        companyId, threadId: team.id, senderType: "human", senderId: owner.userId, text: "@Target please check",
    });
    const meta = mention.metadataJson as { unreachableMentions?: string[] };
    assert.ok(meta.unreachableMentions?.includes(agent.id), "the mention is unreachable");
    await assert.rejects(() => appendThreadMessage({
        companyId, threadId: team.id, senderType: "human", senderId: owner.userId, targetAgentId: agent.id, text: "targeted",
    }), (e: { code?: string }) => e.code === "agent_deactivated");
    const dm = await ensureDirectThread(companyId, agent.id, owner.userId);
    await assert.rejects(() => appendThreadMessage({
        companyId, threadId: dm.id, senderType: "human", senderId: owner.userId, targetAgentId: agent.id, text: "direct",
    }), (e: { code?: string }) => e.code === "agent_deactivated");

    // A member without rights gets 403; the owner and the agent's owner may act.
    const deactivateRoute = await import("@/app/api/agents/[id]/deactivate/route");
    actAs(outsider);
    try {
        const denied = await call(deactivateRoute.POST as never, `/api/agents/${agent.id}/deactivate`, { method: "POST", body: {}, params: { id: agent.id } });
        assert.equal(denied.status, 403, denied.text);
        const deniedImpact = await call(deactivateRoute.GET as never, `/api/agents/${agent.id}/deactivate`, { params: { id: agent.id } });
        assert.equal(deniedImpact.status, 403, deniedImpact.text);
    } finally {
        actAs(null);
    }
    const agentOwner = await seedHuman(companyId, "member");
    await db.update(schema.agents).set({ ownerUserId: agentOwner.userId }).where(eq(schema.agents.id, agent.id));
    actAs(agentOwner);
    try {
        const impact = await call(deactivateRoute.GET as never, `/api/agents/${agent.id}/deactivate`, { params: { id: agent.id } });
        assert.equal(impact.status, 200, impact.text);
        const reactivated = await call((await import("@/app/api/agents/[id]/reactivate/route")).POST as never, `/api/agents/${agent.id}/reactivate`, { method: "POST", params: { id: agent.id } });
        assert.equal(reactivated.status, 200, reactivated.text);
    } finally {
        actAs(null);
    }

    // PATCH still refuses 'deactivated'.
    actAs(owner);
    try {
        const patch = await call((await import("@/app/api/agents/[id]/route")).PATCH as never, `/api/agents/${agent.id}`, {
            method: "PATCH", body: { operatingState: "deactivated" }, params: { id: agent.id },
        });
        assert.equal(patch.status, 400, patch.text);
    } finally {
        actAs(null);
    }

    // Approver choice: hidden from the picker and not an eligible approver; routing falls through.
    const { approverPickerOptions, agentAuthorityNow, resolveAskRouting } = await import("@/lib/approval-routing-server");
    const requester = await seedAgent(companyId, { name: "Requester" });
    await db.update(schema.agents).set({ approvalSettingsJson: { mode: "agent", agentId: agent.id } }).where(eq(schema.agents.id, requester.id));
    const [approval] = await db.insert(schema.approvals).values({
        companyId, projectId: null, requesterAgentId: requester.id, actionType: "send_message",
        status: "pending", rationale: "ask", approverKind: "agent", approverAgentId: agent.id,
    }).returning();
    await deactivate(companyId, agent.id, owner.userId);
    const options = await approverPickerOptions(companyId);
    assert.ok(!options.agents.some((a) => a.id === agent.id), "not offered as a picker option");
    const authority = await agentAuthorityNow(companyId, approval, agent.id, []);
    assert.equal(authority.ok, false, "a deactivated agent is never an eligible approver");
    const routing = await resolveAskRouting(companyId, { requesterAgentId: requester.id, projectId: null, actionType: "send_message", metadataJson: {} });
    assert.notEqual(routing?.steps[0]?.kind, "agent");
    void rawToken; void userId;
});

maybe("secrets refuse a deactivated agent through the integrations lease route too", async () => {
    await resetDb();
    const schema = await getSchema();
    const { companyId, userId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Secret Deact" });
    const caller = await seedAgent(companyId, { name: "Caller" });
    const callerToken = await seedMcpToken(companyId, caller.id, "mcp_danger");
    const { createAgentIntegration } = await import("@/lib/agent-integrations");
    const integration = await createAgentIntegration({
        companyId, agentId: agent.id, provider: "test", name: "Test", configJson: {}, secretJson: { token: "sekret" },
    });
    await deactivate(companyId, agent.id, userId);
    const leaseRoute = await import("@/app/api/mcp/agents/[id]/integrations/[integrationId]/lease/route");
    const res = await call(leaseRoute.POST as never, `/api/mcp/agents/${agent.id}/integrations/${integration.id}/lease`, {
        method: "POST", headers: bearer(callerToken), body: { agentId: caller.id }, params: { id: agent.id, integrationId: integration.id },
    });
    assert.equal(res.status, 403, res.text);
    assert.equal(res.json.code, "agent_deactivated", res.text);
    void schema;
});

maybe("lifecycle sweeps do not throw when they meet a deactivated agent", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { companyId, userId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Sweep", provider: "hermes" });
    await deactivate(companyId, agent.id, userId);
    const lifecycle = await import("@/lib/lifecycle");
    await lifecycle.markSilentAgentsOffline();
    await lifecycle.touchAgentLiveness(companyId, agent.id);
    const [row] = await db.select({ status: schema.agents.status }).from(schema.agents).where((await import("drizzle-orm")).eq(schema.agents.id, agent.id));
    assert.notEqual(row.status, "online");
    const { runObjectiveFollowups } = await import("@/lib/agent-objective");
    assert.equal(await runObjectiveFollowups(), 0);
    const { runDailyRoutines } = await import("@/lib/agent-routines");
    await runDailyRoutines();
    const { runStallSweep } = await import("@/lib/stall-sweep");
    await runStallSweep();
    const { flushPendingAgentWakes } = await import("@/lib/task-wake");
    await flushPendingAgentWakes();
    const { runDateRules } = await import("@/lib/automation-rules");
    await runDateRules();
    const { runScheduledPipelines } = await import("@/lib/pipeline-runs");
    await runScheduledPipelines();
    const { reconcileManagedHermesRuntimes } = await import("@/lib/hermes-provisioning");
    const reconciled = await reconcileManagedHermesRuntimes();
    assert.ok(reconciled.checked >= 0);
});

maybe("an operator reads a deactivated agent's subject views but not its work, secrets or name-addressed actor tools", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { companyId, userId, rawToken } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Subject Read", provider: "hermes" });
    await deactivate(companyId, agent.id, userId);

    const memory = await import("@/app/api/mcp/agents/[id]/memory/route");
    const tasks = await import("@/app/api/mcp/tasks/route");
    const artifacts = await import("@/app/api/mcp/artifacts/route");
    const listRoute = await import("@/app/api/mcp/agents/route");
    const voice = await import("@/app/api/mcp/voice/requests/route");
    const auth = bearer(rawToken);

    const mem = await call(memory.GET as never, `/api/mcp/agents/${agent.id}/memory`, { headers: auth, params: { id: agent.id } });
    assert.equal(mem.status, 200, mem.text);
    const taskList = await call(tasks.GET as never, `/api/mcp/tasks?agentId=${agent.id}`, { headers: auth });
    assert.equal(taskList.status, 200, taskList.text);
    const artifactList = await call(artifacts.GET as never, `/api/mcp/artifacts?agentId=${agent.id}`, { headers: auth });
    assert.equal(artifactList.status, 200, artifactList.text);

    // ?agentId=<name> resolves before the scope lookup (named, not 500).
    const byName = await call(listRoute.GET as never, `/api/mcp/agents?agentId=${encodeURIComponent(agent.name)}`, { headers: auth });
    assert.equal(byName.status, 200, byName.text);
    assert.ok((byName.json.agents as { id: string }[]).some((a) => a.id === agent.id));
    const unknown = await call(listRoute.GET as never, "/api/mcp/agents?agentId=No%20Such%20Agent", { headers: auth });
    assert.equal(unknown.status, 404, unknown.text);

    // Work handed to it on GET is still refused.
    const voiceRes = await call(voice.GET as never, `/api/mcp/voice/requests?agentId=${agent.id}&waitMs=0`, { headers: auth });
    assert.equal(voiceRes.status, 403, voiceRes.text);
    assert.equal(voiceRes.json.code, "agent_deactivated");

    // MCP tools over a company-wide connection: an acting agentId is refused, a subject keeps working.
    const operator = await mcpClientFor(companyId, null);
    const actorTool = await operator.tool("check_action", { action: "browse_web", details: {}, agentId: agent.id });
    assert.equal(actorTool.isError, true, actorTool.text);
    assert.match(actorTool.text, /agent_deactivated/);
    const subjectTool = await operator.tool("get_agent", { agentId: agent.id });
    assert.equal(subjectTool.isError, false, subjectTool.text);
    assert.ok(subjectTool.text.includes(agent.id));
    void db; void schema;
});

maybe("deactivation cancels every open message for the agent, later system notices never deliver, and reactivation cancels an unacknowledged kill", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq, and } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Cancel All", provider: "hermes" });
    const { ensureDirectThread, appendThreadMessage } = await import("@/lib/control-plane");
    const thread = await ensureDirectThread(companyId, agent.id);
    const [nudge, handoff] = await db.insert(schema.threadMessages).values([
        { companyId, threadId: thread.id, targetAgentId: agent.id, senderType: "system", text: "Nudge", deliveryState: "queued", metadataJson: { review: true } },
        { companyId, threadId: thread.id, targetAgentId: agent.id, senderType: "agent", senderId: agent.id, text: "Handoff", deliveryState: "queued", metadataJson: { handoff: true } },
    ]).returning();

    await deactivate(companyId, agent.id, userId);
    const rows = await db.select().from(schema.threadMessages).where(eq(schema.threadMessages.threadId, thread.id));
    const byId = new Map(rows.map((row) => [row.id, row.deliveryState]));
    assert.equal(byId.get(nudge.id), "cancelled", "a queued system nudge is cancelled too");
    assert.equal(byId.get(handoff.id), "cancelled", "a queued agent handoff is cancelled too");

    // A system notice created while deactivated is recorded, but cancelled on insert.
    const notice = await appendThreadMessage({
        companyId, threadId: thread.id, senderType: "system", targetAgentId: agent.id,
        text: "Approval granted.", deliveryState: "queued", metadataJson: { approvalDecision: "approved" },
    });
    assert.equal(notice.deliveryState, "cancelled", "recorded but never delivered later");

    // The kill queued by deactivation is cancelled if the runtime never acknowledged it.
    await reactivate(companyId, agent.id, userId);
    const kill = (await db.select().from(schema.threadMessages).where(and(
        eq(schema.threadMessages.targetAgentId, agent.id),
        eq(schema.threadMessages.senderType, "system"),
    ))).find((message) => (message.metadataJson as { runtimeControl?: { action?: string } } | null)?.runtimeControl?.action === "kill");
    assert.ok(kill, "deactivation queued a kill");
    assert.equal(kill.deliveryState, "cancelled", "reactivation cancels an unacknowledged kill");
});

maybe("a deactivated agent's in_progress task does not count against the project's max_active_agents", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const dead = await seedAgent(companyId, { name: "Gone" });
    const live = await seedAgent(companyId, { name: "Fresh" });
    await deactivate(companyId, dead.id, userId);
    const [project] = await db.insert(schema.projects).values({ companyId, goal: "Capped", status: "active", maxActiveAgents: 1 }).returning();
    await db.insert(schema.tasks).values({ companyId, projectId: project.id, taskType: "work", state: "in_progress", assignedAgentId: dead.id, inputJson: { title: "Old" } });
    await db.insert(schema.tasks).values({ companyId, projectId: project.id, taskType: "work", state: "inbox", inputJson: { title: "New" } });

    const { claimNextTaskForAgent } = await import("@/lib/openclaw/tasks");
    const claimed = await claimNextTaskForAgent({ companyId, agentId: live.id });
    assert.ok(claimed.task, "the deactivated agent's task does not fill the project slot");
    assert.equal((claimed.task as { state: string }).state, "in_progress");
    const [old] = await db.select().from(schema.tasks).where(eq(schema.tasks.assignedAgentId, dead.id));
    assert.equal(old.assignedAgentId, dead.id, "the assignee is left in place");
});

maybe("a send to a deactivated agent's direct thread without targetAgentId is refused", async () => {
    await resetDb();
    const { companyId, userId, rawToken } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Direct Deactivated", provider: "hermes" });
    const sender = await seedAgent(companyId, { name: "Other Sender", provider: "hermes" });
    await deactivate(companyId, agent.id, userId);
    const { ensureDirectThread } = await import("@/lib/control-plane");
    const thread = await ensureDirectThread(companyId, agent.id);
    const messagesRoute = await import("@/app/api/mcp/threads/[id]/messages/route");
    const res = await call(messagesRoute.POST as never, `/api/mcp/threads/${thread.id}/messages`, {
        method: "POST", headers: bearer(rawToken),
        body: { senderType: "agent", senderId: sender.id, text: "hello" },
        params: { id: thread.id },
    });
    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.code, "agent_deactivated");
});
