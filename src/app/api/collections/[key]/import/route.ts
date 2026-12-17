import { NextRequest, NextResponse } from "next/server";
import { companyRouteAccess } from "@/lib/company-access";
import { createRecords, getCollection, memberRecordCaller, RECORDS_BULK_MAX } from "@/lib/records";
import { recordErrorResponse } from "@/lib/records-http";
import { CSV_IMPORT_MAX_BYTES, CSV_IMPORT_MAX_ROWS, guessMapping, parseCsv, prepareImport } from "@/lib/record-csv";

/**
 * { csv, mapping?: (fieldKey|null)[], dryRun?: boolean }. The first row is the
 * header. dryRun returns the mapping and every row's errors without writing;
 * otherwise valid rows are created in batches of 100 (each batch all or
 * nothing) and invalid rows are reported, not written.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
    const access = await companyRouteAccess("member", { module: "collections" });
    if (access.response) return access.response;
    try {
        const body = await req.json().catch(() => null) as { csv?: unknown; mapping?: unknown; dryRun?: unknown } | null;
        if (!body || typeof body.csv !== "string") return NextResponse.json({ error: "csv (the file's text) is required" }, { status: 400 });
        if (body.csv.length > CSV_IMPORT_MAX_BYTES) return NextResponse.json({ error: "The file is too large (2 MB at most)" }, { status: 400 });
        const caller = memberRecordCaller(access.ctx);
        const collection = await getCollection(access.ctx.companyId, caller, (await params).key);
        const [header, ...rows] = parseCsv(body.csv);
        if (!header) return NextResponse.json({ error: "The file is empty" }, { status: 400 });
        if (rows.length > CSV_IMPORT_MAX_ROWS) return NextResponse.json({ error: `At most ${CSV_IMPORT_MAX_ROWS} rows per import` }, { status: 400 });
        const writable = new Set(collection.fields.filter((f) => !f.hidden).map((f) => f.key));
        const mapping = Array.isArray(body.mapping) && body.mapping.length === header.length
            ? body.mapping.map((m) => (typeof m === "string" && writable.has(m) ? m : null))
            : guessMapping(collection.fields, header);
        const prepared = prepareImport(collection.fields, rows, mapping);
        const invalid = prepared.filter((r) => !r.ok).map((r) => ({ row: r.row, errors: r.errors }));
        const valid = prepared.filter((r) => r.ok);
        if (body.dryRun) {
            return NextResponse.json({ header, mapping, total: rows.length, valid: valid.length, invalid: invalid.slice(0, 200) });
        }
        let created = 0;
        const failed: { rows: string; error: string }[] = [];
        for (let i = 0; i < valid.length; i += RECORDS_BULK_MAX) {
            const batch = valid.slice(i, i + RECORDS_BULK_MAX);
            try {
                created += (await createRecords(access.ctx.companyId, caller, collection.key, batch.map((r) => ({ data: r.data })))).length;
            } catch (error) {
                failed.push({ rows: `${batch[0].row}-${batch[batch.length - 1].row}`, error: error instanceof Error ? error.message : String(error) });
            }
        }
        return NextResponse.json({ created, invalid: invalid.slice(0, 200), failedBatches: failed });
    } catch (error) {
        return recordErrorResponse(error);
    }
}
