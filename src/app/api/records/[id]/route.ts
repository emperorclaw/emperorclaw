import { NextRequest, NextResponse } from "next/server";
import { companyRouteAccess } from "@/lib/company-access";
import { getRecord, labelsForRelationValues, memberRecordCaller, setRecordArchived, updateRecord } from "@/lib/records";
import { recordErrorResponse } from "@/lib/records-http";

type Params = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, { params }: Params) {
    const access = await companyRouteAccess("viewer", { module: "collections" });
    if (access.response) return access.response;
    try {
        const caller = memberRecordCaller(access.ctx);
        const detail = await getRecord(access.ctx.companyId, caller, (await params).id);
        // Names for the ids in relation fields (customers, projects, records), for clients that show them.
        const labels = Object.fromEntries(await labelsForRelationValues(access.ctx.companyId, caller, detail.collection, [detail.record]));
        return NextResponse.json({ ...detail, labels });
    } catch (error) {
        return recordErrorResponse(error);
    }
}

/** { data?, version?, owner?, note?, links? } or { archived }. */
export async function PATCH(req: NextRequest, { params }: Params) {
    const access = await companyRouteAccess("member", { module: "collections" });
    if (access.response) return access.response;
    try {
        const { id } = await params;
        const body = await req.json().catch(() => null) as Record<string, unknown> | null;
        if (!body || typeof body !== "object") return NextResponse.json({ error: "A JSON object body is required" }, { status: 400 });
        const caller = memberRecordCaller(access.ctx);
        if (typeof body.archived === "boolean") {
            return NextResponse.json({ record: await setRecordArchived(access.ctx.companyId, caller, id, body.archived) });
        }
        const result = await updateRecord(access.ctx.companyId, caller, {
            id, data: body.data, version: body.version, owner: body.owner as never, note: body.note, links: body.links as never,
        });
        return NextResponse.json(result);
    } catch (error) {
        return recordErrorResponse(error);
    }
}
