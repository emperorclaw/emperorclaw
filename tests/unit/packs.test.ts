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

test("every pack is valid, its record fields point at itself or a pack it requires, and its live tables read its collections", async () => {
    const { PACKS, packByKey } = await import("../../src/lib/packs");
    for (const pack of PACKS) {
        const reachable = new Set<string>();
        for (const req of pack.requires ?? []) {
            const dep = packByKey(req);
            assert.ok(dep, `${pack.key} requires unknown pack ${req}`);
            for (const c of dep!.collections) reachable.add(String(c.key));
        }
        for (const raw of pack.collections) {
            const parsed = parseCollectionInput(raw);
            assert.ok(parsed.ok, `${pack.key}: ${parsed.ok ? "" : parsed.error}`);
            if (!parsed.ok) continue;
            for (const f of parsed.value.fields) {
                if (f.type === "record") assert.ok(reachable.has(f.target!) || f.target === parsed.value.key, `${pack.key}.${parsed.value.key}.${f.key} → ${f.target}`);
            }
            reachable.add(parsed.value.key);
        }
        for (const view of pack.views ?? []) {
            const parsed = parseViewPanels(view.panels);
            assert.ok(parsed.ok, `${pack.key} ${view.title}: ${parsed.ok ? "" : parsed.error}`);
            if (!parsed.ok) continue;
            for (const panel of parsed.value.spec.panels) {
                const data = parsed.value.data[panel.id] as { source?: { collection: string } };
                assert.ok(data?.source && reachable.has(data.source.collection), `${view.title}/${panel.id}`);
            }
        }
    }
});

test("invoice pack: the provider's number is the title, Void needs approval, Paid is final", async () => {
    const invoices = (await import("../../src/content/packs/invoices.json")).default;
    const parsed = parseCollectionInput(invoices.collections[0]);
    assert.ok(parsed.ok);
    if (!parsed.ok) return;
    assert.equal(parsed.value.titleField, "number");
    assert.equal(parsed.value.stageField, "status");
    const status = parsed.value.fields.find((f) => f.key === "status")!.options!;
    assert.equal(status.find((o) => o.value === "void")?.requiresApproval, true);
    assert.equal(status.find((o) => o.value === "paid")?.terminal, true);
});

test("delivery pack: sending to a client needs approval, Accepted locks the deliverable, cancelling needs approval", async () => {
    const delivery = (await import("../../src/content/packs/delivery.json")).default;
    const engagement = parseCollectionInput(delivery.collections.find((c) => c.key === "engagement"));
    const deliverable = parseCollectionInput(delivery.collections.find((c) => c.key === "deliverable"));
    assert.ok(engagement.ok && deliverable.ok);
    if (!engagement.ok || !deliverable.ok) return;
    const stage = (c: typeof deliverable.value, v: string) => c.fields.find((f) => f.key === c.stageField)!.options!.find((o) => o.value === v)!;
    assert.equal(stage(deliverable.value, "sent").requiresApproval, true);
    assert.equal(stage(deliverable.value, "accepted").locked, true);
    assert.equal(stage(deliverable.value, "accepted").terminal, true);
    assert.equal(stage(engagement.value, "cancelled").requiresApproval, true);
    assert.equal(deliverable.value.fields.find((f) => f.key === "engagement")?.target, "engagement");
    assert.deepEqual(delivery.requires, ["crm"]);
});

test("time pack: approved timesheets and leave are locked and need a person; days add up to a total; no health fields", async () => {
    const time = (await import("../../src/content/packs/time.json")).default;
    const timesheet = parseCollectionInput(time.collections.find((c) => c.key === "timesheet"));
    const leave = parseCollectionInput(time.collections.find((c) => c.key === "leave"));
    assert.ok(timesheet.ok && leave.ok);
    if (!timesheet.ok || !leave.ok) return;
    const stage = (c: typeof leave.value, v: string) => c.fields.find((f) => f.key === c.stageField)!.options!.find((o) => o.value === v)!;
    for (const c of [timesheet.value, leave.value]) {
        assert.equal(stage(c, "approved").locked, true);
        assert.equal(stage(c, "approved").requiresApproval, true);
    }
    assert.equal(stage(leave.value, "declined").requiresApproval, true);
    for (const day of ["mon", "tue", "wed", "thu", "fri", "sat", "sun", "hours"]) assert.equal(timesheet.value.fields.find((f) => f.key === day)?.type, "number", day);
    assert.deepEqual(timesheet.value.fields.find((f) => f.key === "hours")?.compute, { op: "sum", fields: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] });
    assert.ok(!leave.value.fields.some((f) => /diagnos|illness|medical|health/i.test(f.key)), "leave must not invite health details");
    assert.equal(time.requires, undefined);
});

test("vendors pack: notice and cancel-by dates are calculated; paying, signing and ending need a person", async () => {
    const vendors = (await import("../../src/content/packs/vendors.json")).default;
    const sub = parseCollectionInput(vendors.collections.find((c) => c.key === "subscription"));
    const contract = parseCollectionInput(vendors.collections.find((c) => c.key === "contract"));
    assert.ok(sub.ok && contract.ok, sub.ok ? (contract.ok ? "" : contract.error) : sub.error);
    if (!sub.ok || !contract.ok) return;
    assert.deepEqual(sub.value.fields.find((f) => f.key === "cancel_by")?.compute, { op: "date_minus_days", date: "renewal_date", days: "notice_days" });
    assert.deepEqual(contract.value.fields.find((f) => f.key === "notice_date")?.compute, { op: "date_minus_days", date: "end_date", days: "notice_days" });
    const gated = (c: typeof sub.value) => c.fields.find((f) => f.key === c.stageField)!.options!.filter((o) => o.requiresApproval).map((o) => o.value);
    assert.deepEqual(gated(sub.value), ["active", "cancelled"]);
    assert.deepEqual(gated(contract.value), ["out_for_signature", "signed", "terminated"]);
    assert.ok(!sub.value.fields.some((f) => /card|iban|account_number/i.test(f.key)), "never store payment details");
});

test("support pack: due date is calculated from the promise; declining and planning need a person", async () => {
    const support = (await import("../../src/content/packs/support.json")).default;
    assert.deepEqual(support.requires, ["crm"]);
    const request = parseCollectionInput(support.collections.find((c) => c.key === "request"));
    const feedback = parseCollectionInput(support.collections.find((c) => c.key === "feedback"));
    assert.ok(request.ok && feedback.ok, request.ok ? (feedback.ok ? "" : feedback.error) : request.error);
    if (!request.ok || !feedback.ok) return;
    assert.deepEqual(request.value.fields.find((f) => f.key === "due_date")?.compute, { op: "date_plus_days", date: "received_date", days: "response_days" });
    const gated = (c: typeof request.value) => c.fields.find((f) => f.key === c.stageField)!.options!.filter((o) => o.requiresApproval).map((o) => o.value);
    assert.deepEqual(gated(request.value), ["declined"]);
    assert.deepEqual(gated(feedback.value), ["planned", "declined"]);
});

test("people pack: probation end and warranty are calculated; leaving needs a person and locks; no sensitive fields", async () => {
    const people = (await import("../../src/content/packs/people.json")).default;
    const employee = parseCollectionInput(people.collections.find((c) => c.key === "employee"));
    const equipment = parseCollectionInput(people.collections.find((c) => c.key === "equipment"));
    assert.ok(employee.ok && equipment.ok, employee.ok ? (equipment.ok ? "" : equipment.error) : employee.error);
    if (!employee.ok || !equipment.ok) return;
    assert.deepEqual(employee.value.fields.find((f) => f.key === "probation_end")?.compute, { op: "date_plus_days", date: "start_date", days: "probation_days" });
    assert.deepEqual(equipment.value.fields.find((f) => f.key === "warranty_until")?.compute, { op: "date_plus_days", date: "purchase_date", days: "warranty_days" });
    const left = employee.value.fields.find((f) => f.key === "status")!.options!.find((o) => o.value === "left")!;
    assert.ok(left.requiresApproval && left.locked && left.terminal);
    assert.ok(!employee.value.fields.some((f) => /salary|iban|passport|ssn|national_id|health|diagnos/i.test(f.key)), "no sensitive fields");
});

test("every pack has an area, example requests for agents, and at least one approval gate", async () => {
    const { PACKS, packApprovals } = await import("../../src/lib/packs");
    for (const p of PACKS) {
        assert.ok(["sales", "product", "marketing", "finance", "people", "operations"].includes(p.area ?? ""), `${p.key}: area`);
        assert.ok((p.tryAsking?.length ?? 0) >= 2, `${p.key}: tryAsking`);
        assert.ok(packApprovals(p).length >= 1, `${p.key}: approvals`);
        assert.ok(!/invoiceai/i.test(JSON.stringify(p)), `${p.key}: no private product names`);
    }
});

test("hiring pack: offers, hires and rejections need a person; deletion date is calculated; no protected traits", async () => {
    const hiring = (await import("../../src/content/packs/hiring.json")).default;
    const candidate = parseCollectionInput(hiring.collections.find((c) => c.key === "candidate"));
    const opening = parseCollectionInput(hiring.collections.find((c) => c.key === "opening"));
    assert.ok(candidate.ok && opening.ok, candidate.ok ? (opening.ok ? "" : opening.error) : candidate.error);
    if (!candidate.ok || !opening.ok) return;
    const gated = candidate.value.fields.find((f) => f.key === "stage")!.options!.filter((o) => o.requiresApproval).map((o) => o.value);
    assert.deepEqual(gated, ["offer", "hired", "rejected"]);
    assert.deepEqual(candidate.value.fields.find((f) => f.key === "delete_by")?.compute, { op: "date_plus_days", date: "decision_date", days: "retention_days" });
    assert.ok(!candidate.value.fields.some((f) => /(^|_)(age|birth|gender|nationality|ethnic|religion|photo|health|marital)(_|$)/i.test(f.key)));
});

test("spend pack: approving and rejecting need a person; reimbursed and booked lock", async () => {
    const spend = (await import("../../src/content/packs/spend.json")).default;
    const expense = parseCollectionInput(spend.collections.find((c) => c.key === "expense"));
    const purchase = parseCollectionInput(spend.collections.find((c) => c.key === "purchase"));
    assert.ok(expense.ok && purchase.ok, expense.ok ? (purchase.ok ? "" : purchase.error) : expense.error);
    if (!expense.ok || !purchase.ok) return;
    const opts = expense.value.fields.find((f) => f.key === "status")!.options!;
    assert.deepEqual(opts.filter((o) => o.requiresApproval).map((o) => o.value), ["approved", "rejected"]);
    assert.deepEqual(opts.filter((o) => o.locked).map((o) => o.value), ["reimbursed", "booked"]);
    assert.ok(!expense.value.fields.some((f) => /card_number|iban|account_number/i.test(f.key)));
});

async function packCollection(pack: string, key: string) {
    const manifest = (await import("../../src/lib/packs")).packByKey(pack)!;
    const parsed = parseCollectionInput(manifest.collections.find((c) => c.key === key));
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
}
const gates = (c: { fields: { key: string; options?: { value: string; requiresApproval?: boolean; locked?: boolean }[] }[] }, stage = "status") =>
    c.fields.find((f) => f.key === stage)!.options!.filter((o) => o.requiresApproval).map((o) => o.value);

test("privacy pack: deadlines are calculated; answers, refusals and breach decisions need a person; no ID documents", async () => {
    const register = await packCollection("privacy", "processing");
    const request = await packCollection("privacy", "data_request");
    const breach = await packCollection("privacy", "breach");
    assert.deepEqual(request.fields.find((f) => f.key === "due_date")!.compute, { op: "date_plus_days", date: "received_date", days: "response_days" });
    assert.deepEqual(breach.fields.find((f) => f.key === "notify_by")!.compute, { op: "date_plus_days", date: "discovered_date", days: "notify_days" });
    assert.deepEqual(gates(request), ["ready", "refused"]);
    assert.deepEqual(gates(breach), ["decided", "closed"]);
    assert.deepEqual(gates(register), ["approved", "retired"]);
    assert.ok(register.fields.some((f) => f.key === "retention") && register.fields.some((f) => f.key === "retention_days"), "the register carries retention rules");
    assert.equal(register.fields.find((f) => f.key === "systems")!.target, "subscription");
    for (const c of [request, breach]) assert.ok(!c.fields.some((f) => /passport|id_document|national_id|ssn|id_copy/i.test(f.key)), `${c.key}: never store ID documents`);
});

test("security pack: closing incidents, signing off reviews, accepting risks and approving policies need a person", async () => {
    assert.deepEqual(gates(await packCollection("security", "incident")), ["closed"]);
    assert.deepEqual(gates(await packCollection("security", "access_review")), ["signed_off"]);
    assert.deepEqual(gates(await packCollection("security", "risk")), ["accepted"]);
    const policy = await packCollection("security", "policy");
    assert.deepEqual(gates(policy), ["approved", "retired"]);
    assert.equal(policy.fields.find((f) => f.key === "next_review")!.compute?.op, "date_plus_days");
    const incident = await packCollection("security", "incident");
    assert.ok(!incident.fields.some((f) => /password|secret_value|api_key/i.test(f.key)), "never store the leaked secret itself");
});

test("content pack: only a person approves; published locks", async () => {
    const piece = await packCollection("content", "content_piece");
    assert.deepEqual(gates(piece), ["approved"]);
    assert.deepEqual(piece.fields.find((f) => f.key === "status")!.options!.filter((o) => o.locked).map((o) => o.value), ["published"]);
});

test("fields can be tied to stages: forms show them only there, and a removed stage drops the hint instead of blocking", async () => {
    const { fieldShown } = await import("../../src/lib/record-schema");
    const base = { key: "deal", name: "Deal", fields: [
        { key: "name", label: "Name", type: "text", required: true },
        { key: "stage", label: "Stage", type: "stage", options: [{ value: "open", label: "Open" }, { value: "lost", label: "Lost", terminal: true }] },
        { key: "lost_reason", label: "Lost reason", type: "text", showWhen: { field: "stage", in: ["lost", "gone"] } },
    ] };
    const parsed = parseCollectionInput(base);
    assert.ok(parsed.ok);
    const reason = parsed.value.fields.find((f) => f.key === "lost_reason")!;
    assert.deepEqual(reason.showWhen, { field: "stage", in: ["lost"] });
    assert.equal(fieldShown(reason, { stage: "open" }), false);
    assert.equal(fieldShown(reason, { stage: "lost" }), true);
    assert.equal(fieldShown(reason, { stage: "open", lost_reason: "Price" }), true, "a filled field always shows");
    const noStage = parseCollectionInput({ ...base, fields: [base.fields[0], { ...base.fields[2], showWhen: { field: "stage", in: ["lost"] } }] });
    assert.ok(noStage.ok);
    assert.equal(noStage.value.fields.find((f) => f.key === "lost_reason")!.showWhen, undefined);
    assert.equal(parseCollectionInput({ ...base, fields: [base.fields[0], { ...base.fields[2], showWhen: { field: "stage" } }] }).ok, false);
});

test("every pack's stage hints survive parsing, and pack search finds packs by the words people use", async () => {
    const { PACKS } = await import("../../src/lib/packs");
    const { searchPacks } = await import("../../src/components/collections/pack-browser");
    for (const p of PACKS) {
        assert.ok(p.tagline && p.tagline.length <= 60, `${p.key}: tagline`);
        for (const c of p.collections) {
            const want = ((c.fields ?? []) as { showWhen?: unknown }[]).filter((f) => f.showWhen).length;
            const parsed = parseCollectionInput(c);
            assert.ok(parsed.ok, `${p.key}.${String(c.key)}`);
            assert.equal(parsed.value.fields.filter((f) => f.showWhen).length, want, `${p.key}.${String(c.key)} showWhen`);
        }
    }
    const cards = PACKS.map((p) => ({ key: p.key, name: p.name, tagline: p.tagline ?? "", description: p.description, keywords: p.keywords ?? [], area: p.area ?? "", tryAsking: [], approvals: [], firstCollection: null, version: p.version, installedVersion: null, collectionNames: p.collections.map((c) => String(c.pluralName ?? c.name)), collections: [], views: [], alsoInstalls: [], requiredBy: [] }));
    assert.equal(searchPacks(cards, "gdpr")[0].key, "privacy");
    assert.equal(searchPacks(cards, "pto")[0].key, "time");
    assert.equal(searchPacks(cards, "receipts")[0].key, "spend");
    assert.equal(searchPacks(cards, "ats")[0].key, "hiring");
    assert.equal(searchPacks(cards, "roadmap")[0].key, "product");
    assert.equal(searchPacks(cards, "pipeline")[0].key, "crm");
    assert.deepEqual(searchPacks(cards, "zzzz"), []);
    assert.equal(searchPacks(cards, "").length, PACKS.length);
});
