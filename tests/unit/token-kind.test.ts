import test from "node:test";
import assert from "node:assert/strict";
import { appNameOf, tokenExpiryMatters, tokenIdle, tokenKind } from "../../src/lib/token-kind";

const token = (name: string, scope = "mcp_full", agentId: string | null = null) => ({ name, scope, agentId });

test("tokens are grouped by what uses them", () => {
    assert.equal(tokenKind(token("oauth:Claude")), "app");
    assert.equal(tokenKind(token("anything", "mcp_full", "a1")), "agent");
    assert.equal(tokenKind(token("runtime:growth")), "agent");
    assert.equal(tokenKind(token("host-provision:42")), "agent");
    assert.equal(tokenKind(token("seo-local-setup")), "agent");
    assert.equal(tokenKind(token("Desk display", "read_only")), "screen");
    assert.equal(tokenKind(token("Website form", "requests")), "other");
    assert.equal(tokenKind(token("Test")), "other");
    assert.equal(tokenKind(token("oauth:fake", "requests")), "other", "only a full-access token comes from signing in");
});

test("an app shows its own name", () => {
    assert.equal(appNameOf("oauth:Claude"), "Claude");
    assert.equal(appNameOf("oauth:"), "oauth:");
    assert.equal(appNameOf("Script"), "Script");
});

test("unused tokens are marked, new ones get a week", () => {
    const now = Date.parse("2026-12-24T00:00:00Z");
    assert.equal(tokenIdle({ createdAt: "2026-01-01T00:00:00Z", lastUsedAt: "2026-12-20T00:00:00Z" }, now), null);
    assert.equal(tokenIdle({ createdAt: "2026-01-01T00:00:00Z", lastUsedAt: "2026-10-12T00:00:00Z" }, now), "idle");
    assert.equal(tokenIdle({ createdAt: "2026-12-01T00:00:00Z", lastUsedAt: null }, now), "never");
    assert.equal(tokenIdle({ createdAt: "2026-12-22T00:00:00Z", lastUsedAt: null }, now), null);
    assert.equal(tokenExpiryMatters("2027-03-01T00:00:00Z", now), true);
    assert.equal(tokenExpiryMatters("2126-03-01T00:00:00Z", now), false);
    assert.equal(tokenExpiryMatters("", now), false);
});
