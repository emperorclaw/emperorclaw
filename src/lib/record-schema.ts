// Typed records (openspec/changes/typed-records): the schema of a collection
// and the validation of its records. Pure and client-safe: no database here.
//
// A collection is a list of typed fields. A record's values live in one JSON
// object keyed by field key; this module is the only place that decides what
// a valid value is, so the MCP tools, REST routes, CSV import and packs all
// accept exactly the same thing.

import { parseCollectionCategory } from "@/lib/collection-groups";

export const FIELD_TYPES = [
    "text", "longtext", "number", "currency", "percent",
    "date", "datetime", "boolean",
    "select", "multiselect", "stage",
    "email", "url", "phone",
    "person", "record", "customer", "project",
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const COLLECTION_SCOPE_TYPES = ["company", "customer", "project"] as const;
export type CollectionScopeType = (typeof COLLECTION_SCOPE_TYPES)[number];

export const COLLECTION_MAX_FIELDS = 40;
export const COLLECTION_MAX_PER_COMPANY = 50;
export const FIELD_MAX_OPTIONS = 100;
export const RECORD_MAX_DATA_BYTES = 16 * 1024;
export const TEXT_MAX_CHARS = 1_000;
export const LONGTEXT_MAX_CHARS = 10_000;
export const DESCRIPTION_MAX_CHARS = 1_000;

export const KEY_RE = /^[a-z][a-z0-9_]{1,39}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[+()0-9 .\-/]{3,40}$/;

export type FieldOption = {
    value: string;
    label: string;
    color?: string;
    /** stage: the end of the road (won, lost). Boards show it last. */
    terminal?: boolean;
    /** stage: an agent moving a record here must ask first (action record_gated_stage). */
    requiresApproval?: boolean;
    /**
     * stage: a record here is locked (an approved timesheet, a signed contract):
     * its values, owner and links cannot change, and it cannot be archived.
     * Notes can still be added. Only an owner or admin can move it out of this
     * stage (to reopen it), and that move is on its history.
     */
    locked?: boolean;
};

export type FieldDef = {
    key: string;
    label: string;
    type: FieldType;
    /** For agents: when and how to fill it. */
    description?: string;
    required?: boolean;
    options?: FieldOption[];
    /** currency: ISO 4217 code. */
    currency?: string;
    /** record: the key of the collection it points to. */
    target?: string;
    /** record, person: many values. */
    multiple?: boolean;
    /** customer, project: also file the record under it (records.customer_id / project_id). */
    scopes?: boolean;
    /** Removed from forms and lists; its data is kept. */
    hidden?: boolean;
    /**
     * Calculated by Emperor on every save, never written by people or agents:
     * a date field as another date plus or minus a number of days (a contract's
     * notice date), or a number field as the sum of other number fields (a
     * timesheet's total). Stored like any value, so filters and views use it.
     */
    compute?: FieldCompute;
    /**
     * Forms show it only while another select or stage field holds one of
     * these values (a lost reason once a deal is lost), or once it has a
     * value. A display hint: the API and agents can always set it.
     */
    showWhen?: { field: string; in: string[] };
};

export type FieldCompute =
    | { op: "date_minus_days" | "date_plus_days"; date: string; days: string }
    | { op: "sum"; fields: string[] };

export type CollectionInput = {
    key: string;
    name: string;
    pluralName: string;
    description: string;
    icon: string | null;
    fields: FieldDef[];
    titleField: string;
    stageField: string | null;
    scopeType: CollectionScopeType;
    scopeId: string | null;
    /** Menu group; undefined = leave as it is, null = the default. */
    category?: string | null;
};

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const fail = <T>(error: string): Result<T> => ({ ok: false, error });

function isObject(v: unknown): v is Record<string, unknown> {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
    return typeof v === "string" ? v.trim() : null;
}

export function slugify(text: string): string {
    const s = text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    const head = /^[a-z]/.test(s) ? s : `f_${s}`;
    return head.slice(0, 40).replace(/_+$/, "") || "field";
}

function hasOptions(type: FieldType): boolean {
    return type === "select" || type === "multiselect" || type === "stage";
}

/** One field definition from untrusted input (agent, pack, editor). */
export function parseField(raw: unknown, index: number): Result<FieldDef> {
    if (!isObject(raw)) return fail(`fields[${index}] must be an object`);
    const label = str(raw.label) ?? str(raw.name);
    if (!label) return fail(`fields[${index}].label is required`);
    const key = str(raw.key) || slugify(label);
    if (!KEY_RE.test(key)) return fail(`fields[${index}].key "${key}" must be lowercase letters, digits and _ (2-40, starting with a letter)`);
    const type = str(raw.type) as FieldType | null;
    if (!type || !(FIELD_TYPES as readonly string[]).includes(type)) return fail(`fields[${index}] (${key}).type must be one of: ${FIELD_TYPES.join(", ")}`);
    const field: FieldDef = { key, label: label.slice(0, 80), type };
    const description = str(raw.description);
    if (description) field.description = description.slice(0, DESCRIPTION_MAX_CHARS);
    if (raw.required === true) field.required = true;
    if (raw.hidden === true) field.hidden = true;
    if (raw.showWhen !== undefined && raw.showWhen !== null) {
        const w = raw.showWhen;
        const on = isObject(w) ? str(w.field) : null;
        const values = isObject(w) && Array.isArray(w.in) ? w.in.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
        if (!on || values.length === 0 || values.length > 50) return fail(`${key}.showWhen needs field (a select or stage field) and in (1-50 of its option values)`);
        field.showWhen = { field: on, in: values };
    }
    if (hasOptions(type)) {
        if (!Array.isArray(raw.options) || raw.options.length === 0) return fail(`${key}: a ${type} field needs options`);
        if (raw.options.length > FIELD_MAX_OPTIONS) return fail(`${key}: at most ${FIELD_MAX_OPTIONS} options`);
        const seen = new Set<string>();
        const options: FieldOption[] = [];
        for (const [i, o] of raw.options.entries()) {
            const optLabel = typeof o === "string" ? o.trim() : isObject(o) ? str(o.label) ?? str(o.value) : null;
            if (!optLabel) return fail(`${key}.options[${i}] needs a label`);
            const value = (isObject(o) ? str(o.value) : null) || slugify(optLabel);
            if (!KEY_RE.test(value) && !/^[a-z0-9][a-z0-9_]{0,39}$/.test(value)) return fail(`${key}.options[${i}].value "${value}" must be a lowercase slug`);
            if (seen.has(value)) return fail(`${key}: option "${value}" appears twice`);
            seen.add(value);
            const option: FieldOption = { value, label: optLabel.slice(0, 80) };
            if (isObject(o)) {
                const color = str(o.color);
                if (color && /^[a-z]+$|^#[0-9a-f]{6}$/i.test(color)) option.color = color;
                if (type === "stage" && o.terminal === true) option.terminal = true;
                if (type === "stage" && o.requiresApproval === true) option.requiresApproval = true;
                if (type === "stage" && o.locked === true) option.locked = true;
            }
            options.push(option);
        }
        field.options = options;
    }
    if (type === "currency") {
        const currency = (str(raw.currency) ?? "EUR").toUpperCase();
        if (!CURRENCY_RE.test(currency)) return fail(`${key}.currency must be a 3-letter code like EUR`);
        field.currency = currency;
    }
    if (type === "record") {
        const target = str(raw.target);
        if (!target || !KEY_RE.test(target)) return fail(`${key}: a record field needs target (the key of the collection it points to)`);
        field.target = target;
    }
    if ((type === "record" || type === "person" || type === "multiselect") && raw.multiple === true) field.multiple = true;
    if (type === "multiselect") field.multiple = true;
    if ((type === "customer" || type === "project") && typeof raw.scopes === "boolean") field.scopes = raw.scopes;
    if (raw.compute !== undefined && raw.compute !== null) {
        const c = raw.compute;
        if (!isObject(c)) return fail(`${key}.compute must be an object`);
        const op = str(c.op);
        if (op === "date_minus_days" || op === "date_plus_days") {
            if (type !== "date") return fail(`${key}: compute ${op} needs a date field`);
            const date = str(c.date), days = str(c.days);
            if (!date || !days) return fail(`${key}.compute needs date (a date field) and days (a number field)`);
            field.compute = { op, date, days };
        } else if (op === "sum") {
            if (type !== "number" && type !== "currency") return fail(`${key}: compute sum needs a number field`);
            const list = Array.isArray(c.fields) ? c.fields.map(str).filter((v): v is string => Boolean(v)) : [];
            if (list.length < 2 || list.length > 20) return fail(`${key}.compute.fields must list 2-20 number fields`);
            field.compute = { op, fields: list };
        } else {
            return fail(`${key}.compute.op must be date_minus_days, date_plus_days or sum`);
        }
        if (field.required) delete field.required;
    }
    return ok(field);
}

export function describeCompute(c: FieldCompute): string {
    if (c.op === "sum") return `sum of ${c.fields.join(" + ")}`;
    return `${c.date} ${c.op === "date_minus_days" ? "minus" : "plus"} ${c.days} days`;
}

/**
 * showWhen points at another select or stage field of the same collection, by
 * its option values. Lenient on purpose: when that field or an option is
 * removed later, the hint shrinks or goes (the field is then always shown)
 * instead of blocking the schema change.
 */
function checkShowWhen(fields: FieldDef[]): string | null {
    for (const f of fields) {
        if (!f.showWhen) continue;
        const on = fields.find((x) => x.key === f.showWhen!.field);
        const values = on && on.key !== f.key && (on.type === "select" || on.type === "stage")
            ? f.showWhen.in.filter((v) => on.options?.some((o) => o.value === v)) : [];
        if (values.length) f.showWhen = { field: f.showWhen.field, in: values };
        else delete f.showWhen;
    }
    return null;
}

/** Whether a form shows this field for these values (always, unless showWhen says otherwise and it is empty). */
export function fieldShown(f: FieldDef, data: Record<string, unknown>): boolean {
    if (!f.showWhen) return true;
    const own = data[f.key];
    if (own !== undefined && own !== null && own !== "" && !(Array.isArray(own) && own.length === 0)) return true;
    return f.showWhen.in.includes(String(data[f.showWhen.field] ?? ""));
}

/** A computed field's inputs must exist, have the right type, and not be computed themselves. */
function checkComputedFields(fields: FieldDef[]): string | null {
    for (const f of fields) {
        if (!f.compute) continue;
        const input = (k: string) => fields.find((x) => x.key === k);
        const inputs = f.compute.op === "sum" ? f.compute.fields.map((k) => [k, input(k)] as const) : [[f.compute.date, input(f.compute.date)] as const, [f.compute.days, input(f.compute.days)] as const];
        for (const [k, def] of inputs) {
            if (!def) return `${f.key}.compute uses unknown field ${k}`;
            if (def.compute) return `${f.key}.compute uses ${k}, which is computed itself`;
        }
        if (f.compute.op === "sum" && f.compute.fields.some((k) => input(k)!.type !== "number")) return `${f.key}.compute sum adds number fields only`;
        if (f.compute.op !== "sum" && (input(f.compute.date)!.type !== "date" || input(f.compute.days)!.type !== "number")) return `${f.key}.compute needs date: a date field and days: a number field`;
    }
    return null;
}

/** Fill every computed field from the record's other values (missing input → empty). */
export function applyComputedFields(fields: FieldDef[], data: RecordData): RecordData {
    const out = { ...data };
    for (const f of fields) {
        if (!f.compute) continue;
        let value: unknown = null;
        if (f.compute.op === "sum") {
            const nums = f.compute.fields.map((k) => out[k]).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
            value = nums.length ? Math.round(nums.reduce((a, b) => a + b, 0) * 100) / 100 : null;
        } else {
            const date = out[f.compute.date], days = out[f.compute.days];
            if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) && typeof days === "number" && Number.isFinite(days)) {
                const d = new Date(`${date}T00:00:00Z`);
                d.setUTCDate(d.getUTCDate() + (f.compute.op === "date_plus_days" ? 1 : -1) * Math.round(days));
                value = d.toISOString().slice(0, 10);
            }
        }
        if (value === null) delete out[f.key];
        else out[f.key] = value;
    }
    return out;
}

/** A whole collection definition from untrusted input. */
export function parseCollectionInput(raw: unknown): Result<CollectionInput> {
    if (!isObject(raw)) return fail("collection must be an object");
    const name = str(raw.name);
    if (!name) return fail("name is required (singular, e.g. \"Deal\")");
    const key = str(raw.key) || slugify(name);
    if (!KEY_RE.test(key)) return fail(`key "${key}" must be lowercase letters, digits and _ (2-40, starting with a letter)`);
    const pluralName = str(raw.pluralName) || `${name}s`;
    if (!Array.isArray(raw.fields) || raw.fields.length === 0) return fail("fields must be a non-empty list");
    if (raw.fields.length > COLLECTION_MAX_FIELDS) return fail(`at most ${COLLECTION_MAX_FIELDS} fields`);
    const fields: FieldDef[] = [];
    const keys = new Set<string>();
    for (const [i, f] of raw.fields.entries()) {
        const parsed = parseField(f, i);
        if (!parsed.ok) return parsed;
        if (keys.has(parsed.value.key)) return fail(`field key "${parsed.value.key}" appears twice`);
        if (RESERVED_FIELD_KEYS.has(parsed.value.key)) return fail(`field key "${parsed.value.key}" is reserved; choose another`);
        keys.add(parsed.value.key);
        fields.push(parsed.value);
    }
    const computeError = checkComputedFields(fields) ?? checkShowWhen(fields);
    if (computeError) return fail(computeError);
    const titleField = str(raw.titleField) || fields.find((f) => f.type === "text")?.key || "";
    const title = fields.find((f) => f.key === titleField);
    if (!title || title.type !== "text") return fail("titleField must name a text field (the record's name)");
    let stageField = str(raw.stageField) || null;
    if (!stageField) stageField = fields.filter((f) => f.type === "stage")[0]?.key ?? null;
    if (stageField) {
        const stage = fields.find((f) => f.key === stageField);
        if (!stage || stage.type !== "stage") return fail("stageField must name a stage field");
    }
    if (fields.filter((f) => f.type === "stage").length > 1) return fail("a collection has at most one stage field");
    for (const f of fields) {
        if (f.type === "customer" && f.scopes && fields.filter((g) => g.type === "customer" && g.scopes).length > 1) return fail("only one customer field can have scopes: true");
        if (f.type === "project" && f.scopes && fields.filter((g) => g.type === "project" && g.scopes).length > 1) return fail("only one project field can have scopes: true");
    }
    const scopeType = (str(raw.scopeType) || "company") as CollectionScopeType;
    if (!(COLLECTION_SCOPE_TYPES as readonly string[]).includes(scopeType)) return fail(`scopeType must be one of: ${COLLECTION_SCOPE_TYPES.join(", ")}`);
    const scopeId = scopeType === "company" ? null : str(raw.scopeId);
    if (scopeType !== "company" && (!scopeId || !UUID_RE.test(scopeId))) return fail(`scopeId (a ${scopeType} id) is required for a ${scopeType} collection`);
    return ok({
        key, name: name.slice(0, 80), pluralName: pluralName.slice(0, 80),
        description: (str(raw.description) ?? "").slice(0, DESCRIPTION_MAX_CHARS),
        icon: str(raw.icon)?.slice(0, 40) || null,
        fields, titleField, stageField, scopeType, scopeId,
        ...(raw.category === undefined ? {} : { category: parseCollectionCategory(raw.category) }),
    });
}

/** Keys the query language uses for built-in columns; a field cannot shadow them. */
export const RESERVED_FIELD_KEYS: ReadonlySet<string> = new Set(["id", "owner", "created_at", "updated_at", "version", "title", "archived"]);

// ─── Schema changes ──────────────────────────────────────────────────────────

/** Type changes that keep existing values readable. */
const SAFE_TYPE_CHANGES: ReadonlySet<string> = new Set([
    "text>longtext", "longtext>text", "number>currency", "number>percent", "percent>number",
    "select>multiselect", "select>stage", "stage>select", "text>email", "text>url", "text>phone",
    "email>text", "url>text", "phone>text", "date>datetime",
]);

export type SchemaChangePlan = {
    fields: FieldDef[];
    /** Options removed from a field: refused if any record still uses them (the caller counts). */
    removedOptions: { field: string; option: string }[];
    changed: boolean;
};

/**
 * Merge a new field list onto the current one (FR-3): a field left out is
 * kept as hidden, never dropped; a key never changes type except along a safe
 * path; removed options are reported for the caller to check against data.
 */
/**
 * Equal as JSON, ignoring object key order: Postgres jsonb stores keys in its
 * own order, so a value read back never stringifies like the one sent.
 */
export function sameJson(a: unknown, b: unknown): boolean {
    return stableJson(a) === stableJson(b);
}

function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    if (value && typeof value === "object") {
        return `{${Object.keys(value as object).filter((k) => (value as Record<string, unknown>)[k] !== undefined).sort()
            .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
    }
    return JSON.stringify(value ?? null);
}

export function planSchemaChange(before: FieldDef[], after: FieldDef[]): Result<SchemaChangePlan> {
    const next: FieldDef[] = [];
    const removedOptions: { field: string; option: string }[] = [];
    const afterKeys = new Set(after.map((f) => f.key));
    for (const field of after) {
        const old = before.find((f) => f.key === field.key);
        if (old && old.type !== field.type && !SAFE_TYPE_CHANGES.has(`${old.type}>${field.type}`)) {
            return fail(`${field.key}: cannot change type from ${old.type} to ${field.type} (existing values would not fit). Add a new field instead.`);
        }
        if (old && old.type === "record" && field.type === "record" && old.target !== field.target) {
            return fail(`${field.key}: cannot change which collection it points to. Add a new field instead.`);
        }
        if (old?.options && field.options) {
            const kept = new Set(field.options.map((o) => o.value));
            for (const o of old.options) if (!kept.has(o.value)) removedOptions.push({ field: field.key, option: o.value });
        }
        next.push(field);
    }
    for (const old of before) {
        if (!afterKeys.has(old.key)) next.push({ ...old, hidden: true });
    }
    if (next.length > COLLECTION_MAX_FIELDS) return fail(`at most ${COLLECTION_MAX_FIELDS} fields (hidden fields count; they keep their data)`);
    const changed = !sameJson(next, before);
    return ok({ fields: next, removedOptions, changed });
}

// ─── Values ──────────────────────────────────────────────────────────────────

export type CurrencyValue = { amount: number; currency: string };
export type PersonValue = { type: "user" | "agent"; id: string };
export type RecordData = Record<string, unknown>;

function optionValue(field: FieldDef, raw: unknown): string | null {
    const s = typeof raw === "string" ? raw.trim() : null;
    if (!s) return null;
    const opts = field.options ?? [];
    return opts.find((o) => o.value === s)?.value
        ?? opts.find((o) => o.label.toLowerCase() === s.toLowerCase())?.value
        ?? opts.find((o) => o.value === slugify(s))?.value
        ?? null;
}

function optionList(field: FieldDef): string {
    return (field.options ?? []).map((o) => o.value).join(", ");
}

function parsePerson(raw: unknown): PersonValue | null {
    if (isObject(raw) && (raw.type === "user" || raw.type === "agent") && typeof raw.id === "string" && UUID_RE.test(raw.id)) {
        return { type: raw.type, id: raw.id.toLowerCase() };
    }
    return null;
}

/** One value, normalized; `undefined` result with error means invalid. null clears. */
export function parseFieldValue(field: FieldDef, raw: unknown): Result<unknown> {
    if (raw === null || raw === undefined || raw === "") return ok(null);
    const bad = (what: string) => fail<unknown>(`${field.key}: ${what}`);
    switch (field.type) {
        case "text":
        case "longtext": {
            if (typeof raw !== "string" && typeof raw !== "number") return bad("must be text");
            const s = String(raw).trim();
            const max = field.type === "text" ? TEXT_MAX_CHARS : LONGTEXT_MAX_CHARS;
            if (s.length > max) return bad(`at most ${max} characters`);
            if (field.type === "text" && /[\r\n]/.test(s)) return ok(s.replace(/\s*[\r\n]+\s*/g, " "));
            return ok(s);
        }
        case "number":
        case "percent": {
            const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw.replace(/[%\s]/g, "")) : NaN;
            if (!Number.isFinite(n)) return bad("must be a number");
            return ok(n);
        }
        case "currency": {
            const fallback = field.currency ?? "EUR";
            if (typeof raw === "number" || typeof raw === "string") {
                const n = typeof raw === "number" ? raw : Number(raw.replace(/[^0-9.\-]/g, ""));
                if (!Number.isFinite(n)) return bad("must be an amount");
                return ok({ amount: n, currency: fallback } satisfies CurrencyValue);
            }
            if (isObject(raw)) {
                const amount = typeof raw.amount === "number" ? raw.amount : Number(raw.amount);
                const currency = typeof raw.currency === "string" ? raw.currency.trim().toUpperCase() : fallback;
                if (!Number.isFinite(amount)) return bad("amount must be a number");
                if (!CURRENCY_RE.test(currency)) return bad("currency must be a 3-letter code");
                return ok({ amount, currency } satisfies CurrencyValue);
            }
            return bad("must be an amount or {amount, currency}");
        }
        case "date": {
            if (typeof raw !== "string") return bad("must be a date YYYY-MM-DD");
            const s = raw.trim().slice(0, 10);
            if (!DATE_RE.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) return bad("must be a date YYYY-MM-DD");
            return ok(s);
        }
        case "datetime": {
            if (typeof raw !== "string" || Number.isNaN(Date.parse(raw))) return bad("must be an ISO date-time");
            return ok(new Date(raw).toISOString());
        }
        case "boolean": {
            if (typeof raw === "boolean") return ok(raw);
            if (raw === "true" || raw === "yes" || raw === 1) return ok(true);
            if (raw === "false" || raw === "no" || raw === 0) return ok(false);
            return bad("must be true or false");
        }
        case "select":
        case "stage": {
            const v = optionValue(field, raw);
            if (!v) return bad(`must be one of: ${optionList(field)}`);
            return ok(v);
        }
        case "multiselect": {
            const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,;]/) : null;
            if (!list) return bad(`must be a list of: ${optionList(field)}`);
            const out: string[] = [];
            for (const item of list) {
                if (typeof item === "string" && !item.trim()) continue;
                const v = optionValue(field, item);
                if (!v) return bad(`"${String(item)}" is not one of: ${optionList(field)}`);
                if (!out.includes(v)) out.push(v);
            }
            return ok(out);
        }
        case "email": {
            const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
            if (!EMAIL_RE.test(s) || s.length > 254) return bad("must be an email address");
            return ok(s);
        }
        case "url": {
            const s = typeof raw === "string" ? raw.trim() : "";
            // A Storage file (an invoice PDF, a signed contract): opens in Quick Look.
            const file = /^emperor:\/\/artifact\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(s);
            if (file) return ok(`emperor://artifact/${file[1].toLowerCase()}`);
            try {
                const u = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
                if (u.protocol !== "https:" && u.protocol !== "http:") return bad("must be an http(s) link or a Storage file link (emperor://artifact/<id>)");
                return ok(u.toString());
            } catch {
                return bad("must be a link");
            }
        }
        case "phone": {
            const s = typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
            if (!PHONE_RE.test(s)) return bad("must be a phone number");
            return ok(s);
        }
        case "person": {
            const list = field.multiple ? (Array.isArray(raw) ? raw : [raw]) : [raw];
            const out: PersonValue[] = [];
            for (const item of list) {
                const p = parsePerson(item);
                if (!p) return bad("must be {type: \"user\"|\"agent\", id}");
                if (!out.some((o) => o.id === p.id)) out.push(p);
            }
            return ok(field.multiple ? out : out[0]);
        }
        case "record":
        case "customer":
        case "project": {
            const list = field.multiple ? (Array.isArray(raw) ? raw : [raw]) : [raw];
            const out: string[] = [];
            for (const item of list) {
                if (typeof item !== "string" || !UUID_RE.test(item.trim())) return bad(`must be ${field.multiple ? "a list of ids" : "an id"}`);
                const id = item.trim().toLowerCase();
                if (!out.includes(id)) out.push(id);
            }
            if (field.multiple) return ok(out);
            if (out.length !== 1) return bad("must be one id");
            return ok(out[0]);
        }
    }
}

function isEmpty(v: unknown): boolean {
    return v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
}

export type DataCheck = { ok: true; data: RecordData; changedKeys: string[] } | { ok: false; errors: string[] };

/**
 * Validate a record's values against its fields (FR-5). `mode: "create"`
 * checks required fields on the merged result; `mode: "patch"` validates only
 * the keys given and merges them onto `current`. Hidden fields and unknown
 * keys are refused with the list of writable fields.
 */
export function validateRecordData(fields: FieldDef[], input: unknown, options: { mode: "create" | "patch"; current?: RecordData }): DataCheck {
    if (!isObject(input)) return { ok: false, errors: ["data must be an object of { fieldKey: value }"] };
    const writable = fields.filter((f) => !f.hidden);
    const errors: string[] = [];
    const base: RecordData = options.mode === "patch" ? { ...(options.current ?? {}) } : {};
    const changedKeys: string[] = [];
    for (const [key, raw] of Object.entries(input)) {
        const field = writable.find((f) => f.key === key);
        if (!field) {
            errors.push(`Unknown field ${key}; fields are: ${writable.map((f) => f.key).join(", ")}`);
            continue;
        }
        if (field.compute) {
            if (raw !== undefined && raw !== null && !sameJson(base[key] ?? null, raw)) errors.push(`${key} is calculated by Emperor (${describeCompute(field.compute)}); set its inputs instead`);
            continue;
        }
        const parsed = parseFieldValue(field, raw);
        if (!parsed.ok) {
            errors.push(parsed.error);
            continue;
        }
        const before = base[key] ?? null;
        if (parsed.value === null) delete base[key];
        else base[key] = parsed.value;
        if (!sameJson(before, parsed.value)) changedKeys.push(key);
    }
    if (fields.some((f) => f.compute)) {
        const computed = applyComputedFields(fields, base);
        for (const f of fields) {
            if (!f.compute || sameJson(base[f.key] ?? null, computed[f.key] ?? null)) continue;
            if (computed[f.key] === undefined) delete base[f.key];
            else base[f.key] = computed[f.key];
            if (!changedKeys.includes(f.key)) changedKeys.push(f.key);
        }
    }
    const checkRequired = options.mode === "create" ? writable : writable.filter((f) => changedKeys.includes(f.key));
    for (const field of checkRequired) {
        if (field.required && isEmpty(base[field.key])) errors.push(`${field.key} is required`);
    }
    if (errors.length > 0) return { ok: false, errors };
    const bytes = new TextEncoder().encode(JSON.stringify(base)).length;
    if (bytes > RECORD_MAX_DATA_BYTES) return { ok: false, errors: [`record data is ${bytes} bytes; at most ${RECORD_MAX_DATA_BYTES}`] };
    return { ok: true, data: base, changedKeys };
}

/** The columns copied out of data_json: title, stage and the scoping ids. */
/**
 * The field a record is filed under: the one marked scopes: true, else the
 * first single one (scopes: false opts out). So a list that names a client is
 * private to the people of that client without anyone having to know the flag.
 */
export function filingField(fields: FieldDef[], type: "customer" | "project"): FieldDef | undefined {
    const candidates = fields.filter((f) => f.type === type && !f.multiple);
    return candidates.find((f) => f.scopes) ?? candidates.find((f) => f.scopes !== false && !f.hidden);
}

export function deriveColumns(collection: { fields: FieldDef[]; titleField: string; stageField: string | null }, data: RecordData): {
    title: string; stage: string | null; customerId: string | null; projectId: string | null;
} {
    const title = typeof data[collection.titleField] === "string" ? (data[collection.titleField] as string) : "";
    const stage = collection.stageField && typeof data[collection.stageField] === "string" ? (data[collection.stageField] as string) : null;
    const customerField = filingField(collection.fields, "customer");
    const projectField = filingField(collection.fields, "project");
    const customerId = customerField && typeof data[customerField.key] === "string" ? (data[customerField.key] as string) : null;
    const projectId = projectField && typeof data[projectField.key] === "string" ? (data[projectField.key] as string) : null;
    return { title: title.slice(0, 300), stage, customerId, projectId };
}

/** The stage option, when the field is a stage and the value names one. */
export function stageOption(collection: { fields: FieldDef[]; stageField: string | null }, value: string | null): FieldOption | null {
    if (!collection.stageField || !value) return null;
    const field = collection.fields.find((f) => f.key === collection.stageField);
    return field?.options?.find((o) => o.value === value) ?? null;
}

/** Ids a record's relation fields point to, for record_links mirroring. */
export function relationTargets(fields: FieldDef[], data: RecordData): { field: string; targetType: "record" | "customer" | "project"; ids: string[] }[] {
    const out: { field: string; targetType: "record" | "customer" | "project"; ids: string[] }[] = [];
    for (const f of fields) {
        if (f.type !== "record" && f.type !== "customer" && f.type !== "project") continue;
        const v = data[f.key];
        const ids = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" ? [v] : [];
        if (ids.length > 0) out.push({ field: f.key, targetType: f.type, ids });
    }
    return out;
}

/** A value as plain text: CSV export, table cells, search previews. */
export function displayValue(field: FieldDef, value: unknown, names?: { person?: (p: PersonValue) => string; ref?: (id: string) => string }): string {
    if (value === null || value === undefined) return "";
    switch (field.type) {
        case "currency": {
            const c = value as CurrencyValue;
            return isObject(c) ? `${c.amount} ${c.currency}` : String(value);
        }
        case "percent":
            return `${value}%`;
        case "boolean":
            return value ? "Yes" : "No";
        case "select":
        case "stage":
            return field.options?.find((o) => o.value === value)?.label ?? String(value);
        case "multiselect":
            return (Array.isArray(value) ? value : []).map((v) => field.options?.find((o) => o.value === v)?.label ?? String(v)).join(", ");
        case "person": {
            const list = Array.isArray(value) ? value : [value];
            return list.map((p) => (names?.person ? names.person(p as PersonValue) : (p as PersonValue).id)).join(", ");
        }
        case "record":
        case "customer":
        case "project": {
            const list = Array.isArray(value) ? value : [value];
            return list.map((id) => (names?.ref ? names.ref(String(id)) : String(id))).join(", ");
        }
        default:
            return String(value);
    }
}

/**
 * A record as one readable line, "Stage: Proposal · Value: 4500 EUR", for
 * search results. Leaves out the title (shown above it), hidden and empty
 * fields, and links to people, clients, projects and records: those are ids,
 * and naming them would need its own access check.
 */
export function recordSummaryText(collection: { fields: FieldDef[]; titleField: string }, data: RecordData): string {
    const parts: string[] = [];
    for (const field of collection.fields) {
        if (field.hidden || field.key === collection.titleField) continue;
        if (field.type === "person" || field.type === "record" || field.type === "customer" || field.type === "project") continue;
        const value = data[field.key];
        const text = field.type === "datetime" && typeof value === "string"
            ? value.slice(0, 16).replace("T", " ")
            : displayValue(field, value).trim();
        if (text) parts.push(`${field.label}: ${text}`);
    }
    return parts.join(" · ");
}

/** A short field list for agents: key, type, options, required, description. */
export function describeFields(fields: FieldDef[]): string {
    return fields.filter((f) => !f.hidden).map((f) => {
        const parts = [`${f.key} (${f.type}${f.multiple && f.type !== "multiselect" ? ", many" : ""}${f.required ? ", required" : ""})`];
        if (f.options) parts.push(`options: ${f.options.map((o) => `${o.value}${o.requiresApproval ? " [needs approval]" : ""}${o.locked ? " [locked]" : ""}${o.terminal ? " [end]" : ""}`).join(" | ")}`);
        if (f.target) parts.push(`→ ${f.target}`);
        if (f.compute) parts.push(`[calculated: ${describeCompute(f.compute)}; never set it]`);
        if (f.showWhen) parts.push(`[when ${f.showWhen.field} is ${f.showWhen.in.join(" or ")}]`);
        if (f.currency) parts.push(f.currency);
        if (f.description) parts.push(`— ${f.description}`);
        return parts.join(" ");
    }).join("\n");
}
