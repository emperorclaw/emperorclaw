import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dbAvailable, getDb, getSchema, resetDb, seedAgent, seedCompanyWithToken } from "./_helper";
import { bearer, call } from "./_access-helper";

const maybe = dbAvailable ? test : test.skip;

async function seedHost(companyId: string, commands: string[]) {
    const db = await getDb();
    const { runtimeHosts } = await getSchema();
    const [host] = await db.insert(runtimeHosts).values({
        companyId, name: "Host", hostFingerprint: randomUUID().replace(/-/g, "").padEnd(64, "a"),
        tokenHash: randomUUID().replace(/-/g, "").padEnd(64, "b"), status: "online",
        inventoryJson: { commands, profiles: [] },
    }).returning();
    return host;
}

maybe("stop_agent / start_agent queue, cancel the opposite, re-check state before dispatch, keep the host link and can be retried", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const host = await seedHost(companyId, ["provision_agent", "remove_agent", "restart_agent", "refresh_inventory"]);
    const agent = await seedAgent(companyId, { name: "Hosted", provider: "hermes", runtimeHostId: host.id, runtimeProfile: "hosted" });
    const { queueAgentRuntimeSwitch } = await import("@/lib/runtime-hosts/agent-jobs");
    const { claimNextJob, applyAck, applyResult, listHosts, retryRemoval, getJob } = await import("@/lib/runtime-hosts/store");

    // Offline host that does not advertise the command: still queued, reported honestly.
    await db.update(schema.agents).set({ operatingState: "deactivated" }).where(eq(schema.agents.id, agent.id));
    const stop1 = await queueAgentRuntimeSwitch({
        companyId, userId, command: "stop_agent", agent: { id: agent.id, runtimeHostId: host.id, runtimeProfile: agent.runtimeProfile },
    });
    assert.equal(stop1.status, "queued");
    if (stop1.status !== "queued") return;
    assert.equal(stop1.needsUpdate, true);
    assert.equal(stop1.hostOnline, true);
    await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, agent.id));
    const start1 = await queueAgentRuntimeSwitch({
        companyId, userId, command: "start_agent", agent: { id: agent.id, runtimeHostId: host.id, runtimeProfile: agent.runtimeProfile },
    });
    assert.equal(start1.status, "queued");
    if (start1.status !== "queued") return;
    const stopRow = (await getJob(companyId, stop1.jobId))!.job;
    assert.equal(stopRow.status, "canceled", "the queued opposite job is cancelled");
    assert.match(String(stopRow.error), /superseded/);
    const afterSupersede = (await listHosts(companyId)).flatMap((h) => h.activeJobs);
    assert.ok(!afterSupersede.some((j) => j.id === stop1.jobId), "a superseded stop/start job leaves the host card");

    // Dispatch: the host now knows the commands.
    const commands = ["provision_agent", "remove_agent", "restart_agent", "refresh_inventory", "stop_agent", "start_agent"];
    await db.update(schema.runtimeHosts).set({ inventoryJson: { commands, profiles: [] } }).where(eq(schema.runtimeHosts.id, host.id));
    const claimedStart = await claimNextJob(host.id);
    assert.equal(claimedStart?.job.command, "start_agent");
    assert.deepEqual((claimedStart?.job.argsJson as { agentId: string }).agentId, agent.id);
    await applyAck(host.id, { type: "ack", jobId: claimedStart!.job.id, accepted: true });
    await applyResult(host.id, { type: "result", jobId: claimedStart!.job.id, ok: true });
    const [afterStart] = await db.select().from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal(afterStart.runtimeHostId, host.id, "a succeeded start does not clear the host link");

    // Re-check before dispatch: a start queued for an active agent is cancelled if it is deactivated meanwhile.
    await db.update(schema.agents).set({ operatingState: "deactivated" }).where(eq(schema.agents.id, agent.id));
    const stop2 = await queueAgentRuntimeSwitch({
        companyId, userId, command: "stop_agent", agent: { id: agent.id, runtimeHostId: host.id, runtimeProfile: agent.runtimeProfile },
    });
    assert.equal(stop2.status, "queued");
    if (stop2.status !== "queued") return;
    const claimedStop = await claimNextJob(host.id);
    assert.equal(claimedStop?.job.command, "stop_agent");
    await applyAck(host.id, { type: "ack", jobId: claimedStop!.job.id, accepted: true });
    await applyResult(host.id, { type: "result", jobId: claimedStop!.job.id, ok: true });
    const [afterStop] = await db.select().from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal(afterStop.runtimeHostId, host.id, "a succeeded stop does not clear the host link");

    await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, agent.id));
    const start2 = await queueAgentRuntimeSwitch({
        companyId, userId, command: "start_agent", agent: { id: agent.id, runtimeHostId: host.id, runtimeProfile: agent.runtimeProfile },
    });
    assert.equal(start2.status, "queued");
    if (start2.status !== "queued") return;
    await db.update(schema.agents).set({ operatingState: "deactivated" }).where(eq(schema.agents.id, agent.id));
    const canceled = await claimNextJob(host.id);
    assert.equal(canceled, null, "the stale start is not dispatched");
    const staleStart = (await getJob(companyId, start2.jobId))!.job;
    assert.equal(staleStart.status, "canceled");
    assert.match(String(staleStart.error), /deactivated/);
    const afterSkip = (await listHosts(companyId)).flatMap((h) => h.activeJobs);
    assert.ok(!afterSkip.some((j) => j.id === start2.jobId), "a skipped stop/start job leaves the host card");

    // A failed stop stays visible and can be retried like a removal.
    await db.update(schema.agents).set({ operatingState: "deactivated" }).where(eq(schema.agents.id, agent.id));
    const stop3 = await queueAgentRuntimeSwitch({
        companyId, userId, command: "stop_agent", agent: { id: agent.id, runtimeHostId: host.id, runtimeProfile: agent.runtimeProfile },
    });
    assert.equal(stop3.status, "queued");
    if (stop3.status !== "queued") return;
    const claimed3 = await claimNextJob(host.id);
    await applyAck(host.id, { type: "ack", jobId: claimed3!.job.id, accepted: true });
    await applyResult(host.id, { type: "result", jobId: claimed3!.job.id, ok: false, summary: "stop failed" });
    const failed = (await getJob(companyId, stop3.jobId))!.job;
    assert.equal(failed.status, "failed");
    const listed = (await listHosts(companyId)).flatMap((h) => h.activeJobs);
    assert.ok(listed.some((j) => j.id === failed.id), "a failed stop stays visible");
    const retried = await retryRemoval(companyId, failed.id, userId);
    assert.equal(retried.command, "stop_agent");
    assert.equal(retried.status, "queued");
    assert.equal((await getJob(companyId, failed.id))!.job.resultJson && ((await getJob(companyId, failed.id))!.job.resultJson as { dismissedAt?: string }).dismissedAt !== undefined, true);
});

maybe("raw host jobs refuse stop_agent/start_agent, and a deactivated agent cannot be restarted from the host route", async () => {
    await resetDb();
    const schema = await getSchema();
    const { companyId } = await seedCompanyWithToken();
    const owner = await (await import("./_access-helper")).seedHuman(companyId, "owner");
    const host = await seedHost(companyId, ["restart_agent", "stop_agent", "start_agent"]);
    const agent = await seedAgent(companyId, { name: "Hosted2", provider: "hermes", runtimeHostId: host.id, runtimeProfile: "hosted2", operatingState: "deactivated" });
    const jobsRoute = await import("@/app/api/runtime-hosts/[id]/jobs/route");
    const { actAs } = await import("./_access-helper");
    actAs(owner);
    try {
        const rawStop = await call(jobsRoute.POST as never, `/api/runtime-hosts/${host.id}/jobs`, {
            method: "POST", body: { command: "stop_agent", agentId: agent.id }, params: { id: host.id },
        });
        assert.equal(rawStop.status, 400, rawStop.text);
        const restart = await call(jobsRoute.POST as never, `/api/runtime-hosts/${host.id}/jobs`, {
            method: "POST", body: { command: "restart_agent", agentId: agent.id }, params: { id: host.id },
        });
        assert.equal(restart.status, 409, restart.text);
        assert.equal(restart.json.code, "agent_deactivated");
    } finally {
        actAs(null);
    }
    void schema; void bearer;
});

maybe("a start_agent dispatched for a paused agent still runs; deactivated again it is canceled", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const host = await seedHost(companyId, ["provision_agent", "remove_agent", "restart_agent", "refresh_inventory"]);
    await db.update(schema.runtimeHosts).set({ status: "offline" }).where(eq(schema.runtimeHosts.id, host.id));
    const agent = await seedAgent(companyId, { name: "Paused Start", provider: "hermes", runtimeHostId: host.id, runtimeProfile: "pausedstart" });
    const { queueAgentRuntimeSwitch } = await import("@/lib/runtime-hosts/agent-jobs");
    const { claimNextJob, getJob } = await import("@/lib/runtime-hosts/store");
    const start1 = await queueAgentRuntimeSwitch({
        companyId, userId, command: "start_agent", agent: { id: agent.id, runtimeHostId: host.id, runtimeProfile: agent.runtimeProfile },
    });
    assert.equal(start1.status, "queued");
    if (start1.status !== "queued") return;
    // Resumed then paused: paused still means the runtime should run.
    await db.update(schema.agents).set({ operatingState: "paused" }).where(eq(schema.agents.id, agent.id));
    await db.update(schema.runtimeHosts).set({
        status: "online", inventoryJson: { commands: ["provision_agent", "remove_agent", "restart_agent", "refresh_inventory", "stop_agent", "start_agent"], profiles: [] },
    }).where(eq(schema.runtimeHosts.id, host.id));
    const claimed = await claimNextJob(host.id);
    assert.equal(claimed?.job.command, "start_agent", "a paused agent keeps its queued start");
    assert.equal(claimed?.job.id, start1.jobId);

    // Deactivated again: a queued start is canceled.
    await db.update(schema.runtimeHostJobs).set({ status: "succeeded", finishedAt: new Date() }).where(eq(schema.runtimeHostJobs.id, start1.jobId));
    await db.update(schema.agents).set({ operatingState: "active" }).where(eq(schema.agents.id, agent.id));
    const start2 = await queueAgentRuntimeSwitch({
        companyId, userId, command: "start_agent", agent: { id: agent.id, runtimeHostId: host.id, runtimeProfile: agent.runtimeProfile },
    });
    assert.equal(start2.status, "queued");
    if (start2.status !== "queued") return;
    await db.update(schema.agents).set({ operatingState: "deactivated" }).where(eq(schema.agents.id, agent.id));
    assert.equal(await claimNextJob(host.id), null);
    const stale = (await getJob(companyId, start2.jobId))!.job;
    assert.equal(stale.status, "canceled");
    assert.match(String(stale.error), /deactivated/);
});

maybe("a late stop requested with stale state after a reactivation leaves the queued start untouched", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const host = await seedHost(companyId, ["provision_agent", "remove_agent", "restart_agent", "refresh_inventory", "stop_agent", "start_agent"]);
    const agent = await seedAgent(companyId, { name: "Late Stop", provider: "hermes", runtimeHostId: host.id, runtimeProfile: "latestop" });
    const { queueAgentRuntimeSwitch } = await import("@/lib/runtime-hosts/agent-jobs");
    const { getJob } = await import("@/lib/runtime-hosts/store");
    const start = await queueAgentRuntimeSwitch({
        companyId, userId, command: "start_agent", agent: { id: agent.id, runtimeHostId: host.id, runtimeProfile: agent.runtimeProfile },
    });
    assert.equal(start.status, "queued");
    if (start.status !== "queued") return;
    // A stale deactivation side effect asks for a stop after the agent is already active again.
    const lateStop = await queueAgentRuntimeSwitch({
        companyId, userId, command: "stop_agent", agent: { id: agent.id, runtimeHostId: host.id, runtimeProfile: agent.runtimeProfile },
    });
    assert.equal(lateStop.status, "not_needed", "the current agent state rejects the stale stop");
    const jobs = await db.select().from(schema.runtimeHostJobs).where(eq(schema.runtimeHostJobs.agentId, agent.id));
    assert.equal(jobs.length, 1, "no stop job was inserted");
    const startRow = (await getJob(companyId, start.jobId))!.job;
    assert.equal(startRow.status, "queued", "the queued start is untouched");
});

maybe("calling deactivate again on a deactivated agent retries the runtime stop", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const host = await seedHost(companyId, ["provision_agent", "remove_agent", "restart_agent", "refresh_inventory"]);
    const agent = await seedAgent(companyId, { name: "Stop Retry", provider: "hermes", runtimeHostId: host.id, runtimeProfile: "stopretry" });
    const { deactivateAgent } = await import("@/lib/agent-lifecycle");
    const { humanActor } = await import("@/lib/audit");
    const { getJob } = await import("@/lib/runtime-hosts/store");

    const first = await deactivateAgent({ companyId, agentId: agent.id, actor: humanActor(userId) });
    assert.equal(first.changed, true);
    assert.equal(first.runtime.action, "queued");
    if (first.runtime.action !== "queued") return;
    const second = await deactivateAgent({ companyId, agentId: agent.id, actor: humanActor(userId) });
    assert.equal(second.changed, false, "the state write stays idempotent");
    assert.equal(second.runtime.action, "queued");
    if (second.runtime.action !== "queued") return;
    assert.equal(second.runtime.jobId, first.runtime.jobId, "the open stop job is reused, not queued twice");
    assert.equal((await getJob(companyId, first.runtime.jobId))!.job.command, "stop_agent");
    assert.equal((await getJob(companyId, second.runtime.jobId))!.job.status, "queued");
    const openStops = await db.select().from(schema.runtimeHostJobs).where(eq(schema.runtimeHostJobs.agentId, agent.id));
    assert.equal(openStops.filter((j) => j.command === "stop_agent").length, 1, "repeated deactivate queues one stop");

    // Once the stop is no longer open (failed), deactivate retries with a fresh job.
    await db.update(schema.runtimeHostJobs).set({ status: "failed", finishedAt: new Date() }).where(eq(schema.runtimeHostJobs.id, first.runtime.jobId));
    const third = await deactivateAgent({ companyId, agentId: agent.id, actor: humanActor(userId) });
    assert.equal(third.runtime.action, "queued");
    if (third.runtime.action !== "queued") return;
    assert.notEqual(third.runtime.jobId, first.runtime.jobId, "a failed stop is retried with a new job");
});

maybe("a succeeded stop_agent host job settles the agent offline and cancels its open run", async () => {
    await resetDb();
    const db = await getDb();
    const schema = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { companyId, userId } = await seedCompanyWithToken();
    const host = await seedHost(companyId, ["provision_agent", "remove_agent", "restart_agent", "refresh_inventory", "stop_agent", "start_agent"]);
    const agent = await seedAgent(companyId, {
        name: "Hosted Stop", provider: "hermes", runtimeHostId: host.id, runtimeProfile: "hostedstop",
        operatingState: "deactivated", status: "online", lastSeenAt: new Date(),
    });
    const lastSeenAt = agent.lastSeenAt!;
    const [run] = await db.insert(schema.agentRuns).values({
        id: randomUUID(), companyId, agentId: agent.id, status: "running",
        startedAt: new Date(Date.now() - 8_000), triggerKind: "message",
    }).returning();

    const { queueAgentRuntimeSwitch } = await import("@/lib/runtime-hosts/agent-jobs");
    const { claimNextJob, applyAck, applyResult } = await import("@/lib/runtime-hosts/store");
    const stop = await queueAgentRuntimeSwitch({
        companyId, userId, command: "stop_agent", agent: { id: agent.id, runtimeHostId: host.id, runtimeProfile: agent.runtimeProfile },
    });
    assert.equal(stop.status, "queued");
    if (stop.status !== "queued") return;
    const claimed = await claimNextJob(host.id);
    assert.equal(claimed?.job.command, "stop_agent");
    await applyAck(host.id, { type: "ack", jobId: claimed!.job.id, accepted: true });
    await applyResult(host.id, { type: "result", jobId: claimed!.job.id, ok: true });

    const [row] = await db.select().from(schema.agents).where(eq(schema.agents.id, agent.id));
    assert.equal(row.status, "offline");
    assert.equal(row.lastSeenAt?.getTime(), lastSeenAt.getTime(), "lastSeenAt is not touched");
    const [runRow] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.id));
    assert.equal(runRow.status, "cancelled");
    assert.ok(runRow.endedAt, "the run has an end time");
    assert.equal(runRow.exitReason, "agent_deactivated");
});
