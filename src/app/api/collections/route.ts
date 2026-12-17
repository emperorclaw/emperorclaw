import { NextRequest, NextResponse } from "next/server";
import { companyRouteAccess } from "@/lib/company-access";
import { defineCollection, listCollections, memberRecordCaller } from "@/lib/records";
import { recordErrorResponse } from "@/lib/records-http";

/** The collections the signed-in person can see, with visible record counts. */
export async function GET(req: NextRequest) {
    const access = await companyRouteAccess("viewer", { module: "collections" });
    if (access.response) return access.response;
    try {
        const collections = await listCollections(access.ctx.companyId, memberRecordCaller(access.ctx), { includeArchived: req.nextUrl.searchParams.get("includeArchived") === "true" });
        return NextResponse.json({ collections });
    } catch (error) {
        return recordErrorResponse(error);
    }
}

/** Owners and admins define a collection (upsert by key, like define_collection). */
export async function POST(req: NextRequest) {
    const access = await companyRouteAccess("admin", { module: "collections" });
    if (access.response) return access.response;
    try {
        const body = await req.json().catch(() => null);
        const result = await defineCollection(access.ctx.companyId, memberRecordCaller(access.ctx), body);
        return NextResponse.json(result, { status: result.created ? 201 : 200 });
    } catch (error) {
        return recordErrorResponse(error);
    }
}
