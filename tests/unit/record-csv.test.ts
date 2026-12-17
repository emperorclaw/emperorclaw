import { test } from "node:test";
import assert from "node:assert/strict";
import { csvCell, guessMapping, parseCsv, prepareImport, recordsToCsv } from "../../src/lib/record-csv";
import type { FieldDef } from "../../src/lib/record-schema";

const fields: FieldDef[] = [
    { key: "name", label: "Name", type: "text", required: true },
    { key: "stage", label: "Stage", type: "stage", options: [{ value: "lead", label: "Lead" }, { value: "won", label: "Won" }] },
    { key: "value", label: "Deal value", type: "currency", currency: "EUR" },
    { key: "close_date", label: "Close date", type: "date" },
];

test("parseCsv handles quotes, newlines in cells, semicolons and BOM", () => {
    assert.deepEqual(parseCsv("﻿a,b\r\n\"x, y\",\"he said \"\"hi\"\"\"\n\"multi\nline\",2\n\n"), [["a", "b"], ["x, y", "he said \"hi\""], ["multi\nline", "2"]]);
    assert.deepEqual(parseCsv("a;b\n1;2"), [["a", "b"], ["1", "2"]]);
});

test("csvCell neutralizes formulas and quotes when needed", () => {
    assert.equal(csvCell("=SUM(A1)"), "'=SUM(A1)");
    assert.equal(csvCell("a,b"), "\"a,b\"");
    assert.equal(csvCell("plain"), "plain");
});

test("guessMapping matches keys and labels, ignores unknown columns", () => {
    assert.deepEqual(guessMapping(fields, ["Name", "deal value", "Close_Date", "Notes"]), ["name", "value", "close_date", null]);
});

test("prepareImport validates each row", () => {
    const rows = [["Acme", "Lead", "1200", "2027-01-31"], ["", "won", "x", ""]];
    const out = prepareImport(fields, rows, ["name", "stage", "value", "close_date"]);
    assert.equal(out[0].ok, true);
    assert.deepEqual(out[0].data, { name: "Acme", stage: "lead", value: { amount: 1200, currency: "EUR" }, close_date: "2027-01-31" });
    assert.equal(out[1].ok, false);
    assert.ok(out[1].errors?.some((e) => /name is required/.test(e)));
});

test("recordsToCsv writes labels and readable values", () => {
    const csv = recordsToCsv(fields, [{ data: { name: "Acme", stage: "won", value: { amount: 5, currency: "EUR" } }, owner: "Ana", updatedAt: "2026-12-17" }]);
    assert.equal(csv, "﻿Name,Stage,Deal value,Close date,Owner,Updated\r\nAcme,Won,5 EUR,,Ana,2026-12-17\r\n");
});
