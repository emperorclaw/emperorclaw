import { NextRequest, NextResponse } from "next/server";
import { companyRouteAccess } from "@/lib/company-access";
import { defineCollection, getCollection, memberRecordCaller, setCollectionAccess, setCollectionArchived } from "@/lib/records";
import { recordErrorResponse } from "@/lib/records-http";

type Params = { params: Promise<{ key: string }> };

export async function GET(_req: NextRequest, { params }: Params) {
    const access = await companyRouteAccess("viewer", { module: "collections" });
    if (access.response) return access.response;
    try {
        const collection = await getCollection(access.ctx.companyId, memberRecordCaller(access.ctx), (await params).key, { includeArchived: true });
        return NextResponse.json({ collection });
    } catch (error) {
        return recordErrorResponse(error);
    }
}

/** Change the schema (same rules as define_collection), { archived } to archive/restore, or { access } to set who sees it. */
export async function PATCH(req: NextRequest, { params }: Params) {
    const access = await companyRouteAccess("admin", { module: "collections" });
    if (access.response) return access.response;
    try {
        const { key } = await params;
        const body = await req.json().catch(() => null) as Record<string, unknown> | null;
        if (!body || typeof body !== "object") return NextResponse.json({ error: "A JSON object body is required" }, { status: 400 });
        const caller = memberRecordCaller(access.ctx);
        if ("access" in body && Object.keys(body).length === 1) {
            return NextResponse.json({ collection: await setCollectionAccess(access.ctx.companyId, caller, key, body.access) });
        }
        if (typeof body.archived === "boolean" && Object.keys(body).length === 1) {
            return NextResponse.json({ collection: await setCollectionArchived(access.ctx.companyId, caller, key, body.archived) });
        }
        const current = await getCollection(access.ctx.companyId, caller, key);
        // Keep the title and stage fields when the new field list still has them.
        const sent = Array.isArray(body.fields) ? (body.fields as { key?: unknown }[]).map((f) => f?.key) : current.fields.map((f) => f.key);
        const result = await defineCollection(access.ctx.companyId, caller, {
            name: current.name, pluralName: current.pluralName, description: current.description, icon: current.icon, fields: current.fields.filter((f) => !f.hidden),
            titleField: sent.includes(current.titleField) ? current.titleField : undefined,
            stageField: current.stageField && sent.includes(current.stageField) ? current.stageField : undefined,
            ...body, key: current.key, scopeType: current.scopeType, scopeId: current.scopeId,
        });
        return NextResponse.json(result);
    } catch (error) {
        return recordErrorResponse(error);
    }
}
