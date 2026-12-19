import { NextResponse } from "next/server";
import { companyRouteAccess } from "@/lib/company-access";
import { memberMaySeeCustomer } from "@/lib/member-scope";
import { customerRecordGroups, memberRecordCaller } from "@/lib/records";
import { recordErrorResponse } from "@/lib/records-http";

type Params = { params: Promise<{ id: string }> };

/** This customer's records in every collection that points to customers, newest first (5 per collection). */
export async function GET(_req: Request, { params }: Params) {
    const access = await companyRouteAccess("viewer", { module: "collections" });
    if (access.response) return access.response;
    const { id } = await params;
    if (!memberMaySeeCustomer(access.ctx.scope, id)) return NextResponse.json({ error: "Customer not found" }, { status: 404 });
    try {
        return NextResponse.json({ groups: await customerRecordGroups(access.ctx.companyId, memberRecordCaller(access.ctx), id) });
    } catch (error) {
        return recordErrorResponse(error);
    }
}
