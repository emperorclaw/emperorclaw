// Typed records: the filter, sort and summary language compiled to SQL
// (design §4). No database access here, only SQL fragments, so it is unit
// tested by rendering them (tests/unit/record-query.test.ts).
//
// Safety: a field key is looked up in the collection before anything is
// built, and every key and value reaches Postgres as a bound parameter. Field
// types decide which operators exist, so `gt` on a boolean is an input error,
// not a cast error at query time.

import { sql, type SQL } from "drizzle-orm";
import { records } from "@/db/schema";
import type { FieldDef, FieldType } from "@/lib/record-schema";

export const FILTER_OPS = ["eq", "neq", "in", "nin", "gt", "gte", "lt", "lte", "contains", "empty", "not_empty"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

export type Filter = { field: string; op: FilterOp; value?: unknown };
export type SortSpec = { field: string; dir?: "asc" | "desc" };

export const LIST_MAX_LIMIT = 200;
export const LIST_DEFAULT_LIMIT = 50;
export const MAX_FILTERS = 20;

export class RecordQueryError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "RecordQueryError";
    }
}

/** Built-in columns every collection can be filtered and sorted by. */
const PSEUDO_FIELDS: Record<string, FieldType | "datetime_col" | "id_col"> = {
    owner: "id_col",
    created_at: "datetime_col",
    updated_at: "datetime_col",
    customer: "id_col",
    project: "id_col",
    title: "text",
};

type Kind = "text" | "number" | "money" | "bool" | "list" | "ref" | "person" | "date" | "column_date" | "column_id" | "column_text";

/** How a field is compared. */
function kindOf(field: FieldDef | undefined, key: string): Kind {
    if (!field) {
        const pseudo = PSEUDO_FIELDS[key];
        if (pseudo === "datetime_col") return "column_date";
        if (pseudo === "id_col") return "column_id";
        return "column_text";
    }
    switch (field.type) {
        case "number":
        case "percent":
            return "number";
        case "currency":
            return "money";
        case "boolean":
            return "bool";
        case "multiselect":
            return "list";
        case "record":
        case "customer":
        case "project":
            return field.multiple ? "list" : "ref";
        case "person":
            return field.multiple ? "list" : "person";
        case "date":
        case "datetime":
            return "date";
        default:
            return "text";
    }
}

const OPS_BY_KIND: Record<Kind, readonly FilterOp[]> = {
    text: ["eq", "neq", "in", "nin", "contains", "gt", "gte", "lt", "lte", "empty", "not_empty"],
    number: ["eq", "neq", "in", "nin", "gt", "gte", "lt", "lte", "empty", "not_empty"],
    money: ["eq", "neq", "gt", "gte", "lt", "lte", "empty", "not_empty"],
    bool: ["eq", "neq", "empty", "not_empty"],
    list: ["eq", "in", "nin", "contains", "empty", "not_empty"],
    ref: ["eq", "neq", "in", "nin", "empty", "not_empty"],
    person: ["eq", "neq", "in", "nin", "empty", "not_empty"],
    date: ["eq", "neq", "gt", "gte", "lt", "lte", "empty", "not_empty"],
    column_date: ["gt", "gte", "lt", "lte"],
    column_id: ["eq", "neq", "in", "nin", "empty", "not_empty"],
    column_text: ["eq", "neq", "contains", "empty", "not_empty"],
};

export type QueryCollection = { key: string; fields: FieldDef[]; titleField: string; stageField: string | null };

function fieldOf(collection: QueryCollection, key: unknown): { field: FieldDef | undefined; key: string } {
    if (typeof key !== "string") throw new RecordQueryError("Each filter and sort needs a field");
    const field = collection.fields.find((f) => f.key === key);
    if (!field && !(key in PSEUDO_FIELDS)) {
        const known = [...collection.fields.filter((f) => !f.hidden).map((f) => f.key), ...Object.keys(PSEUDO_FIELDS)];
        throw new RecordQueryError(`Unknown field ${key} in ${collection.key}; fields are: ${known.join(", ")}`);
    }
    return { field, key };
}

/** The SQL expression for a field's comparable value. */
function expr(collection: QueryCollection, field: FieldDef | undefined, key: string): SQL {
    if (!field) {
        if (key === "owner") return sql`${records.ownerId}`;
        if (key === "created_at") return sql`${records.createdAt}`;
        if (key === "updated_at") return sql`${records.updatedAt}`;
        if (key === "customer") return sql`${records.customerId}`;
        if (key === "project") return sql`${records.projectId}`;
        return sql`${records.title}`;
    }
    if (key === collection.titleField) return sql`${records.title}`;
    if (key === collection.stageField) return sql`${records.stage}`;
    const kind = kindOf(field, key);
    if (kind === "number") return sql`(${records.dataJson}->>${key})::numeric`;
    if (kind === "money") return sql`(${records.dataJson}->${key}->>'amount')::numeric`;
    if (kind === "bool") return sql`(${records.dataJson}->>${key})::boolean`;
    if (kind === "person") return sql`(${records.dataJson}->${key}->>'id')`;
    if (kind === "list") return sql`(${records.dataJson}->${key})`;
    return sql`(${records.dataJson}->>${key})`;
}

function asList(value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    if (value === undefined || value === null) return [];
    return [value];
}

/** Normalize a filter value to what the expression compares against. */
function scalar(kind: Kind, field: FieldDef | undefined, raw: unknown, key: string): string | number | boolean {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const o = raw as Record<string, unknown>;
        if (typeof o.id === "string") raw = o.id;
        else if (typeof o.amount === "number") raw = o.amount;
    }
    if (kind === "number" || kind === "money") {
        const n = typeof raw === "number" ? raw : Number(raw);
        if (!Number.isFinite(n)) throw new RecordQueryError(`${key}: filter value must be a number`);
        return n;
    }
    if (kind === "bool") {
        if (typeof raw === "boolean") return raw;
        if (raw === "true" || raw === "false") return raw === "true";
        throw new RecordQueryError(`${key}: filter value must be true or false`);
    }
    if (typeof raw !== "string" && typeof raw !== "number") throw new RecordQueryError(`${key}: filter value must be text`);
    let s = String(raw);
    if ((kind === "date" || kind === "column_date") && /^\$today([+-]\d{1,4})?$/.test(s)) s = relativeDate(s);
    if (field?.options) {
        const match = field.options.find((o) => o.value === s || o.label.toLowerCase() === s.toLowerCase());
        if (match) s = match.value;
    }
    if (kind === "column_date" && Number.isNaN(Date.parse(s))) throw new RecordQueryError(`${key}: filter value must be a date`);
    if ((kind === "column_id" || kind === "ref" || kind === "person") && !/^[0-9a-f-]{36}$/i.test(s)) {
        throw new RecordQueryError(`${key}: filter value must be an id`);
    }
    return s;
}

/** "$today", "$today-7", "$today+30" → YYYY-MM-DD (UTC), so saved filters stay current. */
export function relativeDate(token: string, now = new Date()): string {
    const days = Number(token.slice(6) || 0);
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days));
    return d.toISOString().slice(0, 10);
}

function likeEscape(s: string): string {
    return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function emptyCondition(kind: Kind, e: SQL, key: string): SQL {
    if (kind.startsWith("column_")) return sql`${e} IS NULL`;
    return sql`(${records.dataJson}->${key} IS NULL OR ${records.dataJson}->${key} IN ('null'::jsonb, '""'::jsonb, '[]'::jsonb))`;
}

/** One filter as SQL. */
export function compileFilter(collection: QueryCollection, filter: Filter): SQL {
    if (!filter || typeof filter !== "object") throw new RecordQueryError("Each filter is {field, op, value}");
    const { field, key } = fieldOf(collection, filter.field);
    const op = filter.op;
    if (!(FILTER_OPS as readonly string[]).includes(op)) throw new RecordQueryError(`${key}: op must be one of ${FILTER_OPS.join(", ")}`);
    // Title and stage live in real columns: compare them as text even though they are fields.
    const kind: Kind = key === collection.titleField || key === collection.stageField ? (field ? "text" : "column_text") : kindOf(field, key);
    if (!OPS_BY_KIND[kind].includes(op)) throw new RecordQueryError(`${key}: "${op}" does not apply to a ${field?.type ?? key} field; use one of ${OPS_BY_KIND[kind].join(", ")}`);
    const e = expr(collection, field, key);
    const isRealColumn = key === collection.titleField || key === collection.stageField || !field;

    if (op === "empty") return isRealColumn ? sql`(${e} IS NULL OR ${e}::text = '')` : emptyCondition(kind, e, key);
    if (op === "not_empty") return isRealColumn ? sql`(${e} IS NOT NULL AND ${e}::text <> '')` : sql`NOT ${emptyCondition(kind, e, key)}`;

    if (kind === "list") {
        const values = asList(filter.value).map((v) => String(scalar("text", field, v, key)));
        if (values.length === 0) throw new RecordQueryError(`${key}: give at least one value`);
        if (op === "eq" || op === "contains") return sql`${e} @> ${JSON.stringify(values)}::jsonb`;
        const any = sql`${e} ?| ARRAY[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[]`;
        return op === "in" ? any : sql`NOT COALESCE(${any}, false)`;
    }

    if (op === "in" || op === "nin") {
        const values = asList(filter.value).map((v) => scalar(kind, field, v, key));
        if (values.length === 0) throw new RecordQueryError(`${key}: give at least one value`);
        if (values.length > 200) throw new RecordQueryError(`${key}: at most 200 values`);
        const list = sql.join(values.map((v) => sql`${v}`), sql`, `);
        return op === "in" ? sql`${e} IN (${list})` : sql`(${e} IS NULL OR ${e} NOT IN (${list}))`;
    }

    if (op === "contains") {
        const v = String(scalar(kind, field, filter.value, key));
        return sql`${e} ILIKE ${`%${likeEscape(v)}%`}`;
    }

    const v = scalar(kind, field, filter.value, key);
    const value = kind === "column_date" ? sql`${new Date(String(v)).toISOString()}::timestamp` : sql`${v}`;
    switch (op) {
        case "eq": return sql`${e} = ${value}`;
        case "neq": return sql`(${e} IS NULL OR ${e} <> ${value})`;
        case "gt": return sql`${e} > ${value}`;
        case "gte": return sql`${e} >= ${value}`;
        case "lt": return sql`${e} < ${value}`;
        default: return sql`${e} <= ${value}`;
    }
}

/** All filters ANDed, plus optional text search over title and values. */
export function compileWhere(collection: QueryCollection, where: unknown, search?: unknown): SQL | undefined {
    const filters = where === undefined || where === null ? [] : where;
    if (!Array.isArray(filters)) throw new RecordQueryError("where must be a list of {field, op, value}");
    if (filters.length > MAX_FILTERS) throw new RecordQueryError(`at most ${MAX_FILTERS} filters`);
    const parts = filters.map((f) => compileFilter(collection, f as Filter));
    if (typeof search === "string" && search.trim()) {
        const term = `%${likeEscape(search.trim().slice(0, 200))}%`;
        parts.push(sql`(${records.title} ILIKE ${term} OR ${records.dataJson}::text ILIKE ${term})`);
    }
    if (parts.length === 0) return undefined;
    return sql.join(parts, sql` AND `);
}

/** ORDER BY: the requested fields, then newest first, then id for a stable page. */
export function compileOrder(collection: QueryCollection, sort: unknown): SQL {
    const specs = sort === undefined || sort === null ? [] : Array.isArray(sort) ? sort : [sort];
    if (specs.length > 3) throw new RecordQueryError("sort by at most 3 fields");
    const parts: SQL[] = [];
    for (const s of specs as SortSpec[]) {
        const { field, key } = fieldOf(collection, s?.field);
        const kind = kindOf(field, key);
        if (kind === "list") throw new RecordQueryError(`${key}: a list field cannot be sorted`);
        const dir = s.dir === "desc" ? sql`DESC NULLS LAST` : sql`ASC NULLS LAST`;
        parts.push(sql`${expr(collection, field, key)} ${dir}`);
    }
    parts.push(sql`${records.updatedAt} DESC`, sql`${records.id} ASC`);
    return sql.join(parts, sql`, `);
}

/** Page cursor: an opaque offset. Stable enough for agents paging a list once. */
export function encodeCursor(offset: number): string {
    return Buffer.from(`o:${offset}`).toString("base64url");
}

export function decodeCursor(cursor: unknown): number {
    if (cursor === undefined || cursor === null || cursor === "") return 0;
    if (typeof cursor !== "string") throw new RecordQueryError("cursor must be the nextCursor of an earlier page");
    const m = /^o:(\d{1,7})$/.exec(Buffer.from(cursor, "base64url").toString());
    if (!m) throw new RecordQueryError("cursor must be the nextCursor of an earlier page");
    return Number(m[1]);
}

export function clampLimit(limit: unknown): number {
    const n = typeof limit === "number" ? Math.floor(limit) : LIST_DEFAULT_LIMIT;
    if (!Number.isFinite(n) || n < 1) return LIST_DEFAULT_LIMIT;
    return Math.min(n, LIST_MAX_LIMIT);
}

// ─── Summaries ───────────────────────────────────────────────────────────────

export const MEASURE_OPS = ["count", "sum", "avg", "min", "max"] as const;
export type MeasureOp = (typeof MEASURE_OPS)[number];
export type Measure = { op: MeasureOp; field?: string };

export type SummaryPlan = {
    /** SELECT list: g (group label or null), cur (currency or null), then m0..mN. */
    select: SQL;
    groupBy: SQL | undefined;
    measures: { op: MeasureOp; field: string | null; label: string }[];
    groupField: string | null;
    groupIsMonth: boolean;
};

/**
 * groupBy: a select/stage/text/boolean/person/ref field or owner/customer/
 * project, or "<date field>:month" / "created_at:month". Money sums are also
 * grouped by currency (FR-12) so amounts in different currencies never add.
 */
export function compileSummary(collection: QueryCollection, groupBy: unknown, measures: unknown): SummaryPlan {
    const list = (measures === undefined || measures === null ? [{ op: "count" }] : measures) as Measure[];
    if (!Array.isArray(list) || list.length === 0 || list.length > 6) throw new RecordQueryError("measures: 1 to 6 of {op: count|sum|avg|min|max, field?}");
    let groupExpr: SQL | null = null;
    let groupField: string | null = null;
    let groupIsMonth = false;
    if (groupBy !== undefined && groupBy !== null && groupBy !== "") {
        if (typeof groupBy !== "string") throw new RecordQueryError("groupBy must be a field key");
        const [rawKey, grain] = groupBy.split(":");
        const { field, key } = fieldOf(collection, rawKey);
        const kind = kindOf(field, key);
        groupField = key;
        if (grain === "month") {
            if (kind !== "date" && kind !== "column_date") throw new RecordQueryError(`${key}: only date fields group by month`);
            groupIsMonth = true;
            groupExpr = kind === "column_date" ? sql`to_char(${expr(collection, field, key)}, 'YYYY-MM')` : sql`substring(${expr(collection, field, key)} from 1 for 7)`;
        } else {
            if (grain) throw new RecordQueryError(`groupBy grain "${grain}" is not supported (only :month)`);
            if (kind === "list" || kind === "money" || kind === "column_date") throw new RecordQueryError(`${key}: cannot group by a ${field?.type ?? key} field`);
            groupExpr = sql`${expr(collection, field, key)}::text`;
        }
    }
    let moneyField: string | null = null;
    const compiled: { op: MeasureOp; field: string | null; label: string; sql: SQL }[] = [];
    for (const m of list) {
        if (!m || !(MEASURE_OPS as readonly string[]).includes(m.op)) throw new RecordQueryError("measure op must be count, sum, avg, min or max");
        if (m.op === "count") {
            compiled.push({ op: "count", field: null, label: "count", sql: sql`count(*)::int` });
            continue;
        }
        const { field, key } = fieldOf(collection, m.field);
        const kind = kindOf(field, key);
        if (kind !== "number" && kind !== "money") throw new RecordQueryError(`${key}: ${m.op} needs a number or currency field`);
        if (kind === "money") {
            if (moneyField && moneyField !== key) throw new RecordQueryError("measure at most one currency field per summary");
            moneyField = key;
        }
        const e = expr(collection, field, key);
        const fn = m.op === "sum" ? sql`sum` : m.op === "avg" ? sql`avg` : m.op === "min" ? sql`min` : sql`max`;
        compiled.push({ op: m.op, field: key, label: `${m.op}_${key}`, sql: sql`${fn}(${e})::float8` });
    }
    const cur = moneyField ? sql`(${records.dataJson}->${moneyField}->>'currency')` : sql`NULL::text`;
    const g = groupExpr ?? sql`NULL::text`;
    const select = sql.join([sql`${g} AS g`, sql`${cur} AS cur`, ...compiled.map((c, i) => sql`${c.sql} AS ${sql.raw(`m${i}`)}`)], sql`, `);
    const groupParts: SQL[] = [];
    if (groupExpr) groupParts.push(sql`1`);
    if (moneyField) groupParts.push(sql`2`);
    return {
        select,
        groupBy: groupParts.length > 0 ? sql.join(groupParts, sql`, `) : undefined,
        measures: compiled.map(({ op, field, label }) => ({ op, field, label })),
        groupField,
        groupIsMonth,
    };
}
