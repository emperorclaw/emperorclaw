import { NextRequest, NextResponse } from "next/server";
import { companyRouteAccess } from "@/lib/company-access";
import { labelsForRelationValues, listRecords, memberRecordCaller, type RecordView } from "@/lib/records";
import { parseJsonParam, recordErrorResponse } from "@/lib/records-http";
import { recordsToCsv } from "@/lib/record-csv";

const EXPORT_MAX = 10_000;

/** The records the person can see (same filters and order as the list), as CSV. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
    const access = await companyRouteAccess("viewer", { module: "collections" });
    if (access.response) return access.response;
    try {
        const q = req.nextUrl.searchParams;
        const where = parseJsonParam(q.get("where"));
        const sort = parseJsonParam(q.get("sort"));
        if (where === "__invalid__" || sort === "__invalid__") return NextResponse.json({ error: "where and sort must be JSON" }, { status: 400 });
        const caller = memberRecordCaller(access.ctx);
        const key = (await params).key;
        const all: RecordView[] = [];
        let cursor: string | undefined;
        let collection;
        do {
            const page = await listRecords(access.ctx.companyId, caller, { collection: key, where, sort, search: q.get("search") ?? undefined, limit: 200, cursor });
            collection = page.collection;
            all.push(...page.records);
            cursor = page.nextCursor ?? undefined;
        } while (cursor && all.length < EXPORT_MAX);
        const labels = await labelsForRelationValues(access.ctx.companyId, caller, collection, all);
        const csv = recordsToCsv(collection.fields, all.map((r) => ({ data: r.data, owner: r.owner.name ?? "", updatedAt: r.updatedAt.slice(0, 10) })), {
            ref: (id) => labels.get(id) ?? id,
            person: (p) => p.id,
        });
        return new NextResponse(csv, {
            headers: {
                "Content-Type": "text/csv; charset=utf-8",
                "Content-Disposition": `attachment; filename="${collection.key}-${new Date().toISOString().slice(0, 10)}.csv"`,
            },
        });
    } catch (error) {
        return recordErrorResponse(error);
    }
}
