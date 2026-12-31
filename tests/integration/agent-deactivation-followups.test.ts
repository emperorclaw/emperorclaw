import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dbAvailable, getDb, getSchema, resetDb, seedAgent, seedCompanyWithToken, makeRequest } from "./_helper";
import { bearer, call, mcpClientFor, seedMcpToken } from "./_access-helper";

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

maybe("Stop and Replace keep system notices and handoffs; deactivation cancels every open message", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Target", provider: "hermes" });
    const other = await seedAgent(companyId, { name: "Other", provider: "hermes" });
    const { ensureDirectThread } = await import("@/lib/control-plane");
    const { requestAgentControl } = await import("@/lib/agent-control");
    const thread = await ensureDirectThread(companyId, agent.id);
    const [nudge, handoff, human] = await db.insert(schema.threadMessages).values([
        { companyId, threadId: thread.id, targetAgentId: agent.id, senderType: "system", text: "Nudge", deliveryState: "queued", metadataJson: { review: true } },
        { companyId, threadId: thread.id, targetAgentId: agent.id, senderType: "agent", senderId: other.id, text: "Handoff", deliveryState: "queued", metadataJson: { handoff: true } },
        { companyId, threadId: thread.id, targetAgentId: agent.id, senderType: "human", senderId: userId, text: "Prompt", deliveryState: "queued" },
    ]).returning();
    const state = async (id: string) => (await db.select({ state: schema.threadMessages.deliveryState }).from(schema.threadMessages).where(eq(schema.threadMessages.id, id)).limit(1))[0]?.state;

    await requestAgentControl(companyId, userId, agent.id, "kill", "");
    assert.equal(await state(human.id), "cancelled", "Stop cancels a human prompt");
    assert.equal(await state(nudge.id), "queued", "Stop leaves a queued system nudge alone");
    assert.equal(await state(handoff.id), "queued", "Stop leaves a queued handoff alone");

    const [human2] = await db.insert(schema.threadMessages).values({
        companyId, threadId: thread.id, targetAgentId: agent.id, senderType: "human", senderId: userId, text: "Prompt 2", deliveryState: "queued",
    }).returning();
    await requestAgentControl(companyId, userId, agent.id, "replace", "next direction");
    assert.equal(await state(human2.id), "cancelled", "Replace cancels a human prompt");
    assert.equal(await state(nudge.id), "queued", "Replace leaves a queued system nudge alone");
    assert.equal(await state(handoff.id), "queued", "Replace leaves a queued handoff alone");

    await deactivate(companyId, agent.id, userId);
    assert.equal(await state(nudge.id), "cancelled", "deactivation cancels system notices");
    assert.equal(await state(handoff.id), "cancelled", "deactivation cancels handoffs");
});

maybe("a threadId-only send to a deactivated agent's direct thread is refused by REST and MCP", async () => {
    await resetDb();
    const { companyId, userId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Direct Off", provider: "hermes" });
    const sender = await seedAgent(companyId, { name: "Direct Sender", provider: "hermes" });
    const senderToken = await seedMcpToken(companyId, sender.id);
    await deactivate(companyId, agent.id, userId);
    const { ensureDirectThread } = await import("@/lib/control-plane");
    const thread = await ensureDirectThread(companyId, agent.id);

    const send = await import("@/app/api/mcp/messages/send/route");
    const res = await call(send.POST as never, "/api/mcp/messages/send", {
        method: "POST", headers: { ...bearer(senderToken), "idempotency-key": randomUUID() },
        body: { thread_id: thread.id, text: "hello" },
    });
    assert.equal(res.status, 409, res.text);
    assert.equal(res.json.code, "agent_deactivated", res.text);

    const senderClient = await mcpClientFor(companyId, sender.id);
    const tool = await senderClient.tool("send_message", { threadId: thread.id, text: "hello" });
    assert.equal(tool.isError, true, tool.text);
    assert.match(tool.text, /deactivated/i, tool.text);
});

maybe("provisioning stores containerId before a post-start failure so the reconciler can find it", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Prov", provider: "hermes", deploymentMode: "local", status: "offline" });
    const { provisionHermesContainer } = await import("@/lib/hermes-provisioning");
    const fakeId = `container-${randomUUID().slice(0, 12)}`;
    const result = await provisionHermesContainer({
        agent, apiToken: "tok", safeName: "prov", role: "operator", image: "test/image:latest", imageReady: true,
        deps: {
            getOwnNetworkAndAppHostname: async () => ({ networkMode: "bridge", appHostname: "127.0.0.1", appPort: 1 }),
            fetch: (async () => ({ ok: true, status: 200 })) as unknown as typeof fetch,
            dockerVolumeCreate: async () => undefined,
            createHermesContainer: async () => fakeId,
            startContainer: async () => {
                await db.update(schema.agents).set({ operatingState: "deactivated" }).where(eq(schema.agents.id, agent.id));
            },
            stopContainer: async () => { throw new Error("docker stop failed"); },
            removeContainer: async () => { throw new Error("remove must not run after start"); },
        },
    });
    assert.equal(result.success, false, result.message);
    assert.match(result.message, /could not be stopped/);
    const [row] = await db.select().from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal(row.containerId, fakeId, "the container is stored before the start/stop can fail");
    assert.ok(row.containerName, "containerName is stored too");
    assert.equal((row.metadataJson as { runtimeRecreate?: unknown } | null)?.runtimeRecreate, true,
        "a deactivation during start leaves a recreate marker for the next reactivation");
});

maybe("the lifecycle stop retry stops running deactivated containers, is bounded and never overlaps", async () => {
    await resetDb();
    const { companyId } = await seedCompanyWithToken();
    const { stopDeactivatedManagedContainers } = await import("@/lib/hermes-provisioning");

    let inspectCalls = 0;
    const none = await stopDeactivatedManagedContainers({
        inspect: async () => { inspectCalls += 1; return { code: 200, data: { State: { Running: true } } }; },
        stop: async () => undefined,
    });
    assert.equal(none.checked, 0);
    assert.equal(inspectCalls, 0, "no Docker call when there is nothing to retry");

    for (let i = 0; i < 12; i += 1) {
        // Deterministic ids: the first batch of ten always includes cid-0 (the stopped one).
        await seedAgent(companyId, {
            id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
            name: `Retry ${i}`, provider: "hermes", deploymentMode: "local", operatingState: "deactivated",
            containerId: `cid-${i}`,
        });
    }
    // Not candidates: active local, deactivated remote, deactivated without container.
    await seedAgent(companyId, { name: "Active", provider: "hermes", deploymentMode: "local", containerId: "cid-active" });
    await seedAgent(companyId, { name: "Remote", provider: "hermes", deploymentMode: "remote", operatingState: "deactivated", containerId: "cid-remote" });
    await seedAgent(companyId, { name: "No container", provider: "hermes", deploymentMode: "local", operatingState: "deactivated" });

    const inspected: string[] = [];
    const stopped: string[] = [];
    const bounded = await stopDeactivatedManagedContainers({
        inspect: async (id) => {
            inspected.push(id);
            return { code: 200, data: { State: { Running: id !== "cid-0" } } };
        },
        stop: async (id) => { stopped.push(id); },
    });
    assert.equal(bounded.checked, 10, "one tick inspects at most the batch limit");
    assert.equal(inspected.length, 10);
    assert.ok(inspected.every((id) => id.startsWith("cid-") && id !== "cid-active" && id !== "cid-remote"));
    assert.equal(stopped.length, 9, "a container that is not running is not stopped");
    assert.ok(!stopped.includes("cid-0"));

    // Overlap: a second call while one is inspecting returns at once.
    await resetDb();
    const { companyId: companyId2 } = await seedCompanyWithToken();
    await seedAgent(companyId2, { name: "One", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-one" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    const first = stopDeactivatedManagedContainers({
        inspect: async () => { entered(); await gate; return { code: 200, data: { State: { Running: false } } }; },
        stop: async () => undefined,
    });
    await enteredP;
    const second = await stopDeactivatedManagedContainers({
        inspect: async () => { throw new Error("no overlap allowed"); },
        stop: async () => undefined,
    });
    assert.equal(second.skipped, "in_progress");
    release();
    await first;
});

maybe("the lifecycle stop retry rotates through every candidate and clears runtimeStop once stopped or found stopped", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const { stopDeactivatedManagedContainers } = await import("@/lib/hermes-provisioning");

    const seeded: string[] = [];
    for (let i = 0; i < 12; i += 1) {
        const agent = await seedAgent(companyId, {
            name: `Rotate ${i}`, provider: "hermes", deploymentMode: "local", operatingState: "deactivated",
            containerId: `cid-rotate-${i}`,
            metadataJson: { runtimeStop: { failed: true, message: "stop failed", at: "2026-01-01T00:00:00.000Z" } },
        });
        seeded.push(agent.id);
    }
    const stoppedAgent = await seedAgent(companyId, {
        name: "Already stopped", provider: "hermes", deploymentMode: "local", operatingState: "deactivated",
        containerId: "cid-already-stopped",
        metadataJson: { runtimeStop: { failed: true, message: "old failure", at: "2026-01-01T00:00:00.000Z" } },
    });
    const containerAgent = new Map(seeded.map((id, i) => [`cid-rotate-${i}`, id]));
    const inspected = new Set<string>();
    const stopped = new Set<string>();
    for (let tick = 0; tick < 5 && inspected.size < 13; tick += 1) {
        const result = await stopDeactivatedManagedContainers({
            inspect: async (id) => {
                inspected.add(id);
                return { code: 200, data: { State: { Running: id !== "cid-already-stopped" } } };
            },
            stop: async (id) => { stopped.add(id); },
        });
        assert.ok(result.checked <= 10, "one tick stays bounded");
    }
    assert.equal(inspected.size, 13, "successive ticks rotate through every candidate, not just the first batch");
    assert.equal(stopped.size, 12, "every running deactivated container is stopped eventually");
    assert.ok(!stopped.has("cid-already-stopped"));
    const rows = new Map((await db.select({ id: schema.agents.id, containerId: schema.agents.containerId, metadataJson: schema.agents.metadataJson })
        .from(schema.agents).where(eq(schema.agents.companyId, companyId))).map((row) => [row.containerId, row]));
    for (const containerId of [...containerAgent.keys(), "cid-already-stopped"]) {
        const row = rows.get(containerId);
        assert.ok(row, containerId);
        assert.equal((row.metadataJson as { runtimeStop?: unknown } | null)?.runtimeStop ?? null, null,
            `${containerId}: runtimeStop cleared after stop or found stopped`);
    }
    void stoppedAgent; void schema.agents.id;
});

maybe("the stop sweep re-reads operatingState right before each stop and skips a reactivated agent", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const { stopDeactivatedManagedContainers } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, {
        name: "Racy", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-racy",
    });
    let stopCalls = 0;
    const result = await stopDeactivatedManagedContainers({
        inspect: async () => {
            // Reactivated after the tick selected it, while the container was being inspected.
            await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, agent.id));
            return { code: 200, data: { State: { Running: true } } };
        },
        stop: async () => { stopCalls += 1; },
    });
    assert.equal(stopCalls, 0, "a container whose agent is no longer deactivated is not stopped");
    assert.equal(result.stopped, 0);
    const [row] = await db.select({ operatingState: schema.agents.operatingState }).from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal(row?.operatingState, "active");
});

maybe("a reactivation during the stop restarts the runtime again or leaves a clear retryable failure", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const { stopDeactivatedManagedContainers } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, {
        name: "Reactivated mid-stop", provider: "hermes", deploymentMode: "local",
        operatingState: "deactivated", containerId: "cid-mid-stop",
    });
    const restarted: string[] = [];
    const ok = await stopDeactivatedManagedContainers({
        inspect: async () => ({ code: 200, data: { State: { Running: true } } }),
        stop: async () => {
            await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, agent.id));
        },
        restartRuntime: async (agentId) => {
            restarted.push(agentId);
            return { action: "started" };
        },
    });
    assert.equal(ok.stopped, 1);
    assert.equal(ok.restarted, 1, "the runtime is started again after the race");
    assert.deepEqual(restarted, [agent.id], "through the reactivation start path");

    await resetDb();
    const { companyId: companyId2 } = await seedCompanyWithToken();
    const failedAgent = await seedAgent(companyId2, {
        name: "Reactivated mid-stop fail", provider: "hermes", deploymentMode: "local",
        operatingState: "deactivated", containerId: "cid-mid-stop-fail",
    });
    const failed = await stopDeactivatedManagedContainers({
        inspect: async () => ({ code: 200, data: { State: { Running: true } } }),
        stop: async () => {
            await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, failedAgent.id));
        },
        restartRuntime: async () => ({ action: "failed", message: "docker start boom" }),
    });
    assert.equal(failed.restartFailed, 1);
    const [row] = await db.select({ metadataJson: schema.agents.metadataJson }).from(schema.agents).where(eq(schema.agents.id, failedAgent.id));
    const runtimeStart = (row?.metadataJson as { runtimeStart?: { failed?: boolean; message?: string } } | null)?.runtimeStart;
    assert.equal(runtimeStart?.failed, true, "a failed restart leaves a clear retryable record");
    assert.match(runtimeStart?.message ?? "", /docker start boom/);
});

maybe("system notices recorded while deactivated stay cancelled and never reach sync after reactivation", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId, rawToken } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Notice", provider: "hermes" });
    const { ensureDirectThread, appendThreadMessage } = await import("@/lib/control-plane");
    const thread = await ensureDirectThread(companyId, agent.id);
    await deactivate(companyId, agent.id, userId);

    const notices = [];
    for (const deliveryState of ["resolved", "queued", "seen", "acting"] as const) {
        const notice = await appendThreadMessage({
            companyId, threadId: thread.id, senderType: "system", targetAgentId: agent.id,
            text: `Notice ${deliveryState}`, deliveryState, metadataJson: { approvalDecision: "approved" },
        });
        notices.push(notice);
        assert.equal(notice.deliveryState, "cancelled", `${deliveryState} notice is recorded but cancelled`);
    }

    const since = new Date(Date.now() - 60_000).toISOString();
    await reactivate(companyId, agent.id, userId);
    const sentinel = await appendThreadMessage({
        companyId, threadId: thread.id, senderType: "human", senderId: userId, text: "After reactivation", deliveryState: "queued",
    });
    const sync = await import("@/app/api/mcp/messages/sync/route");
    const res = await call(sync.GET as never, `/api/mcp/messages/sync?agentId=${agent.id}&mode=all&since=${encodeURIComponent(since)}`, { headers: bearer(rawToken) });
    assert.equal(res.status, 200, res.text);
    const ids = (res.json.messages as { id: string }[]).map((m) => m.id);
    assert.ok(ids.includes(sentinel.id), "sync still delivers new work");
    for (const notice of notices) assert.ok(!ids.includes(notice.id), `a ${notice.deliveryState} notice never reaches sync`);
    const [row] = await db.select().from(schema.threadMessages).where(eq(schema.threadMessages.id, notices[0].id));
    assert.equal(row.deliveryState, "cancelled");
});

maybe("the shared deactivated stop helper never stops a container whose agent was reactivated first", async () => {
    await resetDb();
    const { companyId } = await seedCompanyWithToken();
    const { stopDeactivatedContainer } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, {
        name: "Skip Stop", provider: "hermes", deploymentMode: "local", operatingState: "active", containerId: "cid-skip-stop",
    });
    let stops = 0;
    const outcome = await stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: "cid-skip-stop" }, {
        stop: async () => { stops += 1; },
    });
    assert.equal(outcome.action, "skipped");
    assert.equal(stops, 0, "a reactivation before the stop wins");
});

maybe("the shared deactivated stop helper restarts a container reactivated during the stop", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const { stopDeactivatedContainer } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, {
        name: "Mid Stop", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-mid-stop",
        metadataJson: { runtimeStop: { failed: true, message: "old failure", at: "2026-01-01T00:00:00.000Z" } },
    });
    let stops = 0;
    const restarted: string[] = [];
    const outcome = await stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: "cid-mid-stop" }, {
        stop: async () => {
            stops += 1;
            await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, agent.id));
        },
        restartRuntime: async (agentId) => {
            restarted.push(agentId);
            return { action: "started" };
        },
    });
    assert.equal(stops, 1);
    assert.equal(outcome.action, "stopped");
    assert.equal(outcome.action === "stopped" ? outcome.restart.action : null, "started");
    assert.deepEqual(restarted, [agent.id], "the runtime is started again after the race");
    const [row] = await db.select({ metadataJson: schema.agents.metadataJson }).from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal((row?.metadataJson as { runtimeStop?: unknown } | null)?.runtimeStop ?? null, null, "the stop failure is cleared");
});

maybe("reactivation recreates a local Hermes container lost to a deactivation race, and leaves hand-made agents alone", async () => {
    await resetDb();
    const { companyId, userId } = await seedCompanyWithToken();
    const { startAgentRuntime } = await import("@/lib/agent-lifecycle");
    const { humanActor } = await import("@/lib/audit");
    const actor = humanActor(userId);
    const okRecreate = async () => ({ success: true, message: "ok", outputs: [] });

    const marked = await seedAgent(companyId, {
        name: "Marked", provider: "hermes", deploymentMode: "local", operatingState: "deactivated",
        metadataJson: { runtimeRecreate: true },
    });
    const recreated: string[] = [];
    const started = await startAgentRuntime({ companyId, actor, agent: marked }, {
        recreate: async (id) => { recreated.push(id); return okRecreate(); },
    });
    assert.equal(started.action, "started");
    assert.deepEqual(recreated, [marked.id], "a marker with no container recreates it");

    const lost = await seedAgent(companyId, {
        name: "Lost", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-404",
    });
    const recreatedLost: string[] = [];
    const from404 = await startAgentRuntime({ companyId, actor, agent: lost }, {
        docker: async () => ({ code: 404, data: {} }),
        recreate: async (id) => { recreatedLost.push(id); return okRecreate(); },
    });
    assert.equal(from404.action, "started");
    assert.deepEqual(recreatedLost, [lost.id], "a container Docker answers 404 for is recreated");

    const handMade = await seedAgent(companyId, {
        name: "Hand", provider: "hermes", deploymentMode: "local", operatingState: "deactivated",
    });
    let handRecreated = 0;
    const none = await startAgentRuntime({ companyId, actor, agent: handMade }, {
        recreate: async () => { handRecreated += 1; return okRecreate(); },
    });
    assert.equal(none.action, "none");
    assert.equal(handRecreated, 0, "no container and no marker: set up by hand, nothing to start");
});

maybe("provisioning success clears the runtimeRecreate marker", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const { provisionHermesContainer } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, {
        name: "Clear Marker", provider: "hermes", deploymentMode: "local", operatingState: "active",
        metadataJson: { runtimeRecreate: true },
    });
    const result = await provisionHermesContainer({
        agent, apiToken: "tok", safeName: "clear-marker", role: "operator", image: "test/image:latest", imageReady: true,
        deps: {
            getOwnNetworkAndAppHostname: async () => ({ networkMode: "bridge", appHostname: "127.0.0.1", appPort: 1 }),
            fetch: (async () => ({ ok: true, status: 200 })) as unknown as typeof fetch,
            dockerVolumeCreate: async () => undefined,
            createHermesContainer: async () => "cid-clear-marker",
            startContainer: async () => undefined,
        },
    });
    assert.equal(result.success, true, result.message);
    const [row] = await db.select({ metadataJson: schema.agents.metadataJson }).from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal((row?.metadataJson as { runtimeRecreate?: unknown } | null)?.runtimeRecreate ?? null, null, "the marker is cleared");
});

maybe("reactivation records a failed start; retrying from active clears it; deactivation clears it", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const { deactivateAgent, reactivateAgent } = await import("@/lib/agent-lifecycle");
    const { humanActor } = await import("@/lib/audit");
    const actor = humanActor(userId);
    const agent = await seedAgent(companyId, {
        name: "Start Fail", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-start-fail",
    });
    const failed = await reactivateAgent({ companyId, agentId: agent.id, actor }, {
        docker: async () => { throw new Error("docker down"); },
    });
    assert.equal(failed.changed, true);
    assert.equal(failed.runtime.action, "failed");
    let [row] = await db.select({ operatingState: schema.agents.operatingState, metadataJson: schema.agents.metadataJson })
        .from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal(row.operatingState, "active");
    const runtimeStart = (row.metadataJson as { runtimeStart?: { failed?: boolean; message?: string } } | null)?.runtimeStart;
    assert.equal(runtimeStart?.failed, true, "reactivation keeps the failed start");
    assert.match(runtimeStart?.message ?? "", /docker down/);

    let starts = 0;
    const retried = await reactivateAgent({ companyId, agentId: agent.id, actor }, {
        docker: async () => ({ code: 200, data: {} }),
        start: async () => { starts += 1; },
    });
    assert.equal(retried.changed, false, "an active agent is not written again");
    assert.equal(retried.runtime.action, "started");
    assert.equal(starts, 1, "the failure is retried through the start path");
    [row] = await db.select({ metadataJson: schema.agents.metadataJson }).from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal((row.metadataJson as { runtimeStart?: unknown } | null)?.runtimeStart ?? null, null, "the failure is cleared on success");

    const noop = await reactivateAgent({ companyId, agentId: agent.id, actor }, { start: async () => { starts += 1; } });
    assert.equal(noop.runtime.action, "none");
    assert.equal(starts, 1, "without a failed start it stays a no-op");

    await db.update(schema.agents).set({
        metadataJson: { runtimeStart: { failed: true, message: "old", at: "2026-01-01T00:00:00.000Z" } },
    }).where(eq(schema.agents.id, agent.id));
    const off = await deactivateAgent({ companyId, agentId: agent.id, actor }, { stop: async () => undefined });
    assert.equal(off.changed, true);
    [row] = await db.select({ metadataJson: schema.agents.metadataJson }).from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal((row.metadataJson as { runtimeStart?: unknown } | null)?.runtimeStart ?? null, null, "deactivation clears the failed start");
});

maybe("goals auth errors use mcpAuthErrorResponse and GET /objectives?agentId= reads a deactivated subject", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { companyId, userId, rawToken } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, { name: "Objectives", provider: "hermes" });
    await db.insert(schema.agentObjectives).values({ companyId, agentId: agent.id, objective: "Keep shipping", status: "active" });
    await deactivate(companyId, agent.id, userId);

    const goals = await import("@/app/api/mcp/agents/goals/route");
    const denied = await goals.GET(makeRequest("http://localhost/api/mcp/agents/goals", { headers: { authorization: "Bearer not-a-token" } }));
    assert.equal(denied.status, 401, await denied.clone().text());
    const deniedJson = await denied.json() as { error?: string };
    assert.match(deniedJson.error ?? "", /Invalid or revoked token/);

    const objectives = await import("@/app/api/mcp/objectives/route");
    const list = await call(objectives.GET as never, `/api/mcp/objectives?agentId=${agent.id}`, { headers: bearer(rawToken) });
    assert.equal(list.status, 200, list.text);
    const rows = list.json.objectives as { objective: string }[];
    assert.deepEqual(rows.map((o) => o.objective), ["Keep shipping"]);
});
