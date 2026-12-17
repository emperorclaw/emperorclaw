import { test } from "node:test";
import assert from "node:assert/strict";
import crm from "../../src/content/packs/crm.json";
import { parseCollectionInput } from "../../src/lib/record-schema";
import { parseViewPanels } from "../../src/lib/view-spec";

test("CRM pack collections are valid and in dependency order", () => {
    const keys = new Set<string>();
    for (const raw of crm.collections) {
        const parsed = parseCollectionInput(raw);
        assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
        if (!parsed.ok) continue;
        for (const f of parsed.value.fields) {
            if (f.type === "record") assert.ok(keys.has(f.target!), `${parsed.value.key}.${f.key} points to ${f.target}, defined later`);
        }
        keys.add(parsed.value.key);
    }
    const deal = parseCollectionInput(crm.collections.find((c) => c.key === "deal"));
    assert.ok(deal.ok);
    if (deal.ok) {
        assert.equal(deal.value.stageField, "stage");
        const won = deal.value.fields.find((f) => f.key === "stage")!.options!.find((o) => o.value === "won");
        assert.equal(won?.requiresApproval, true);
    }
});

test("CRM pack view panels are valid live tables", () => {
    for (const view of crm.views) {
        const parsed = parseViewPanels(view.panels);
        assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
        if (!parsed.ok) continue;
        for (const panel of parsed.value.spec.panels) {
            const data = parsed.value.data[panel.id] as { source?: { collection: string } };
            assert.ok(data?.source, `${panel.id} reads a collection`);
            assert.ok(crm.collections.some((c) => c.key === data.source!.collection));
        }
    }
});
