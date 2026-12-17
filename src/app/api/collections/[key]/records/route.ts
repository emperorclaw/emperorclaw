import { NextRequest, NextResponse } from "next/server";
import { companyRouteAccess } from "@/lib/company-access";
import { createRecords, listRecords, memberRecordCaller } from "@/lib/records";
import { parseJsonParam, recordErrorResponse } from "@/lib/records-http";

type Params = { params: Promise<{ key: string }> };

/** ?where=<json filters>&search=&sort=<json>&limit=&cursor=&archived=true */
export async function GET(req: NextRequest, { params }: Params) {
    const access = await companyRouteAccess("viewer", { module: "collections" });
    if (access.response) return access.response;
    try {
        const q = req.nextUrl.searchParams;
        const where = parseJsonParam(q.get("where"));
        const sort = parseJsonParam(q.get("sort"));
        if (where === "__invalid__" || sort === "__invalid__") return NextResponse.json({ error: "where and sort must be JSON" }, { status: 400 });
        const page = await listRecords(access.ctx.companyId, memberRecordCaller(access.ctx), {
            collection: (await params).key, where, sort, search: q.get("search") ?? undefined,
            limit: q.get("limit") ? Number(q.get("limit")) : undefined, cursor: q.get("cursor") ?? undefined,
            includeArchived: q.get("archived") === "true",
        });
        return NextResponse.json({ records: page.records, total: page.total, nextCursor: page.nextCursor });
    } catch (error) {
        return recordErrorResponse(error);
    }
}

/** { data, owner?, links? } for one record, or { records: [...] } for up to 100. */
export async function POST(req: NextRequest, { params }: Params) {
    const access = await companyRouteAccess("member", { module: "collections" });
    if (access.response) return access.response;
    try {
        const body = await req.json().catch(() => null) as Record<string, unknown> | null;
        if (!body || typeof body !== "object") return NextResponse.json({ error: "A JSON object body is required" }, { status: 400 });
        const items = Array.isArray(body.records) ? body.records : [{ data: body.data, owner: body.owner, links: body.links }];
        const created = await createRecords(access.ctx.companyId, memberRecordCaller(access.ctx), (await params).key, items);
        return NextResponse.json({ records: created }, { status: 201 });
    } catch (error) {
        return recordErrorResponse(error);
    }
}
