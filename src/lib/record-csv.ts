// CSV for collections: export what a person can see, import rows through the
// same validation as every other write (lib/record-schema.ts). Pure.

import { displayValue, validateRecordData, type FieldDef, type PersonValue } from "@/lib/record-schema";

export const CSV_IMPORT_MAX_ROWS = 2_000;
export const CSV_IMPORT_MAX_BYTES = 2 * 1024 * 1024;

/** RFC 4180-ish parser: quotes, doubled quotes, CRLF/LF, a leading BOM. */
export function parseCsv(text: string): string[][] {
    const src = text.replace(/^﻿/, "");
    const delimiter = detectDelimiter(src);
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = "";
    let quoted = false;
    for (let i = 0; i < src.length; i++) {
        const c = src[i];
        if (quoted) {
            if (c === "\"") {
                if (src[i + 1] === "\"") { cell += "\""; i++; } else quoted = false;
            } else cell += c;
            continue;
        }
        if (c === "\"" && cell === "") quoted = true;
        else if (c === delimiter) { row.push(cell); cell = ""; }
        else if (c === "\n" || c === "\r") {
            if (c === "\r" && src[i + 1] === "\n") i++;
            row.push(cell); cell = "";
            if (row.some((v) => v.trim() !== "")) rows.push(row);
            row = [];
        } else cell += c;
    }
    row.push(cell);
    if (row.some((v) => v.trim() !== "")) rows.push(row);
    return rows;
}

function detectDelimiter(src: string): string {
    const first = src.split(/\r?\n/, 1)[0] ?? "";
    const counts = [",", ";", "\t"].map((d) => [d, first.split(d).length] as const);
    return counts.sort((a, b) => b[1] - a[1])[0][0];
}

/** Excel-safe cell: quoted when needed; a leading =,+,-,@ is neutralized against formula injection. */
export function csvCell(value: string): string {
    let v = value;
    if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
    return /[",\n\r;]/.test(v) ? `"${v.replace(/"/g, "\"\"")}"` : v;
}

export function toCsv(rows: string[][]): string {
    return "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** Header cell → field key, by key or label (case and spacing ignored). null = ignore the column. */
export function guessMapping(fields: FieldDef[], header: string[]): (string | null)[] {
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const used = new Set<string>();
    return header.map((h) => {
        const n = norm(h);
        const f = fields.find((x) => !x.hidden && !used.has(x.key) && (norm(x.key) === n || norm(x.label) === n));
        if (!f) return null;
        used.add(f.key);
        return f.key;
    });
}

export type ImportRowResult = { row: number; ok: boolean; errors?: string[]; data?: Record<string, unknown> };

/**
 * Turn rows into record data with a column mapping and validate each row.
 * Relation, person and owner columns are not imported from text (ids only),
 * so a value that is not an id is reported on its row.
 */
export function prepareImport(fields: FieldDef[], rows: string[][], mapping: (string | null)[]): ImportRowResult[] {
    return rows.map((cells, i) => {
        const raw: Record<string, unknown> = {};
        mapping.forEach((key, col) => {
            if (!key) return;
            const value = (cells[col] ?? "").trim();
            if (value === "") return;
            const field = fields.find((f) => f.key === key);
            if (!field) return;
            if (field.type === "person") {
                raw[key] = value; // reported as invalid unless JSON below
                try { raw[key] = JSON.parse(value); } catch { /* keep text */ }
            } else if ((field.type === "record" || field.type === "multiselect") && field.multiple) {
                raw[key] = value.split(/[;,]/).map((v) => v.trim()).filter(Boolean);
            } else raw[key] = value;
        });
        const check = validateRecordData(fields, raw, { mode: "create" });
        return check.ok ? { row: i + 1, ok: true, data: check.data } : { row: i + 1, ok: false, errors: check.errors };
    });
}

export type ExportNames = { person?: (p: PersonValue) => string; ref?: (id: string) => string };

/** Header + one line per record, values as people read them. */
export function recordsToCsv(fields: FieldDef[], recordsData: { data: Record<string, unknown>; owner: string; updatedAt: string }[], names?: ExportNames): string {
    const visible = fields.filter((f) => !f.hidden);
    const rows: string[][] = [[...visible.map((f) => f.label), "Owner", "Updated"]];
    for (const r of recordsData) rows.push([...visible.map((f) => displayValue(f, r.data[f.key], names)), r.owner, r.updatedAt]);
    return toCsv(rows);
}
