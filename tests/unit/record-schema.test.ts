import { test } from "node:test";
import assert from "node:assert/strict";
import {
    COLLECTION_MAX_FIELDS,
    deriveColumns,
    describeFields,
    parseCollectionInput,
    parseFieldValue,
    planSchemaChange,
    recordSummaryText,
    relationTargets,
    stageOption,
    validateRecordData,
    sameJson,
    type FieldDef,
} from "../../src/lib/record-schema";

const ID = "11111111-2222-4333-8444-555555555555";
const ID2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function deal() {
    const parsed = parseCollectionInput({
        name: "Deal",
        fields: [
            { label: "Name", type: "text", required: true },
            { key: "customer", label: "Customer", type: "customer", required: true, scopes: true },
            { key: "stage", label: "Stage", type: "stage", options: [
                { value: "lead", label: "Lead" }, { value: "proposal", label: "Proposal" },
                { value: "won", label: "Won", terminal: true, requiresApproval: true }, { value: "lost", label: "Lost", terminal: true },
            ] },
            { key: "value", label: "Value", type: "currency", currency: "EUR" },
            { key: "close_date", label: "Close date", type: "date" },
            { key: "tags", label: "Tags", type: "multiselect", options: ["Hot", "Cold"] },
            { key: "contacts", label: "Contacts", type: "record", target: "contact", multiple: true },
            { key: "owner_person", label: "Owner", type: "person" },
        ],
    });
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
    return parsed.value;
}

test("parseCollectionInput derives key, plural, title and stage fields", () => {
    const c = deal();
    assert.equal(c.key, "deal");
    assert.equal(c.pluralName, "Deals");
    assert.equal(c.titleField, "name");
    assert.equal(c.stageField, "stage");
    assert.equal(c.scopeType, "company");
    assert.deepEqual(c.fields.find((f) => f.key === "tags")?.options?.map((o) => o.value), ["hot", "cold"]);
    assert.equal(c.fields.find((f) => f.key === "stage")?.options?.[2].requiresApproval, true);
});

test("parseCollectionInput refuses bad definitions", () => {
    const base = { name: "Thing", fields: [{ label: "Name", type: "text" }] };
    assert.equal(parseCollectionInput({ ...base, key: "Bad Key" }).ok, false);
    assert.equal(parseCollectionInput({ ...base, fields: [] }).ok, false);
    assert.equal(parseCollectionInput({ ...base, fields: [{ label: "X", type: "nope" }] }).ok, false);
    assert.equal(parseCollectionInput({ ...base, fields: [{ label: "S", type: "select" }] }).ok, false, "select without options");
    assert.equal(parseCollectionInput({ ...base, fields: [{ label: "R", type: "record" }] }).ok, false, "record without target");
    assert.equal(parseCollectionInput({ ...base, fields: [{ label: "N", type: "number" }] }).ok, false, "no text title field");
    assert.equal(parseCollectionInput({ ...base, fields: [{ label: "Name", type: "text" }, { key: "name", label: "Again", type: "text" }] }).ok, false);
    assert.equal(parseCollectionInput({ ...base, fields: [{ label: "Name", type: "text" }, { key: "owner", label: "Owner", type: "text" }] }).ok, false, "reserved key");
    assert.equal(parseCollectionInput({ ...base, scopeType: "customer" }).ok, false, "customer scope needs scopeId");
    const many = Array.from({ length: COLLECTION_MAX_FIELDS + 1 }, (_, i) => ({ label: `F${i}`, type: "text" }));
    assert.equal(parseCollectionInput({ ...base, fields: many }).ok, false);
});

test("parseFieldValue normalizes every type", () => {
    const f = (type: FieldDef["type"], extra: Partial<FieldDef> = {}): FieldDef => ({ key: "x", label: "X", type, ...extra });
    assert.deepEqual(parseFieldValue(f("currency", { currency: "EUR" }), 1200), { ok: true, value: { amount: 1200, currency: "EUR" } });
    assert.deepEqual(parseFieldValue(f("currency"), { amount: "50", currency: "usd" }), { ok: true, value: { amount: 50, currency: "USD" } });
    assert.deepEqual(parseFieldValue(f("number"), "42"), { ok: true, value: 42 });
    assert.deepEqual(parseFieldValue(f("percent"), "40%"), { ok: true, value: 40 });
    assert.equal(parseFieldValue(f("number"), "abc").ok, false);
    assert.deepEqual(parseFieldValue(f("date"), "2027-01-31T10:00:00Z"), { ok: true, value: "2027-01-31" });
    assert.equal(parseFieldValue(f("date"), "31/01/2027").ok, false);
    assert.deepEqual(parseFieldValue(f("boolean"), "yes"), { ok: true, value: true });
    assert.deepEqual(parseFieldValue(f("email"), " Ana@Example.com "), { ok: true, value: "ana@example.com" });
    assert.equal(parseFieldValue(f("email"), "nope").ok, false);
    assert.deepEqual(parseFieldValue(f("url"), "example.com/a"), { ok: true, value: "https://example.com/a" });
    assert.equal(parseFieldValue(f("url"), "javascript:alert(1)").ok, false);
    assert.deepEqual(parseFieldValue(f("select", { options: [{ value: "hot", label: "Hot lead" }] }), "hot lead"), { ok: true, value: "hot" });
    assert.equal(parseFieldValue(f("select", { options: [{ value: "hot", label: "Hot" }] }), "cold").ok, false);
    assert.deepEqual(parseFieldValue(f("multiselect", { options: [{ value: "a", label: "A" }, { value: "b", label: "B" }], multiple: true }), "A, b, a"), { ok: true, value: ["a", "b"] });
    assert.deepEqual(parseFieldValue(f("person"), { type: "agent", id: ID }), { ok: true, value: { type: "agent", id: ID } });
    assert.equal(parseFieldValue(f("person"), ID).ok, false);
    assert.deepEqual(parseFieldValue(f("record", { target: "c", multiple: true }), [ID, ID, ID2]), { ok: true, value: [ID, ID2] });
    assert.equal(parseFieldValue(f("customer"), "acme").ok, false);
    assert.deepEqual(parseFieldValue(f("text"), "a\nb"), { ok: true, value: "a b" });
    assert.deepEqual(parseFieldValue(f("text"), ""), { ok: true, value: null });
});

test("validateRecordData: create checks required and unknown keys", () => {
    const c = deal();
    const missing = validateRecordData(c.fields, { name: "Acme retainer" }, { mode: "create" });
    assert.equal(missing.ok, false);
    assert.match(missing.ok ? "" : missing.errors.join(" "), /customer is required/);
    const unknown = validateRecordData(c.fields, { name: "A", customer: ID, budget: 5 }, { mode: "create" });
    assert.equal(unknown.ok, false);
    assert.match(unknown.ok ? "" : unknown.errors[0], /Unknown field budget in|Unknown field budget; fields are: name, customer/);
    const good = validateRecordData(c.fields, { name: "A", customer: ID, stage: "Lead", value: 5000 }, { mode: "create" });
    assert.ok(good.ok);
    assert.deepEqual(good.ok && good.data, { name: "A", customer: ID, stage: "lead", value: { amount: 5000, currency: "EUR" } });
});

test("validateRecordData: patch merges, reports changed keys, clears with null", () => {
    const c = deal();
    const current = { name: "A", customer: ID, stage: "lead", close_date: "2027-01-01" };
    const r = validateRecordData(c.fields, { stage: "proposal", close_date: null, name: "A" }, { mode: "patch", current });
    assert.ok(r.ok);
    assert.deepEqual(r.ok && r.data, { name: "A", customer: ID, stage: "proposal" });
    assert.deepEqual(r.ok && r.changedKeys, ["stage", "close_date"]);
    const clearRequired = validateRecordData(c.fields, { customer: null }, { mode: "patch", current });
    assert.equal(clearRequired.ok, false);
});

test("validateRecordData: repeating a gated-stage call after approval only changes the stage", () => {
    // First call saved close_date and held the stage back; the repeat carries
    // the same values, so only the stage counts as changed (no false conflict).
    const c = deal();
    const afterFirst = { name: "A", customer: ID, stage: "negotiation", close_date: "2027-02-01" };
    const repeat = validateRecordData(c.fields, { stage: "won", close_date: "2027-02-01" }, { mode: "patch", current: afterFirst });
    assert.ok(repeat.ok);
    assert.deepEqual(repeat.ok && repeat.changedKeys, ["stage"]);
});

test("validateRecordData refuses hidden fields and oversized records", () => {
    const fields: FieldDef[] = [{ key: "name", label: "Name", type: "text" }, { key: "old", label: "Old", type: "text", hidden: true }, { key: "body", label: "Body", type: "longtext" }];
    assert.equal(validateRecordData(fields, { old: "x" }, { mode: "create" }).ok, false);
    const big = "x".repeat(9_000);
    assert.equal(validateRecordData(fields, { body: big, name: big.slice(0, 900) }, { mode: "create" }).ok, true);
    const fields2: FieldDef[] = [...fields, { key: "body2", label: "Body2", type: "longtext" }];
    assert.equal(validateRecordData(fields2, { body: big, body2: big }, { mode: "create" }).ok, false);
});

test("planSchemaChange: removed fields become hidden, unsafe type changes refused, removed options reported", () => {
    const before: FieldDef[] = [
        { key: "name", label: "Name", type: "text" },
        { key: "source", label: "Source", type: "select", options: [{ value: "event", label: "Event" }, { value: "web", label: "Web" }] },
        { key: "amount", label: "Amount", type: "number" },
    ];
    const plan = planSchemaChange(before, [
        { key: "name", label: "Name", type: "longtext" },
        { key: "source", label: "Source", type: "select", options: [{ value: "web", label: "Web" }] },
    ]);
    assert.ok(plan.ok);
    assert.equal(plan.ok && plan.value.fields.find((f) => f.key === "amount")?.hidden, true);
    assert.deepEqual(plan.ok && plan.value.removedOptions, [{ field: "source", option: "event" }]);
    assert.equal(plan.ok && plan.value.changed, true);

    const bad = planSchemaChange(before, [{ key: "amount", label: "Amount", type: "boolean" }]);
    assert.equal(bad.ok, false);
    const same = planSchemaChange(before, before);
    assert.equal(same.ok && same.value.changed, false);
});

test("deriveColumns, stageOption, relationTargets", () => {
    const c = deal();
    const data = { name: "Acme retainer", customer: ID, stage: "won", contacts: [ID2] };
    assert.deepEqual(deriveColumns(c, data), { title: "Acme retainer", stage: "won", customerId: ID, projectId: null });
    assert.equal(stageOption(c, "won")?.requiresApproval, true);
    assert.equal(stageOption(c, "lead")?.requiresApproval, undefined);
    assert.deepEqual(relationTargets(c.fields, data), [
        { field: "customer", targetType: "customer", ids: [ID] },
        { field: "contacts", targetType: "record", ids: [ID2] },
    ]);
    assert.match(describeFields(c.fields), /won \[needs approval\] \[end\]/);
});

test("schema and value comparisons ignore jsonb key order", () => {
    const c = deal();
    // What Postgres hands back: same content, keys reordered.
    const reordered = JSON.parse(JSON.stringify(c.fields)).map((f: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(f).sort(([a], [b]) => a.length - b.length || a.localeCompare(b))));
    const plan = planSchemaChange(reordered, c.fields);
    assert.ok(plan.ok);
    assert.equal(plan.ok && plan.value.changed, false);
    assert.equal(sameJson({ type: "agent", id: "x" }, { id: "x", type: "agent" }), true);
    assert.equal(sameJson({ a: [1, 2] }, { a: [2, 1] }), false);
});

test("url fields take web links and Storage file links, nothing else", () => {
    const c = parseCollectionInput({ name: "Doc", fields: [{ key: "name", label: "Name", type: "text" }, { key: "link", label: "Link", type: "url" }] });
    assert.ok(c.ok);
    if (!c.ok) return;
    const id = "3F2B8C1E-5D4A-4B7E-9C1F-2A3B4C5D6E7F";
    const check = (link: string) => validateRecordData(c.value.fields, { name: "a", link }, { mode: "create" });
    const file = check(`emperor://artifact/${id}`);
    assert.ok(file.ok);
    assert.equal(file.ok && file.data.link, `emperor://artifact/${id.toLowerCase()}`);
    assert.equal(check("https://pay.example.com/i/1").ok, true);
    assert.equal(check("javascript:alert(1)").ok, false);
    assert.equal(check("emperor://task/x").ok, false);
});

test("computed fields: a notice date and a total are calculated on every save and cannot be written", () => {
    const parsed = parseCollectionInput({ name: "Contract", fields: [
        { key: "name", label: "Name", type: "text" },
        { key: "end_date", label: "End", type: "date" },
        { key: "notice_days", label: "Notice", type: "number" },
        { key: "notice_date", label: "Notice by", type: "date", compute: { op: "date_minus_days", date: "end_date", days: "notice_days" } },
        { key: "aa", label: "A", type: "number" },
        { key: "bb", label: "B", type: "number" },
        { key: "total", label: "Total", type: "number", compute: { op: "sum", fields: ["aa", "bb"] } },
    ] });
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
    if (!parsed.ok) return;
    const fields = parsed.value.fields;
    const created = validateRecordData(fields, { name: "Office lease", end_date: "2027-03-31", notice_days: 90, aa: 1.25, bb: 2 }, { mode: "create" });
    assert.ok(created.ok);
    if (!created.ok) return;
    assert.equal(created.data.notice_date, "2026-12-31");
    assert.equal(created.data.total, 3.25);
    assert.ok(created.changedKeys.includes("notice_date"));

    const moved = validateRecordData(fields, { end_date: "2027-06-30" }, { mode: "patch", current: created.data });
    assert.ok(moved.ok);
    if (moved.ok) assert.equal(moved.data.notice_date, "2027-04-01");

    const cleared = validateRecordData(fields, { notice_days: null }, { mode: "patch", current: created.data });
    assert.ok(cleared.ok);
    if (cleared.ok) assert.equal(cleared.data.notice_date, undefined);

    const written = validateRecordData(fields, { notice_date: "2026-01-01" }, { mode: "patch", current: created.data });
    assert.equal(written.ok, false);
    if (!written.ok) assert.match(written.errors[0], /calculated by Emperor \(end_date minus notice_days days\)/);
    // Sending back the value it already has is harmless (forms echo it).
    assert.ok(validateRecordData(fields, { notice_date: "2026-12-31", name: "Lease" }, { mode: "patch", current: created.data }).ok);
});

test("computed fields: inputs must exist, have the right type, and not be computed", () => {
    const base = [{ key: "name", label: "Name", type: "text" }, { key: "dd", label: "D", type: "date" }, { key: "nn", label: "N", type: "number" }];
    const bad = (compute: unknown, type = "date") => parseCollectionInput({ name: "Example", fields: [...base, { key: "cc", label: "C", type, compute }] });
    assert.equal(bad({ op: "date_minus_days", date: "nope", days: "nn" }).ok, false);
    assert.equal(bad({ op: "date_minus_days", date: "nn", days: "dd" }).ok, false);
    assert.equal(bad({ op: "sum", fields: ["nn", "dd"] }, "number").ok, false);
    assert.equal(bad({ op: "sum", fields: ["nn", "nn"] }, "date").ok, false);
    assert.equal(bad({ op: "multiply", fields: ["nn", "nn"] }, "number").ok, false);
    assert.equal(bad({ op: "date_plus_days", date: "dd", days: "nn" }).ok, true);
});

test("recordSummaryText reads as labels and values, without title, ids, hidden or empty fields", () => {
    const fields: FieldDef[] = [
        { key: "name", label: "Name", type: "text" },
        { key: "stage", label: "Stage", type: "stage", options: [{ value: "in_review", label: "In review" }] },
        { key: "value", label: "Value", type: "currency", currency: "EUR" },
        { key: "customer", label: "Client", type: "customer" },
        { key: "secret", label: "Secret", type: "text", hidden: true },
        { key: "notes", label: "Notes", type: "longtext" },
        { key: "call", label: "Next call", type: "datetime" },
    ];
    const data = { name: "Acme", stage: "in_review", value: { amount: 4500, currency: "EUR" }, customer: ID, secret: "x", notes: "", call: "2026-12-23T10:30:00.000Z" };
    assert.equal(recordSummaryText({ fields, titleField: "name" }, data), "Stage: In review · Value: 4500 EUR · Next call: 2026-12-23 10:30");
    assert.equal(recordSummaryText({ fields, titleField: "name" }, { name: "Acme" }), "");
});
