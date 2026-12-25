import { test } from "node:test";
import assert from "node:assert/strict";
import { placeTourCard, tourStops } from "../../src/lib/tour";
import { ALL_MODULES_ON } from "../../src/lib/modules";

test("the tour starts by greeting someone real, and skips that when it cannot", () => {
    const ids = (leadId: string | null, canAct = true) => tourStops({ modules: ALL_MODULES_ON, leadId, canAct }).map((s) => s.id);
    assert.deepEqual(ids("a1"), ["hello", "team", "tasks", "inbox", "knowledge"]);
    assert.equal(tourStops({ leadId: "a1", canAct: true })[0].href, "/messages?agent=a1");
    assert.deepEqual(ids(null), ["team", "tasks", "inbox", "knowledge"]);
    assert.deepEqual(ids("a1", false), ["team", "tasks", "inbox", "knowledge"]);
});

test("the tour card is always fully on screen", () => {
    for (const view of [{ width: 375, height: 667 }, { width: 1440, height: 900 }]) {
        const card = { width: Math.min(360, view.width - 24), height: 260 };
        for (const target of [null, { x: 0, y: 0, width: view.width, height: view.height }, { x: view.width - 50, y: view.height - 40, width: 50, height: 40 }, { x: 10, y: 10, width: 120, height: 44 }]) {
            const at = placeTourCard(target, card, view);
            assert.ok(at.x >= 0 && at.y >= 0 && at.x + card.width <= view.width && at.y + card.height <= view.height, JSON.stringify({ view, target, at }));
        }
    }
});
