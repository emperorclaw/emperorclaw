import { NextRequest, NextResponse } from "next/server";
import { companyRouteAccess } from "@/lib/company-access";
import { memberRecordCaller, summarizeRecords } from "@/lib/records";
import { parseJsonParam, recordErrorResponse } from "@/lib/records-http";

/** ?groupBy=stage&measures=<json>&where=<json> */
export async function GET(req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
    const access = await companyRouteAccess("viewer", { module: "collections" });
    if (access.response) return access.response;
    try {
        const q = req.nextUrl.searchParams;
        const where = parseJsonParam(q.get("where"));
        const measures = parseJsonParam(q.get("measures"));
        if (where === "__invalid__" || measures === "__invalid__") return NextResponse.json({ error: "where and measures must be JSON" }, { status: 400 });
        const s = await summarizeRecords(access.ctx.companyId, memberRecordCaller(access.ctx), {
            collection: (await params).key, where, measures, groupBy: q.get("groupBy") ?? undefined, search: q.get("search") ?? undefined,
        });
        return NextResponse.json({ groupBy: s.groupBy, measures: s.measures, rows: s.rows });
    } catch (error) {
        return recordErrorResponse(error);
    }
}
