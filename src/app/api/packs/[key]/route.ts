import { NextRequest, NextResponse } from "next/server";
import { companyRouteAccess } from "@/lib/company-access";
import { applyPack, packByKey } from "@/lib/packs";
import { recordErrorResponse } from "@/lib/records-http";

/** Install or upgrade a pack (owners and admins). Safe to repeat. */
export async function POST(_req: NextRequest, { params }: { params: Promise<{ key: string }> }) {
    const access = await companyRouteAccess("admin", { module: "collections" });
    if (access.response) return access.response;
    const { key } = await params;
    if (!packByKey(key)) return NextResponse.json({ error: "Pack not found" }, { status: 404 });
    try {
        return NextResponse.json(await applyPack(access.ctx.companyId, { userId: access.ctx.userId, role: access.ctx.role }, key));
    } catch (error) {
        return recordErrorResponse(error);
    }
}
