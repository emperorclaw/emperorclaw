import { test } from "node:test";
import assert from "node:assert/strict";
import { isViewing, markViewing, stopViewing } from "../../src/lib/thread-presence";

test("a chat open on screen counts as seen for 45 s, per person and thread", () => {
    markViewing("c", "t1", "u1", 1_000);
    assert.equal(isViewing("c", "t1", "u1", 40_000), true);
    assert.equal(isViewing("c", "t1", "u1", 47_000), false, "the tab went quiet");
    assert.equal(isViewing("c", "t2", "u1", 2_000), false, "another chat");
    assert.equal(isViewing("c", "t1", "u2", 2_000), false, "another person");
    markViewing("c", "t1", "u1", 50_000); stopViewing("c", "t1", "u1");
    assert.equal(isViewing("c", "t1", "u1", 50_001), false, "closed or hidden");
});
