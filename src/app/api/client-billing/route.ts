import { NextRequest, NextResponse } from "next/server";
import { companyRouteAccess } from "@/lib/company-access";
import { memberRecordCaller } from "@/lib/records";
import { recordErrorResponse } from "@/lib/records-http";
import { createInvoiceDraft, previewBilling } from "@/lib/client-billing";

/** GET ?customer=<id>: what that customer can be billed for, not on an invoice yet. */
export async function GET(req: NextRequest) {
    const access = await companyRouteAccess("member", { module: "collections" });
    if (access.response) return access.response;
    const customer = req.nextUrl.searchParams.get("customer");
    if (!customer) return NextResponse.json({ error: "customer is required" }, { status: 400 });
    try {
        return NextResponse.json(await previewBilling(access.ctx.companyId, memberRecordCaller(access.ctx), customer));
    } catch (error) {
        return recordErrorResponse(error);
    }
}

/** { customerId, recordIds?, dueDays?, note? }: create the draft invoice and mark its items billed. */
export async function POST(req: NextRequest) {
    const access = await companyRouteAccess("member", { module: "collections" });
    if (access.response) return access.response;
    const body = await req.json().catch(() => null) as { customerId?: unknown; recordIds?: unknown; dueDays?: unknown; note?: unknown } | null;
    if (!body || typeof body.customerId !== "string") return NextResponse.json({ error: "customerId is required" }, { status: 400 });
    const recordIds = Array.isArray(body.recordIds) ? body.recordIds.filter((x): x is string => typeof x === "string").slice(0, 200) : undefined;
    try {
        const result = await createInvoiceDraft(access.ctx.companyId, memberRecordCaller(access.ctx), {
            customerId: body.customerId, recordIds,
            dueDays: typeof body.dueDays === "number" ? body.dueDays : undefined,
            note: typeof body.note === "string" ? body.note.slice(0, 2000) : undefined,
        });
        return NextResponse.json({ invoiceId: result.invoice.id, total: result.total, items: result.items.length }, { status: 201 });
    } catch (error) {
        return recordErrorResponse(error);
    }
}
