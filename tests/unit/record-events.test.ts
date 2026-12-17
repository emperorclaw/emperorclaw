import { test } from "node:test";
import assert from "node:assert/strict";
import { matchesRecordTrigger, recordEventSentence } from "../../src/lib/record-events";

const stage = { event: "record.stage_changed" as const, collectionKey: "deal", changedKeys: ["stage"], from: "qualified", to: "proposal" };

test("stage trigger matches event, collection and to/from", () => {
    assert.equal(matchesRecordTrigger({ event: "record.stage_changed", collection: "deal", to: "proposal" }, stage), true);
    assert.equal(matchesRecordTrigger({ event: "record.stage_changed", collection: "deal", to: ["won", "lost"] }, stage), false);
    assert.equal(matchesRecordTrigger({ event: "record.stage_changed", collection: "contact" }, stage), false);
    assert.equal(matchesRecordTrigger({ event: "record.stage_changed", from: "lead" }, stage), false);
    assert.equal(matchesRecordTrigger({ event: "record.created", collection: "deal" }, stage), false);
    assert.equal(matchesRecordTrigger({ event: "record.stage_changed" }, stage), true);
    assert.equal(matchesRecordTrigger(null, stage), false);
});

test("update trigger can name fields", () => {
    const upd = { event: "record.updated" as const, collectionKey: "deal", changedKeys: ["value"] };
    assert.equal(matchesRecordTrigger({ event: "record.updated", fields: ["value", "close_date"] }, upd), true);
    assert.equal(matchesRecordTrigger({ event: "record.updated", fields: "next_step" }, upd), false);
});

test("brief sentence says what happened", () => {
    assert.match(recordEventSentence({ ...stage, collectionName: "Deal", record: { id: "r1", title: "Acme", customerId: null, projectId: null } }), /Deal "Acme" \(record r1\) moved from qualified to proposal/);
});
