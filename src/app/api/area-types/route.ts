import { NextRequest, NextResponse } from "next/server";
import { archiveAreaType, AreaError, defineAreaType, listAreaTypes, memberAreaCaller } from "@/lib/areas";
import { companyRouteAccess } from "@/lib/company-access";

/** What the company organizes its work by (Settings → Organize work). */
export async function GET() {
    const access = await companyRouteAccess("viewer");
    if (access.response) return access.response;
    return NextResponse.json({ types: await listAreaTypes(access.ctx.companyId) });
}

/** Add a type, or change the one with this key. { key, archived: true } removes the company's own type. */
export async function POST(req: NextRequest) {
    const access = await companyRouteAccess("admin");
    if (access.response) return access.response;
    const body = await req.json().catch(() => ({}));
    try {
        const { companyId } = access.ctx;
        const caller = memberAreaCaller(access.ctx);
        if (body.archived === true) await archiveAreaType(companyId, caller, String(body.key ?? ""));
        else await defineAreaType(companyId, caller, body);
        return NextResponse.json({ types: await listAreaTypes(companyId) });
    } catch (error) {
        if (error instanceof AreaError) return NextResponse.json({ error: error.message }, { status: error.status });
        console.error("Area type error:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
