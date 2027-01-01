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
        name: "Marked", provider: "hermes", deploymentMode: "local", operatingState: "active",
        metadataJson: { runtimeRecreate: true },
    });
    const recreated: string[] = [];
    const started = await startAgentRuntime({ companyId, actor, agent: marked }, {
        recreate: async (id) => { recreated.push(id); return okRecreate(); },
    });
    assert.equal(started.action, "started");
    assert.deepEqual(recreated, [marked.id], "a marker with no container recreates it");

    const lost = await seedAgent(companyId, {
        name: "Lost", provider: "hermes", deploymentMode: "local", operatingState: "active", containerId: "cid-404",
    });
    const recreatedLost: string[] = [];
    const from404 = await startAgentRuntime({ companyId, actor, agent: lost }, {
        docker: async () => ({ code: 404, data: {} }),
        recreate: async (id) => { recreatedLost.push(id); return okRecreate(); },
    });
    assert.equal(from404.action, "started");
    assert.deepEqual(recreatedLost, [lost.id], "a container Docker answers 404 for is recreated");

    const handMade = await seedAgent(companyId, {
        name: "Hand", provider: "hermes", deploymentMode: "local", operatingState: "active",
    });
    let handRecreated = 0;
    const none = await startAgentRuntime({ companyId, actor, agent: handMade }, {
        recreate: async () => { handRecreated += 1; return okRecreate(); },
    });
    assert.equal(none.action, "none");
    assert.equal(handRecreated, 0, "no container and no marker: set up by hand, nothing to start");

    // Re-read when its turn comes: a row deactivated meanwhile is left alone.
    const gone = await seedAgent(companyId, {
        name: "Gone", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-gone",
    });
    let goneStarts = 0;
    const skipped = await startAgentRuntime({ companyId, actor, agent: { ...gone, operatingState: "active" } }, {
        docker: async () => ({ code: 200, data: {} }),
        start: async () => { goneStarts += 1; },
    });
    assert.equal(skipped.action, "none", "a deactivated agent is not started");
    assert.equal(goneStarts, 0);
});

maybe("provisioning success clears the runtimeRecreate marker and an old start failure", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const { provisionHermesContainer } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, {
        name: "Clear Marker", provider: "hermes", deploymentMode: "local", operatingState: "active",
        metadataJson: {
            runtimeRecreate: true,
            runtimeStart: { failed: true, message: "old start failure", at: "2026-01-01T00:00:00.000Z" },
        },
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
    const meta = row?.metadataJson as { runtimeRecreate?: unknown; runtimeStart?: unknown } | null;
    assert.equal(meta?.runtimeRecreate ?? null, null, "the marker is cleared");
    assert.equal(meta?.runtimeStart ?? null, null, "an old start failure is cleared");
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

maybe("a stop that throws after a reactivation waits for the container to stop and starts it again", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const { stopDeactivatedContainer } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, {
        name: "Stop Throws Active", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-throw",
        metadataJson: { runtimeStop: { failed: true, message: "old stop failure", at: "2026-01-01T00:00:00.000Z" } },
    });
    let polls = 0;
    const restarted: string[] = [];
    const outcome = await stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: "cid-throw" }, {
        stop: async () => {
            await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, agent.id));
            throw new Error("stop timed out");
        },
        inspect: async () => {
            polls += 1;
            return { code: 200, data: { State: { Running: polls < 2 } } };
        },
        sleep: async () => undefined,
        restartRuntime: async (agentId) => { restarted.push(agentId); return { action: "started" }; },
    });
    assert.equal(outcome.action, "stopped");
    assert.equal(outcome.action === "stopped" ? outcome.restart.action : null, "started");
    assert.deepEqual(restarted, [agent.id], "the container is started again once it stopped");
    assert.equal(polls, 2, "inspect is polled until the container is not running");
    const [row] = await db.select({ metadataJson: schema.agents.metadataJson }).from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal((row?.metadataJson as { runtimeStop?: unknown } | null)?.runtimeStop ?? null, null, "the old stop failure is cleared");
});

maybe("a stop that throws after a reactivation leaves a still-running container alone", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const { stopDeactivatedContainer } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, {
        name: "Stop Throws Running", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-running",
    });
    let sleeps = 0;
    let restarts = 0;
    const outcome = await stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: "cid-running" }, {
        stop: async () => {
            await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, agent.id));
            throw new Error("stop timed out");
        },
        inspect: async () => ({ code: 200, data: { State: { Running: true } } }),
        sleep: async () => { sleeps += 1; },
        restartRuntime: async () => { restarts += 1; return { action: "started" }; },
    });
    assert.equal(outcome.action, "stopped");
    assert.equal(outcome.action === "stopped" ? outcome.restart.action : null, "none");
    assert.equal(restarts, 0, "a still-running container is not started again");
    assert.ok(sleeps > 0, "inspect is polled with a wait between calls");
    const [row] = await db.select({ metadataJson: schema.agents.metadataJson }).from(schema.agents).where(eq(schema.agents.id, agent.id));
    const meta = row?.metadataJson as { runtimeStop?: unknown; runtimeStart?: unknown } | null;
    assert.equal(meta?.runtimeStop ?? null, null, "no runtimeStop failure is recorded");
    assert.equal(meta?.runtimeStart ?? null, null, "no runtimeStart failure is recorded");
});

maybe("a stop that throws while the agent is still deactivated fails", async () => {
    await resetDb();
    const { companyId } = await seedCompanyWithToken();
    const { stopDeactivatedContainer } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, {
        name: "Stop Throws Off", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-off",
    });
    let inspections = 0;
    let restarts = 0;
    const outcome = await stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: "cid-off" }, {
        stop: async () => { throw new Error("daemon refused"); },
        inspect: async () => { inspections += 1; return { code: 200, data: { State: { Running: true } } }; },
        sleep: async () => undefined,
        restartRuntime: async () => { restarts += 1; return { action: "started" }; },
    });
    assert.equal(outcome.action, "failed");
    assert.match(outcome.action === "failed" ? outcome.message : "", /daemon refused/);
    assert.equal(inspections, 0, "no polling while the agent must stay stopped");
    assert.equal(restarts, 0);
});

maybe("a reactivation after a failed stop keeps no runtimeStop failure on the agent", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const { deactivateAgent } = await import("@/lib/agent-lifecycle");
    const { humanActor } = await import("@/lib/audit");
    const agent = await seedAgent(companyId, {
        name: "Stop Fail Reactivated", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-fail-back",
    });
    const result = await deactivateAgent({ companyId, agentId: agent.id, actor: humanActor(userId) }, {
        stop: async () => {
            await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, agent.id));
            throw new Error("stop refused");
        },
        inspect: async () => ({ code: 200, data: { State: { Running: false } } }),
        sleep: async () => undefined,
        restartRuntime: async () => ({ action: "failed", message: "start refused" }),
    });
    assert.equal(result.runtime.action, "failed");
    const [row] = await db.select({ metadataJson: schema.agents.metadataJson }).from(schema.agents).where(eq(schema.agents.id, agent.id));
    const meta = row?.metadataJson as { runtimeStop?: unknown; runtimeStart?: { failed?: boolean } } | null;
    assert.equal(meta?.runtimeStop ?? null, null, "no runtimeStop failure on a reactivated agent");
    assert.equal(meta?.runtimeStart?.failed, true, "the failed restart is kept as a start failure");
});

maybe("two concurrent recreates of one agent provision once and both report success", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const { recreateHermesContainer, inFlightRuntimeWork } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, { name: "Concurrent Recreate", provider: "hermes", deploymentMode: "local", operatingState: "active" });
    let provisions = 0;
    let entered!: () => void;
    const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const deps = {
        ensureImage: async () => ({ ok: true as const }),
        stop: async () => undefined,
        remove: async () => undefined,
        provision: async () => {
            provisions += 1;
            entered();
            await gate;
            return { success: true, message: "started", outputs: [], containerId: "cid-new", containerName: "name-new" };
        },
    };
    const first = recreateHermesContainer(agent.id, { image: "test/image:latest", deps });
    await enteredP;
    const second = recreateHermesContainer(agent.id, { image: "test/image:latest", deps });
    assert.equal(inFlightRuntimeWork().recreates, 1);
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(provisions, 1, "the second recreate joins the first");
    assert.equal(a.success, true, a.message);
    assert.equal(b.success, true, b.message);
    const [row] = await db.select({ metadataJson: schema.agents.metadataJson }).from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal((row?.metadataJson as { runtimeSetup?: { status?: string } } | null)?.runtimeSetup?.status, "started", "no failure is recorded");
    assert.equal(inFlightRuntimeWork().recreates, 0, "the recreate map is empty afterwards");
});

maybe("a recreate for another image waits for the first to settle", async () => {
    await resetDb();
    const { companyId } = await seedCompanyWithToken();
    const { recreateHermesContainer, inFlightRuntimeWork } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, { name: "Other Image", provider: "hermes", deploymentMode: "local", operatingState: "active" });
    const images: string[] = [];
    let entered!: () => void;
    const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const deps = {
        ensureImage: async () => ({ ok: true as const }),
        stop: async () => undefined,
        remove: async () => undefined,
        provision: async (input: { image?: string }) => {
            images.push(input.image ?? "");
            if (images.length === 1) {
                entered();
                await gate;
            }
            return { success: true, message: "started", outputs: [], containerId: "cid-new", containerName: "name-new" };
        },
    };
    const first = recreateHermesContainer(agent.id, { image: "image:a", deps });
    await enteredP;
    const second = recreateHermesContainer(agent.id, { image: "image:b", deps });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(images, ["image:a"], "the different-image recreate waits for the first");
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.success, true);
    assert.equal(b.success, true);
    assert.deepEqual(images, ["image:a", "image:b"]);
    assert.equal(inFlightRuntimeWork().recreates, 0);
});

maybe("a stop that finishes after a shared start starts the container again", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const { stopDeactivatedContainer, inFlightRuntimeWork } = await import("@/lib/hermes-provisioning");
    const { startAgentRuntime } = await import("@/lib/agent-lifecycle");
    const { humanActor } = await import("@/lib/audit");
    const actor = humanActor(userId);
    const agent = await seedAgent(companyId, {
        name: "Shared Start", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-shared",
    });
    const starts: string[] = [];
    let releaseSharedStart!: () => void;
    const sharedStartGate = new Promise<void>((resolve) => { releaseSharedStart = resolve; });
    const startDeps = {
        docker: async () => ({ code: 200, data: {} }),
        start: async (containerId: string) => {
            starts.push(containerId);
            if (starts.length === 1) await sharedStartGate;
        },
    };
    let stopEntered!: () => void;
    const stopEnteredP = new Promise<void>((resolve) => { stopEntered = resolve; });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
    const stopping = stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: "cid-shared" }, {
        stop: async () => {
            await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, agent.id));
            stopEntered();
            await stopGate;
        },
        startDeps,
    });
    await stopEnteredP;
    const [fresh] = await db.select().from(schema.agents).where(eq(schema.agents.id, agent.id));
    const shared = startAgentRuntime({ companyId, actor, agent: fresh }, startDeps);
    for (let i = 0; i < 100 && starts.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(starts.length, 1, "the shared start is running");
    releaseStop();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(starts.length, 1, "the stop helper waits for the shared start");
    releaseSharedStart();
    const outcome = await stopping;
    await shared;
    assert.equal(outcome.action, "stopped");
    assert.equal(outcome.action === "stopped" ? outcome.restart.action : null, "started");
    assert.equal(starts.length, 2, "the container is started again after the stop finished");
    assert.deepEqual(starts, ["cid-shared", "cid-shared"]);
    assert.equal(inFlightRuntimeWork().starts, 0, "the start map is empty afterwards");
});

maybe("the in-flight runtime maps are emptied after an error", async () => {
    await resetDb();
    const { companyId, userId } = await seedCompanyWithToken();
    const { recreateHermesContainer, inFlightRuntimeWork } = await import("@/lib/hermes-provisioning");
    const { startAgentRuntime } = await import("@/lib/agent-lifecycle");
    const { humanActor } = await import("@/lib/audit");
    const agent = await seedAgent(companyId, {
        name: "Flight Error", provider: "hermes", deploymentMode: "local", operatingState: "active", containerId: "cid-err",
    });
    await assert.rejects(
        () => recreateHermesContainer(agent.id, { image: "test/image:latest", deps: { ensureImage: async () => { throw new Error("pull boom"); } } }),
        /pull boom/,
    );
    assert.equal(inFlightRuntimeWork().recreates, 0, "the recreate flight is removed after an error");
    const failed = await startAgentRuntime({ companyId, actor: humanActor(userId), agent }, {
        docker: async () => { throw new Error("docker down"); },
    });
    assert.equal(failed.action, "failed");
    assert.equal(inFlightRuntimeWork().starts, 0, "the start flight is removed after an error");
});

maybe("recreateHermesContainer marks runtimeRecreate when provisioning fails after removal and the agent is deactivated", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const { recreateHermesContainer } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, {
        name: "Recreate Marker", provider: "hermes", deploymentMode: "local", operatingState: "active", containerId: "cid-old",
    });
    const result = await recreateHermesContainer(agent.id, {
        image: "test/image:latest",
        deps: {
            ensureImage: async () => ({ ok: true }),
            stop: async () => undefined,
            remove: async () => undefined,
            provision: async () => {
                await db.update(schema.agents).set({ operatingState: "deactivated" }).where(eq(schema.agents.id, agent.id));
                return { success: false, message: "provision failed", outputs: [] };
            },
        },
    });
    assert.equal(result.success, false);
    const [row] = await db.select({ metadataJson: schema.agents.metadataJson }).from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal((row?.metadataJson as { runtimeRecreate?: unknown } | null)?.runtimeRecreate, true, "the marker tells the next reactivation to recreate");
});

maybe("stopAgentRuntime and the boot reconciler skip the stop for an agent reactivated in between", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const { stopAgentRuntime } = await import("@/lib/agent-lifecycle");
    const { reconcileManagedHermesRuntimes } = await import("@/lib/hermes-provisioning");
    const { humanActor } = await import("@/lib/audit");

    const stopped = await seedAgent(companyId, {
        name: "Back On", provider: "hermes", deploymentMode: "local", operatingState: "active", containerId: "cid-back-on",
    });
    let stopCalls = 0;
    const outcome = await stopAgentRuntime(
        { companyId, actor: humanActor(userId), agent: { ...stopped, operatingState: "deactivated" } },
        { stop: async () => { stopCalls += 1; } },
    );
    assert.equal(outcome.action, "none");
    assert.equal(stopCalls, 0, "stopAgentRuntime does not stop a reactivated agent");

    const reconciled = await seedAgent(companyId, {
        name: "Reconciled", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-reconcile",
    });
    let reconcileStops = 0;
    const result = await reconcileManagedHermesRuntimes({
        inspect: async () => {
            await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, reconciled.id));
            return { code: 200, data: { State: { Running: true } } };
        },
        stop: async () => { reconcileStops += 1; },
        sleep: async () => undefined,
    });
    assert.equal(reconcileStops, 0, "the reconciler does not stop a container whose agent was reactivated meanwhile");
    assert.equal(result.stopped, 0);
});

maybe("runtime starts in flight are shared across separately bundled copies of the module", async () => {
    const { shareRuntimeStart } = await import("@/lib/hermes-provisioning");
    const holder = globalThis as unknown as { __emperorRuntimeFlights?: { starts: Map<string, unknown> } };
    let finish: (value: { action: "started" }) => void = () => undefined;
    const running = shareRuntimeStart("flight-check", () => new Promise((resolve) => { finish = resolve; }));
    assert.equal(holder.__emperorRuntimeFlights?.starts.has("flight-check"), true);
    finish({ action: "started" });
    assert.deepEqual(await running, { action: "started" });
    assert.equal(holder.__emperorRuntimeFlights?.starts.has("flight-check"), false);
});

maybe("joining a recreate or start that fails runs its own once", async () => {
    await resetDb();
    const { companyId } = await seedCompanyWithToken();
    const { recreateHermesContainer, shareRuntimeStart, inFlightRuntimeWork } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, { name: "Joined Failure", provider: "hermes", deploymentMode: "local", operatingState: "active" });
    let provisions = 0;
    let entered!: () => void;
    const enteredP = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const deps = {
        ensureImage: async () => ({ ok: true as const }),
        stop: async () => undefined,
        remove: async () => undefined,
        provision: async () => {
            provisions += 1;
            if (provisions > 1) return { success: true, message: "started", outputs: [], containerId: "cid-2", containerName: "name-2" };
            entered();
            await gate;
            return { success: false, message: "was deactivated while its runtime was starting", outputs: [] };
        },
    };
    const first = recreateHermesContainer(agent.id, { image: "test/image:latest", deps });
    await enteredP;
    const second = recreateHermesContainer(agent.id, { image: "test/image:latest", deps });
    release();
    assert.equal((await first).success, false);
    assert.equal((await second).success, true, "the joiner ran its own recreate");
    assert.equal(provisions, 2);

    let runs = 0;
    const failing = async () => { runs += 1; await new Promise((resolve) => setTimeout(resolve, 5)); return { action: "failed" as const, message: "down" }; };
    const outcomes = await Promise.all([shareRuntimeStart("joined", failing), shareRuntimeStart("joined", failing)]);
    assert.deepEqual(outcomes.map((o) => o.action), ["failed", "failed"]);
    assert.equal(runs, 2, "retried once, not for ever");
    assert.deepEqual(inFlightRuntimeWork(), { recreates: 0, starts: 0 });
});

maybe("the wait after a failed stop ends on the wall clock when Docker is slow to answer", async (t) => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const { stopDeactivatedContainer } = await import("@/lib/hermes-provisioning");
    const agent = await seedAgent(companyId, { name: "Slow Docker", provider: "hermes", deploymentMode: "local", operatingState: "deactivated", containerId: "cid-slow" });
    const realNow = Date.now.bind(Date);
    let skew = 0;
    t.mock.method(Date, "now", () => realNow() + skew);
    let inspects = 0;
    const outcome = await stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: "cid-slow" }, {
        stop: async () => {
            await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, agent.id));
            throw new Error("timeout");
        },
        inspect: async () => { inspects += 1; skew += 30_000; return { code: 200, data: { State: { Running: true } } }; },
        sleep: async () => undefined,
        restartRuntime: async () => { throw new Error("must not restart a running container"); },
    });
    assert.deepEqual(outcome, { action: "stopped", restart: { action: "none" } });
    assert.ok(inspects <= 4, `gave up after ${inspects} slow inspects`);
});

maybe("a successful deactivated stop settles the agent offline and cancels its open run and typing", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq, and } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, {
        name: "Settled", provider: "hermes", deploymentMode: "local",
        operatingState: "deactivated", status: "online", lastSeenAt: new Date(), containerId: "cid-settled",
    });
    const lastSeenAt = agent.lastSeenAt!;
    const [run] = await db.insert(schema.agentRuns).values({
        id: randomUUID(), companyId, agentId: agent.id, status: "running",
        startedAt: new Date(Date.now() - 12_000), triggerKind: "message",
    }).returning();
    const { ensureDirectThread } = await import("@/lib/control-plane");
    const thread = await ensureDirectThread(companyId, agent.id);
    const participantCond = and(
        eq(schema.threadParticipants.threadId, thread.id),
        eq(schema.threadParticipants.participantType, "agent"),
        eq(schema.threadParticipants.participantId, agent.id),
    );
    await db.update(schema.threadParticipants).set({ typingUntil: new Date(Date.now() + 60_000), currentActivity: "Working" }).where(participantCond);

    const { stopDeactivatedContainer } = await import("@/lib/hermes-provisioning");
    const outcome = await stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: "cid-settled" }, {
        stop: async () => undefined,
    });
    assert.equal(outcome.action, "stopped");

    const [row] = await db.select().from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal(row.status, "offline");
    assert.equal(row.lastSeenAt?.getTime(), lastSeenAt.getTime(), "lastSeenAt is not touched");

    const [runRow] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    assert.equal(runRow.status, "cancelled");
    assert.ok(runRow.endedAt, "the run has an end time");
    assert.equal(runRow.exitReason, "agent_deactivated");
    assert.ok((runRow.durationMs ?? -1) >= 0, "duration is non-negative");

    const [participant] = await db.select().from(schema.threadParticipants).where(participantCond);
    assert.equal(participant.typingUntil, null);
    assert.equal(participant.currentActivity, null);

    const { loadAgentActivity } = await import("@/lib/agent-activity");
    const [activity] = await loadAgentActivity(companyId, { viewerUserId: userId, agentIds: [agent.id] });
    assert.equal(activity.state, "offline");
    assert.equal(activity.run, null);
    assert.ok(activity.lastSeenAt, "lastSeenAt is still reported");
});

maybe("a failed deactivated stop leaves the agent online and its run running", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, {
        name: "Stop Failed", provider: "hermes", deploymentMode: "local",
        operatingState: "deactivated", status: "online", lastSeenAt: new Date(), containerId: "cid-stop-failed",
    });
    const [run] = await db.insert(schema.agentRuns).values({
        id: randomUUID(), companyId, agentId: agent.id, status: "running",
        startedAt: new Date(Date.now() - 5_000), triggerKind: "message",
    }).returning();
    const { stopDeactivatedContainer } = await import("@/lib/hermes-provisioning");
    const outcome = await stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: "cid-stop-failed" }, {
        stop: async () => { throw new Error("docker stop failed"); },
    });
    assert.equal(outcome.action, "failed");
    const [row] = await db.select({ status: schema.agents.status }).from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal(row.status, "online");
    const [runRow] = await db.select({ status: schema.agentRuns.status, endedAt: schema.agentRuns.endedAt }).from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    assert.equal(runRow.status, "running");
    assert.equal(runRow.endedAt, null);
});

maybe("a reactivation during the deactivated stop leaves the agent and its run untouched", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq, and } = await import("drizzle-orm");
    const { companyId } = await seedCompanyWithToken();
    const agent = await seedAgent(companyId, {
        name: "Reactivated At Stop", provider: "hermes", deploymentMode: "local",
        operatingState: "deactivated", status: "online", lastSeenAt: new Date(), containerId: "cid-reactivated-at-stop",
    });
    const [run] = await db.insert(schema.agentRuns).values({
        id: randomUUID(), companyId, agentId: agent.id, status: "running",
        startedAt: new Date(Date.now() - 5_000), triggerKind: "message",
    }).returning();
    const { ensureDirectThread } = await import("@/lib/control-plane");
    const thread = await ensureDirectThread(companyId, agent.id);
    const participantCond = and(
        eq(schema.threadParticipants.threadId, thread.id),
        eq(schema.threadParticipants.participantType, "agent"),
        eq(schema.threadParticipants.participantId, agent.id),
    );
    await db.update(schema.threadParticipants).set({ typingUntil: new Date(Date.now() + 60_000), currentActivity: "Working" }).where(participantCond);

    const { stopDeactivatedContainer } = await import("@/lib/hermes-provisioning");
    const outcome = await stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: "cid-reactivated-at-stop" }, {
        stop: async () => {
            await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, agent.id));
        },
        restartRuntime: async () => ({ action: "started" }),
    });
    assert.equal(outcome.action, "stopped");
    assert.equal(outcome.action === "stopped" ? outcome.restart.action : null, "started");

    const [row] = await db.select({ operatingState: schema.agents.operatingState, status: schema.agents.status })
        .from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal(row.operatingState, "active");
    assert.equal(row.status, "online", "the status is not settled offline");
    const [runRow] = await db.select({ status: schema.agentRuns.status, endedAt: schema.agentRuns.endedAt })
        .from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    assert.equal(runRow.status, "running");
    assert.equal(runRow.endedAt, null);
    const [participant] = await db.select({ typingUntil: schema.threadParticipants.typingUntil })
        .from(schema.threadParticipants).where(participantCond);
    assert.ok(participant.typingUntil, "the typing line is not cleared for a reactivated agent");
});
