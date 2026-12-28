import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { isSortable, nextSort, readStoredSort, sortStorageKey, storeSort, tableColumns, validSort } from "../../src/lib/collection-table";
import type { FieldDef } from "../../src/lib/record-schema";

const fields: FieldDef[] = [
    { key: "name", label: "Name", type: "text" },
    { key: "total", label: "Total", type: "currency" },
    { key: "tags", label: "Tags", type: "multiselect" },
    { key: "people", label: "People", type: "person", multiple: true },
    { key: "notes", label: "Notes", type: "longtext" },
    { key: "old", label: "Old", type: "text", hidden: true },
];

function setStorage(storage: unknown) {
    (globalThis as { window?: unknown }).window = { get localStorage() { if (storage instanceof Error) throw storage; return storage; } };
}
function memory(initial: Record<string, string> = {}) {
    const data = new Map(Object.entries(initial));
    return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
}
afterEach(() => { delete (globalThis as { window?: unknown }).window; });

test("a header goes ascending, descending, back to the default; another column starts over", () => {
    const asc = nextSort(null, "total");
    assert.deepEqual(asc, { field: "total", dir: "asc" });
    const desc = nextSort(asc, "total");
    assert.deepEqual(desc, { field: "total", dir: "desc" });
    assert.equal(nextSort(desc, "total"), null);
    assert.deepEqual(nextSort(desc, "name"), { field: "name", dir: "asc" });
});

test("only shown columns with one value per record sort, and the owner", () => {
    assert.deepEqual(tableColumns(fields).map((f) => [f.key, isSortable(f)]), [["name", true], ["total", true], ["tags", false], ["people", false]]);
    assert.ok(validSort(fields, "owner", "asc"));
    for (const [field, dir] of [["tags", "asc"], ["notes", "asc"], ["old", "asc"], ["gone", "asc"], ["name", "up"], [undefined, undefined]]) assert.equal(validSort(fields, field, dir), null);
});

test("the sort is remembered per collection, and the default order clears it", () => {
    const storage = memory();
    setStorage(storage);
    storeSort("bill", { field: "total", dir: "desc" });
    assert.deepEqual(readStoredSort("bill", fields), { field: "total", dir: "desc" });
    assert.equal(readStoredSort("invoice", fields), null);
    storeSort("bill", null);
    assert.equal(storage.data.size, 0);
});

test("a corrupt entry or a column that is gone is forgotten; blocked storage is harmless", () => {
    for (const raw of ["{not json", "null", "[]", "7", '{"field":"gone","dir":"asc"}', '{"field":"total"}']) {
        const storage = memory({ [sortStorageKey("bill")]: raw });
        setStorage(storage);
        assert.equal(readStoredSort("bill", fields), null, raw);
        assert.equal(storage.data.size, 0, raw);
    }
    setStorage(new Error("blocked"));
    assert.equal(readStoredSort("bill", fields), null);
    assert.doesNotThrow(() => storeSort("bill", { field: "name", dir: "asc" }));
});
