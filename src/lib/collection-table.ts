/**
 * The collection table's columns and its sort: which columns show, which can
 * be sorted, what a click on a header does next, and the sort remembered per
 * collection in this browser. Shared by the page (which sorts every record on
 * the server) and the table's headers.
 */
import type { FieldDef } from "@/lib/record-schema";

export type TableSort = { field: string; dir: "asc" | "desc" };

export const OWNER_COLUMN = "owner";
const MAX_COLUMNS = 7;

export function tableColumns(fields: readonly FieldDef[]): FieldDef[] {
    return fields.filter((f) => !f.hidden && f.type !== "longtext").slice(0, MAX_COLUMNS);
}

/** A field that holds several values has no single place in an order. */
export function isSortable(field: FieldDef): boolean {
    return field.type !== "multiselect" && !field.multiple;
}

/** The sort if it names a column this table shows and can sort, else null. */
export function validSort(fields: readonly FieldDef[], field: unknown, dir: unknown): TableSort | null {
    if (typeof field !== "string" || (dir !== "asc" && dir !== "desc")) return null;
    const column = tableColumns(fields).find((f) => f.key === field);
    return (column ? isSortable(column) : field === OWNER_COLUMN) ? { field, dir } : null;
}

/** A header click: ascending, then descending, then back to the default order (null). */
export function nextSort(current: TableSort | null, field: string): TableSort | null {
    if (current?.field !== field) return { field, dir: "asc" };
    return current.dir === "asc" ? { field, dir: "desc" } : null;
}

export function sortStorageKey(collectionKey: string): string {
    return `collection-sort:${collectionKey}`;
}

/** The remembered sort, or null. One that is corrupt or names a column that is gone is forgotten. */
export function readStoredSort(collectionKey: string, fields: readonly FieldDef[]): TableSort | null {
    try {
        const raw = window.localStorage.getItem(sortStorageKey(collectionKey));
        if (raw === null) return null;
        let saved: { field?: unknown; dir?: unknown } | null = null;
        try { saved = JSON.parse(raw); } catch { /* corrupt: forgotten below */ }
        const sort = validSort(fields, saved?.field, saved?.dir);
        if (!sort) window.localStorage.removeItem(sortStorageKey(collectionKey));
        return sort;
    } catch {
        return null; // Storage is blocked: the table opens in its default order.
    }
}

export function storeSort(collectionKey: string, sort: TableSort | null): void {
    try {
        if (sort) window.localStorage.setItem(sortStorageKey(collectionKey), JSON.stringify(sort));
        else window.localStorage.removeItem(sortStorageKey(collectionKey));
    } catch { /* private mode: the sort lasts as long as the page */ }
}
