import { test } from "node:test";
import assert from "node:assert/strict";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { relativeDate, clampLimit, compileOrder, compileSummary, compileWhere, decodeCursor, encodeCursor, RecordQueryError, type QueryCollection } from "../../src/lib/record-query";

const dialect = new PgDialect();
const render = (s: SQL | undefined) => (s ? dialect.sqlToQuery(s) : { sql: "", params: [] as unknown[] });

const deal: QueryCollection = {
    key: "deal",
    titleField: "name",
    stageField: "stage",
    fields: [
        { key: "name", label: "Name", type: "text" },
        { key: "stage", label: "Stage", type: "stage", options: [{ value: "lead", label: "Lead" }, { value: "proposal", label: "Proposal" }] },
        { key: "value", label: "Value", type: "currency", currency: "EUR" },
        { key: "probability", label: "Probability", type: "percent" },
        { key: "close_date", label: "Close", type: "date" },
        { key: "tags", label: "Tags", type: "multiselect", multiple: true, options: [{ value: "hot", label: "Hot" }] },
        { key: "active", label: "Active", type: "boolean" },
        { key: "lead_owner", label: "Lead owner", type: "person" },
        { key: "secret_old", label: "Old", type: "text", hidden: true },
    ],
};

test("filters compile to parameterized SQL by type", () => {
    const q = render(compileWhere(deal, [
        { field: "stage", op: "in", value: ["Proposal", "lead"] },
        { field: "value", op: "gte", value: 5000 },
        { field: "close_date", op: "lte", value: "2027-01-31" },
    ]));
    assert.match(q.sql, /"records"\."stage" IN \(\$1, \$2\)/);
    assert.match(q.sql, /\("records"\."data_json"->\$3->>'amount'\)::numeric >= \$4/);
    assert.match(q.sql, /\("records"\."data_json"->>\$5\) <= \$6/);
    assert.deepEqual(q.params, ["proposal", "lead", "value", 5000, "close_date", "2027-01-31"]);
});

test("field keys and values never appear inline in SQL", () => {
    const evil = "x'); DROP TABLE records; --";
    const q = render(compileWhere(deal, [{ field: "name", op: "contains", value: evil }], evil));
    assert.ok(!q.sql.includes("DROP"));
    assert.ok(q.params.some((p) => String(p).includes("DROP")));
    assert.throws(() => compileWhere(deal, [{ field: "name'--", op: "eq", value: 1 }]), RecordQueryError);
});

test("unknown fields list the known ones; hidden fields are not offered", () => {
    assert.throws(() => compileWhere(deal, [{ field: "budget", op: "eq", value: 1 }]), (e: Error) => {
        assert.match(e.message, /^Unknown field budget in deal; fields are: name, stage, value/);
        assert.ok(!e.message.includes("secret_old"));
        return true;
    });
});

test("operators are checked against the field type", () => {
    assert.throws(() => compileWhere(deal, [{ field: "active", op: "gt", value: true }]), /does not apply to a boolean field/);
    assert.throws(() => compileWhere(deal, [{ field: "value", op: "eq", value: "lots" }]), /must be a number/);
    assert.throws(() => compileWhere(deal, [{ field: "lead_owner", op: "eq", value: "bob" }]), /must be an id/);
    assert.throws(() => compileWhere(deal, [{ field: "stage", op: "nope" as never, value: 1 }]), /op must be one of/);
});

test("list fields use jsonb containment; empty checks cover null, blank and []", () => {
    const q = render(compileWhere(deal, [{ field: "tags", op: "in", value: ["Hot"] }, { field: "probability", op: "empty" }]));
    assert.match(q.sql, /\?\| ARRAY\[\$2\]::text\[\]/);
    assert.deepEqual(q.params[1], "hot");
    assert.match(q.sql, /IN \('null'::jsonb, '""'::jsonb, '\[\]'::jsonb\)/);
});

test("pseudo-fields: owner, created_at", () => {
    const q = render(compileWhere(deal, [
        { field: "owner", op: "eq", value: { type: "agent", id: "11111111-2222-4333-8444-555555555555" } },
        { field: "created_at", op: "gte", value: "2026-12-01" },
    ]));
    assert.match(q.sql, /"records"\."owner_id" = \$1/);
    assert.match(q.sql, /"records"\."created_at" >= \$2::timestamp/);
});

test("search and order", () => {
    const q = render(compileWhere(deal, [], "acme_100%"));
    assert.ok(q.params.includes("%acme\\_100\\%%"));
    const o = render(compileOrder(deal, [{ field: "close_date", dir: "asc" }]));
    assert.match(o.sql, /\("records"\."data_json"->>\$1\) ASC NULLS LAST, "records"\."updated_at" DESC, "records"\."id" ASC/);
    assert.throws(() => compileOrder(deal, [{ field: "tags" }]), /cannot be sorted/);
});

test("sort by type: options in their defined order, text without case, money by amount, empty last", () => {
    const stage = render(compileOrder(deal, [{ field: "stage", dir: "desc" }]));
    assert.match(stage.sql, /^\(\$1::jsonb->>"records"\."stage"::text\)::int DESC NULLS LAST, /);
    assert.deepEqual(JSON.parse(String(stage.params[0])), { lead: 0, proposal: 1 });
    assert.match(render(compileOrder(deal, [{ field: "name" }])).sql, /^lower\(NULLIF\("records"\."title", ''\)\) ASC NULLS LAST, /);
    assert.match(render(compileOrder(deal, [{ field: "value" }])).sql, /->>'amount'\)::numeric ASC NULLS LAST/);
    const id = "11111111-2222-4333-8444-555555555555";
    const person = render(compileOrder(deal, [{ field: "lead_owner" }], { lead_owner: { [id]: 0 } }));
    assert.deepEqual(JSON.parse(String(person.params[0])), { [id]: 0 });
});

test("search covers what people see: values, option labels and matched names, never field keys or hidden fields", () => {
    const params = (search: string, matches = {}) => render(compileWhere(deal, [], search, matches)).params;
    assert.ok(params("Propos").includes("proposal"), "a stage by its label");
    assert.ok(params("hot").includes("hot"), "a tag by its label");
    assert.ok(!params("acme").includes("secret_old"));
    assert.doesNotMatch(render(compileWhere(deal, [], "amount")).sql, /data_json"::text/);
    const id = "11111111-2222-4333-8444-555555555555";
    assert.ok(params("ada", { lead_owner: [id] }).includes(id));
    assert.match(render(compileWhere(deal, [], id)).sql, /data_json"::text ILIKE/, "a full id still finds the records holding it");
    assert.equal(compileWhere(deal, [], "   "), undefined);
});

test("summaries group money by currency and group dates by month", () => {
    const s = compileSummary(deal, "stage", [{ op: "count" }, { op: "sum", field: "value" }]);
    const q = render(s.select);
    assert.match(q.sql, /"records"\."stage"::text AS g, \("records"\."data_json"->\$1->>'currency'\) AS cur, count\(\*\)::int AS m0, sum\(/);
    assert.equal(render(s.groupBy).sql, "1, 2");
    assert.deepEqual(s.measures.map((m) => m.label), ["count", "sum_value"]);
    const byMonth = compileSummary(deal, "close_date:month", undefined);
    assert.match(render(byMonth.select).sql, /substring\(/);
    assert.equal(byMonth.groupIsMonth, true);
    assert.throws(() => compileSummary(deal, "name:week", undefined), /grain/);
    assert.throws(() => compileSummary(deal, undefined, [{ op: "sum", field: "name" }]), /needs a number or currency/);
    assert.equal(compileSummary(deal, undefined, undefined).groupBy, undefined);
});

test("cursor and limit", () => {
    assert.equal(decodeCursor(encodeCursor(150)), 150);
    assert.equal(decodeCursor(undefined), 0);
    assert.throws(() => decodeCursor("garbage"), RecordQueryError);
    assert.equal(clampLimit(5000), 200);
    assert.equal(clampLimit(undefined), 50);
});

test("relative dates in filters", () => {
    const now = new Date("2026-12-18T23:30:00Z");
    assert.equal(relativeDate("$today", now), "2026-12-18");
    assert.equal(relativeDate("$today-7", now), "2026-12-11");
    assert.equal(relativeDate("$today+14", now), "2027-01-01");
    const q = render(compileWhere(deal, [{ field: "close_date", op: "lt", value: "$today" }]));
    assert.match(String(q.params[1]), /^\d{4}-\d{2}-\d{2}$/);
});
