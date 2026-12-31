import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup as renderMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { FailedRuntimeJobs, failedRuntimeJobs, type FailedRuntimeJob } from "../../src/app/(app)/agents/computers/computers-client";
import { StartRetryButton, StopRetryButton, runtimeStartNoticeAfterRetry } from "../../src/app/(app)/agents/agent-detail-panel";
import { runtimeRecreateRequested, runtimeStartFailureOf, runtimeStopFailureOf } from "../../src/lib/runtime-setup";
import { restActingAgentRef } from "../../src/lib/action-policy";

const root = path.join(__dirname, "..", "..");
const messages = (locale: "en" | "zh-CN") => JSON.parse(readFileSync(path.join(root, "messages", `${locale}.json`), "utf8")) as Record<string, unknown>;
const render = (element: ReactElement, locale: "en" | "zh-CN") =>
    renderMarkup(createElement(NextIntlClientProvider, { locale, messages: messages(locale), timeZone: "UTC" }, element));

const JOBS: FailedRuntimeJob[] = [
    { id: "j1", command: "stop_agent", status: "failed", agentName: "Ada", args: { profile: "ada" }, error: "<html><head><title>502 Bad Gateway</title></head></html>" },
    { id: "j2", command: "start_agent", status: "timed_out", agentName: "Bo", args: { profile: "bo" }, error: "start took too long" },
    { id: "j3", command: "remove_agent", status: "failed", agentName: "Old", args: { profile: "old" }, error: null },
];

test("the computers card lists failed stops and starts with retry and dismiss copy in both locales", () => {
    const failed = failedRuntimeJobs(JOBS);
    assert.deepEqual(failed.map((j) => j.id), ["j1", "j2"], "stop_agent and start_agent failures are included; removals are not part of this list");
    const en = render(createElement(FailedRuntimeJobs, { jobs: failed, hostName: "Host", revoked: false, acting: null, onAction: () => {} }), "en");
    assert.match(en, /Stops and starts that did not finish/);
    assert.match(en, /Stop Ada \(profile ada\)/);
    assert.match(en, /Start Bo \(profile bo\)/);
    assert.match(en, />Retry</);
    assert.match(en, />Dismiss</);
    assert.match(en, /502 Bad Gateway/);
    assert.ok(!en.includes("<title>"), "the error is plain text, not HTML");
    const zh = render(createElement(FailedRuntimeJobs, { jobs: failed, hostName: "Host", revoked: false, acting: null, onAction: () => {} }), "zh-CN");
    assert.match(zh, /未完成的停止和启动/);
    assert.match(zh, /停止 Ada（配置 ada）/);
    assert.match(zh, /启动 Bo（配置 bo）/);
    assert.match(zh, />重试</);
    assert.match(zh, />忽略</);
});

test("the deactivated banner offers a stop retry only when the runtime stop failed, in both locales", () => {
    assert.equal(runtimeStopFailureOf({ runtimeStop: { failed: true, message: "stop failed", at: "2026-01-01T00:00:00.000Z" } })?.message, "stop failed");
    assert.equal(runtimeStopFailureOf({ runtimeStop: null }), null);
    assert.equal(runtimeStopFailureOf({ runtimeSetup: { status: "started" } }), null);
    const en = render(createElement(StopRetryButton, { busy: false, onClick: () => {} }), "en");
    assert.match(en, /Try stopping again/);
    const enBusy = render(createElement(StopRetryButton, { busy: true, onClick: () => {} }), "en");
    assert.match(enBusy, /Stopping again/);
    const zh = render(createElement(StopRetryButton, { busy: false, onClick: () => {} }), "zh-CN");
    assert.match(zh, /再次尝试停止/);
});

test("a failed start is read from metadata and offered a retry in both locales", () => {
    assert.equal(runtimeStartFailureOf({ runtimeStart: { failed: true, message: "start failed", at: "2026-01-01T00:00:00.000Z" } })?.message, "start failed");
    assert.equal(runtimeStartFailureOf({ runtimeStart: null }), null);
    assert.equal(runtimeStartFailureOf({ runtimeStop: { failed: true, message: "stop failed", at: "2026-01-01T00:00:00.000Z" } }), null);
    assert.equal(runtimeRecreateRequested({ runtimeRecreate: true }), true);
    assert.equal(runtimeRecreateRequested({ runtimeRecreate: null }), false);
    assert.equal(runtimeRecreateRequested({}), false);
    const en = render(createElement(StartRetryButton, { busy: false, onClick: () => {} }), "en");
    assert.match(en, /Try starting again/);
    const enBusy = render(createElement(StartRetryButton, { busy: true, onClick: () => {} }), "en");
    assert.match(enBusy, /Starting again/);
    const zh = render(createElement(StartRetryButton, { busy: false, onClick: () => {} }), "zh-CN");
    assert.match(zh, /再次尝试启动/);
});

test("a start retry keeps the banner copy only when the start failed", () => {
    assert.equal(runtimeStartNoticeAfterRetry({ action: "failed", message: "boom" }, "Start failed: boom"), "Start failed: boom");
    assert.equal(runtimeStartNoticeAfterRetry({ action: "started" }, "Runtime started"), null, "a success clears the banner; the toast says it started");
    assert.equal(runtimeStartNoticeAfterRetry({ action: "none" }, "old notice"), null);
    assert.equal(runtimeStartNoticeAfterRetry(undefined, "old notice"), null);
});

test("GET /objectives?agentId= is a subject read; POST /objectives still acts as the agent", () => {
    const q = new URLSearchParams("agentId=Ada");
    assert.equal(restActingAgentRef("GET", "/api/mcp/objectives", q, null), null);
    assert.equal(restActingAgentRef("POST", "/api/mcp/objectives", q, null), "Ada");
});
