// Live record tables in views (typed-records, design §10). A table panel whose
// data carries `source` is filled in here every time the view is read, with
// the reader's own access (lib/records.ts): a restricted member sees only
// their customers' rows, an agent only its scope's. The result is an ordinary
// table, so clients that know nothing about collections still render it.

import type { ViewCaller } from "@/lib/views";
import type { RecordSource, TablePanelData, ViewPanelData } from "@/lib/view-spec";
import { displayValue, type FieldDef } from "@/lib/record-schema";
import { labelsForRelationValues, listRecords, removedCollectionKeys, summarizeRecords, type RecordCaller } from "@/lib/records";

type Panel = { type: string; data: ViewPanelData | null; hidden?: boolean };

function recordCallerOf(caller: ViewCaller): RecordCaller {
    return caller.kind === "agent" ? { ...caller, tokenId: null } : caller;
}

type Column = TablePanelData["columns"][number];

function columnFor(field: FieldDef | undefined, key: string, label: string): Column {
    const safeKey = key.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 40) || "col";
    if (field?.type === "currency") return { key: safeKey, label, align: "right", format: "currency", currency: field.currency };
    if (field?.type === "number") return { key: safeKey, label, align: "right", format: "number" };
    if (field?.type === "percent") return { key: safeKey, label, align: "right", format: "percent" };
    if (field?.type === "date" || field?.type === "datetime") return { key: safeKey, label, format: "date" };
    return { key: safeKey, label, format: "text" };
}

/** Table cells are plain text up to 500 chars, finite numbers, booleans or null. */
function cellOf(field: FieldDef | undefined, value: unknown, labels: Map<string, string>): string | number | boolean | null {
    if (value === null || value === undefined) return null;
    if (!field) return String(value).slice(0, 500);
    if (field.type === "currency") return typeof (value as { amount?: unknown }).amount === "number" ? (value as { amount: number }).amount : null;
    if (field.type === "number") return typeof value === "number" && Number.isFinite(value) ? value : null;
    if (field.type === "percent") return typeof value === "number" && Number.isFinite(value) ? value / 100 : null;
    if (field.type === "boolean") return Boolean(value);
    return displayValue(field, value, { ref: (id) => labels.get(id) ?? "", person: (p) => labels.get(p.id) ?? "" }).slice(0, 500) || null;
}

function notice(source: RecordSource, message: string): TablePanelData {
    return { columns: [{ key: "note", label: "Note" }], rows: [{ note: message }], source };
}

export async function resolveRecordSource(companyId: string, caller: ViewCaller, source: RecordSource): Promise<TablePanelData> {
    const rc = recordCallerOf(caller);
    try {
        if (source.groupBy || source.measures) {
            const s = await summarizeRecords(companyId, rc, { collection: source.collection, where: source.where, search: source.search, groupBy: source.groupBy, measures: source.measures });
            const groupKey = s.groupBy?.split(":")[0] ?? null;
            const groupField = groupKey ? s.collection.fields.find((f) => f.key === groupKey) : undefined;
            const hasCurrency = s.rows.some((r) => r.currency);
            const columns: Column[] = [
                ...(groupKey ? [{ key: "group", label: groupField?.label ?? groupKey, format: "text" as const }] : []),
                ...(hasCurrency ? [{ key: "currency", label: "Currency", format: "text" as const }] : []),
                ...s.measures.map((m) => ({ key: m.replace(/[^A-Za-z0-9_.-]/g, "_"), label: measureLabel(m, s.collection.fields), align: "right" as const, format: "number" as const })),
            ];
            const rows = s.rows.slice(0, 100).map((r) => ({
                ...(groupKey ? { group: r.group === null ? "—" : groupField ? displayValue(groupField, r.group) || r.group : r.group } : {}),
                ...(hasCurrency ? { currency: r.currency } : {}),
                ...Object.fromEntries(Object.entries(r.values).map(([k, v]) => [k.replace(/[^A-Za-z0-9_.-]/g, "_"), v])),
            }));
            return { columns, rows, source };
        }
        const page = await listRecords(companyId, rc, { collection: source.collection, where: source.where, search: source.search, sort: source.sort, limit: source.limit ?? 20 });
        const c = page.collection;
        const visible = c.fields.filter((f) => !f.hidden);
        const keys = source.fields?.length
            ? source.fields.filter((k) => k === "owner" || visible.some((f) => f.key === k))
            : [c.titleField, ...(c.stageField ? [c.stageField] : []), ...visible.filter((f) => f.key !== c.titleField && f.key !== c.stageField && f.type !== "longtext").slice(0, 3).map((f) => f.key)];
        const labels = await labelsForRelationValues(companyId, rc, c, page.records);
        const columns = keys.map((k) => (k === "owner" ? columnFor(undefined, "owner", "Owner") : columnFor(c.fields.find((f) => f.key === k), k, c.fields.find((f) => f.key === k)!.label)));
        const rows = page.records.map((r) => Object.fromEntries(keys.map((k, i) => [columns[i].key, k === "owner" ? r.owner.name : cellOf(c.fields.find((f) => f.key === k), r.data[k], labels)])));
        return { columns, rows, source };
    } catch (error) {
        const message = error instanceof Error && /not found/i.test(error.message)
            ? "This collection is not available to you."
            : `This table could not be loaded: ${error instanceof Error ? error.message.slice(0, 300) : "error"}`;
        return notice(source, message);
    }
}

function measureLabel(label: string, fields: FieldDef[]): string {
    if (label === "count") return "Count";
    const [op, ...rest] = label.split("_");
    const field = fields.find((f) => f.key === rest.join("_"));
    const word = { sum: "Total", avg: "Average", min: "Min", max: "Max" }[op] ?? op;
    return `${word} ${field?.label ?? rest.join("_")}`.slice(0, 80);
}

/**
 * Fill in every table panel that reads a collection; other panels pass through.
 * A panel whose collection was removed is marked hidden, so dashboards skip it
 * until the collection comes back.
 */
export async function resolveRecordPanels<P extends Panel>(companyId: string, caller: ViewCaller, panels: P[]): Promise<P[]> {
    if (!panels.some((p) => p.type === "table" && (p.data as TablePanelData | null)?.source)) return panels;
    const removed = await removedCollectionKeys(companyId, panels.flatMap((p) => (p.type === "table" && (p.data as TablePanelData | null)?.source ? [(p.data as TablePanelData).source!.collection] : [])));
    return Promise.all(panels.map(async (p) => {
        const source = p.type === "table" ? (p.data as TablePanelData | null)?.source : undefined;
        if (!source) return p;
        if (removed.has(source.collection)) return { ...p, hidden: true, data: notice(source, "This collection was removed.") };
        return { ...p, data: await resolveRecordSource(companyId, caller, source) };
    }));
}
