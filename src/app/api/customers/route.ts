import { NextRequest, NextResponse } from "next/server";
import { AreaError, createArea, customerPayload, listAreas, listAreaTypes, memberAreaCaller } from "@/lib/areas";
import { companyRouteAccess } from "@/lib/company-access";

/** Areas of every type (clients, products, the company's own), under the path they always had. */
export async function GET(req: NextRequest) {
    const access = await companyRouteAccess("viewer", { module: "customers" });
    if (access.response) return access.response;
    try {
        const params = req.nextUrl.searchParams;
        const [types, areas] = await Promise.all([
            listAreaTypes(access.ctx.companyId),
            listAreas(access.ctx.companyId, memberAreaCaller(access.ctx), { type: params.get("type") ?? undefined, includeArchived: params.get("archived") === "1", limit: 500 }),
        ]);
        return NextResponse.json({ types, customers: areas.map((area) => ({ ...area, kind: area.type })) });
    } catch (error) {
        if (error instanceof AreaError) return NextResponse.json({ error: error.message }, { status: error.status });
        throw error;
    }
}

export async function POST(req: NextRequest) {
    const access = await companyRouteAccess("member", { module: "customers" });
    if (access.response) return access.response;
    try {
        const body = await req.json().catch(() => ({}));
        const area = await createArea(access.ctx.companyId, memberAreaCaller(access.ctx), { type: body.type ?? body.kind, name: body.name, about: body.about ?? body.notes });
        return NextResponse.json({ customer: await customerPayload(access.ctx.companyId, area.id) }, { status: 201 });
    } catch (error) {
        if (error instanceof AreaError) return NextResponse.json({ error: error.message }, { status: error.status });
        console.error("Customer create error:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
