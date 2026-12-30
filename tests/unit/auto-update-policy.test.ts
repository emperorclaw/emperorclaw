import test from "node:test";
import assert from "node:assert/strict";
import { autoUpdateBlocker, AUTO_UPDATE_DEFAULTS, decideAutoUpdate, parseAutoUpdateSettings, isSupersededRuntimeImage, usesDefaultDbPassword, watchtowerManagesApp } from "../../src/lib/auto-update-policy";

const at = (iso: string) => new Date(iso);
const base = {
    settings: { enabled: true, hourUtc: 3 }, state: {}, currentVersion: "0.46.5", latestVersion: "0.47.0",
    lastUpdate: null, now: at("2026-12-30T03:20:00Z"),
};
const reason = (input: Partial<Parameters<typeof decideAutoUpdate>[0]>) => {
    const decision = decideAutoUpdate({ ...base, ...input });
    return decision.run ? "run" : decision.reason;
};

test("automatic updates are off until someone turns them on", () => {
    assert.equal(AUTO_UPDATE_DEFAULTS.enabled, false);
    assert.equal(reason({ settings: AUTO_UPDATE_DEFAULTS }), "disabled");
});

test("runs only for a newer release, in the chosen hour", () => {
    assert.equal(reason({}), "run");
    assert.equal(reason({ now: at("2026-12-30T04:00:00Z") }), "outside-window");
    assert.equal(reason({ latestVersion: "0.46.5" }), "current");
    assert.equal(reason({ latestVersion: "0.45.0" }), "current");
});

test("a computer that is off at that hour still updates after a day", () => {
    const now = at("2026-12-30T15:00:00Z");
    assert.equal(reason({ now, state: { version: "0.47.0", seenAt: "2026-12-30T01:00:00Z" } }), "outside-window");
    assert.equal(reason({ now, state: { version: "0.47.0", seenAt: "2026-12-29T01:00:00Z" } }), "run");
    assert.equal(reason({ now, state: { version: "0.46.9", seenAt: "2026-12-01T01:00:00Z" } }), "outside-window");
});

test("a release that failed is not tried again; the next one is", () => {
    for (const status of ["rolled-back"]) {
        assert.equal(reason({ lastUpdate: { status, toVersion: "0.47.0" } }), "failed-before");
        assert.equal(reason({ lastUpdate: { status, toVersion: "0.46.9" } }), "run");
    }
    assert.equal(reason({ lastUpdate: { status: "succeeded", toVersion: "0.46.5" } }), "run");
});

test("a failed start waits before trying again", () => {
    assert.equal(reason({ state: { version: "0.47.0", failedStartAt: "2026-12-30T03:10:00Z" } }), "retry-later");
    assert.equal(reason({ state: { version: "0.47.0", failedStartAt: "2026-12-29T03:10:00Z" } }), "run");
    assert.equal(reason({ state: { version: "0.46.9", failedStartAt: "2026-12-30T03:10:00Z" } }), "run");
});

test("blocked without Docker, without the socket, when pinned and when Watchtower does it", () => {
    const image = "ghcr.io/emperorclaw/emperorclaw:latest";
    const ok = { docker: true, socket: true, runningImage: image, targetImage: image, watchtower: false };
    assert.equal(autoUpdateBlocker(ok), null);
    assert.equal(autoUpdateBlocker({ ...ok, docker: false }), "no-docker");
    assert.equal(autoUpdateBlocker({ ...ok, socket: false }), "no-socket");
    assert.equal(autoUpdateBlocker({ ...ok, runningImage: "ghcr.io/emperorclaw/emperorclaw:v0.46.5" }), "pinned");
    assert.equal(autoUpdateBlocker({ ...ok, targetImage: null }), "pinned");
    assert.equal(autoUpdateBlocker({ ...ok, watchtower: true }), "watchtower");
});

test("Watchtower counts only when it covers the app", () => {
    const app = { name: "emperorclaw-app-1", labels: {} as Record<string, string> };
    const tower = { image: "containrrr/watchtower:1.7.1", command: "/watchtower --interval 300", labels: {} };
    const enabled = { "com.centurylinklabs.watchtower.enable": "true" };
    assert.equal(watchtowerManagesApp([tower], app), true);
    assert.equal(watchtowerManagesApp([{ ...tower, image: "postgres:16" }], app), false);
    assert.equal(watchtowerManagesApp([tower], { ...app, labels: { "com.centurylinklabs.watchtower.enable": "false" } }), false);
    assert.equal(watchtowerManagesApp([{ ...tower, command: "/watchtower --label-enable" }], app), false);
    assert.equal(watchtowerManagesApp([{ ...tower, command: "/watchtower --label-enable" }], { ...app, labels: enabled }), true);
    assert.equal(watchtowerManagesApp([{ ...tower, env: ["WATCHTOWER_LABEL_ENABLE=true"] }], app), false);
});

test("settings are validated and the default database password is recognised", () => {
    assert.deepEqual(parseAutoUpdateSettings({ enabled: true, hourUtc: 23, extra: 1 }), { enabled: true, hourUtc: 23 });
    for (const bad of [null, {}, { enabled: "yes", hourUtc: 3 }, { enabled: true, hourUtc: 24 }, { enabled: true, hourUtc: 1.5 }]) assert.equal(parseAutoUpdateSettings(bad), null);
    assert.equal(usesDefaultDbPassword("postgres://emperor:emperor@postgres:5432/emperor"), true);
    assert.equal(usesDefaultDbPassword("postgres://emperor:abc@postgres:5432/emperor"), false);
    assert.equal(usesDefaultDbPassword(undefined), false);
});

test("a release is started once, even if its image reports another version", () => {
    assert.equal(reason({ state: { version: "0.47.0", startedVersion: "0.47.0" }, lastUpdate: { status: "rolled-back", toVersion: "0.46.5" } }), "failed-before");
    assert.equal(reason({ state: { version: "0.47.0", startedVersion: "0.46.9" } }), "run");
});

test("only older versioned runtime images are superseded", () => {
    const repo = "ghcr.io/emperorclaw/emperorclaw-hermes";
    assert.equal(isSupersededRuntimeImage(`${repo}:v0.46.4`, repo, "0.46.5"), true);
    for (const tag of [`${repo}:v0.46.5`, `${repo}:v0.47.0`, `${repo}:latest`, `${repo}:mine`, "ghcr.io/emperorclaw/emperorclaw:v0.1.0"]) {
        assert.equal(isSupersededRuntimeImage(tag, repo, "0.46.5"), false);
    }
});
