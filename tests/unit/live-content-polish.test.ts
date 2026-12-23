import assert from "node:assert/strict";
import test from "node:test";
import { isQuietTask, QUIET_TASK_MS } from "../../src/lib/attention-rules";
import { formatTokens } from "../../src/lib/costs";
import { isNoReply } from "../../src/lib/no-reply";
import { plainErrorLine } from "../../src/lib/plain-error";
import { providerName } from "../../src/lib/provider-name";
import { formatTokenCount } from "../../src/lib/run-ledger-copy";
import { hasLongRole, shortRole } from "../../src/lib/short-role";
import { buildFeed, sceneStatus, type DashboardMember, type DashboardTask } from "../../src/lib/team-scene";

test("a role that is a whole job description shows as its title", () => {
    assert.equal(shortRole("Growth lead — owns the funnel. Writes every campaign."), "Growth lead");
    assert.equal(shortRole("Finance: sends invoices and chases payments"), "Finance");
    assert.equal(shortRole("Developer (web). Builds the site."), "Developer");
    assert.equal(shortRole("Content Specialist"), "Content Specialist");
    assert.equal(shortRole("Sr. Engineer"), "Sr. Engineer", "an abbreviation does not end the title");
    assert.equal(shortRole("**Co-founder** and operator"), "Co-founder and operator", "a hyphen inside a word stays");
    assert.equal(shortRole(null), "");
    const long = shortRole("Coordinates every single project across the company and also reviews the work of everyone");
    assert.ok(long.length <= 48 && long.endsWith("…"), long);
    assert.equal(hasLongRole("Content Specialist"), false);
    assert.equal(hasLongRole("Growth lead — owns the funnel."), true);
});

test("[no-reply] is a marker, not a message", () => {
    assert.equal(isNoReply(" [no-reply]\n"), true);
    assert.equal(isNoReply("[NO-REPLY]"), true);
    assert.equal(isNoReply("Done. [no-reply]"), false);
    assert.equal(isNoReply(null), false);
});

test("a task nobody touched for hours is held, not worked on", () => {
    const now = Date.UTC(2026, 11, 23, 12);
    const old = { updatedAt: new Date(now - QUIET_TASK_MS - 1) };
    assert.equal(isQuietTask(old, false, now), true);
    assert.equal(isQuietTask(old, true, now), false, "an open run is work, however old the task");
    assert.equal(isQuietTask({ updatedAt: new Date(now - 60_000) }, false, now), false);

    const task: DashboardTask = { id: "t", projectId: "p", projectName: null, title: "T", state: "in_progress", taskType: null, assigneeKey: null, updatedAt: old.updatedAt.toISOString(), dueAt: null };
    const member = { key: "agent:a", kind: "agent", id: "a", name: "A", health: "healthy", activity: null, runtimeOnline: true, working: [{ ...task, quiet: true }], waiting: [], next: [] } as unknown as DashboardMember;
    assert.equal(sceneStatus(member), "idle");
    assert.equal(sceneStatus({ ...member, working: [{ ...task, quiet: true }, { ...task, id: "t2" }] }), "working");
});

test("the feed says each thing once", () => {
    const event = (id: string, at: string) => ({ id, eventType: "task_note", actorKey: "agent:b", actorName: "Builder", targetKey: null, targetName: null, taskTitle: "Fix login", taskId: "t", projectId: "p", at });
    const items = buildFeed([event("1", "2026-12-23T10:00:00Z"), event("2", "2026-12-23T11:00:00Z")], [], 8);
    assert.deepEqual(items.map((item) => item.id), ["2"]);
});

test("billions read as B, errors as one plain line, providers in their own spelling", () => {
    assert.equal(formatTokens(1_986_000_000), "2.0B");
    assert.equal(formatTokens(12_000_000), "12M");
    assert.equal(formatTokenCount(1_986_000_000), "2B");
    assert.equal(plainErrorLine("<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body><center>nginx</center></body></html>"), "502 Bad Gateway");
    assert.equal(plainErrorLine("register failed: <html><head><title>502 Bad Gateway</title>"), "register failed: 502 Bad Gateway");
    assert.equal(plainErrorLine("connection refused"), "connection refused");
    assert.equal(providerName("deepseek"), "DeepSeek");
    assert.equal(providerName("acme"), "Acme");
});
