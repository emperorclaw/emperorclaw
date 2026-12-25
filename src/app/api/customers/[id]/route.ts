import { NextRequest, NextResponse } from "next/server";
import { AreaError, customerPayload, getArea, memberAreaCaller, updateArea } from "@/lib/areas";
import { companyRouteAccess } from "@/lib/company-access";
import { resourceRouteAccess } from "@/lib/resource-access";
import { roleGte } from "@/lib/role-matrix";

type Params = { params: Promise<{ id: string }> };

function failed(error: unknown) {
    if (error instanceof AreaError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error("Customer route error:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
}

export async function GET(_req: NextRequest, { params }: Params) {
    const access = await companyRouteAccess("viewer", { module: "customers" });
    if (access.response) return access.response;
    try {
        return NextResponse.json({ area: await getArea(access.ctx.companyId, memberAreaCaller(access.ctx), (await params).id) });
    } catch (error) {
        return failed(error);
    }
}

/** Rename, change type, rewrite the About text, archive or restore. */
export async function PATCH(req: NextRequest, { params }: Params) {
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    // Restoring reaches an archived one, which resource guards treat as missing: admins only.
    const restoring = body.archived === false;
    const access = restoring ? await companyRouteAccess("admin", { module: "customers" }) : await resourceRouteAccess({ type: "customer", id }, "member", { module: "customers" });
    if (access.response) return access.response;
    if (body.archived === true && !roleGte("resourceRole" in access.ctx ? access.ctx.resourceRole as typeof access.ctx.role : access.ctx.role, "admin")) {
        return NextResponse.json({ error: "Only an admin of it can archive it" }, { status: 403 });
    }
    try {
        const { companyId } = access.ctx;
        await updateArea(companyId, memberAreaCaller(access.ctx), id, { name: body.name, type: body.type, about: body.about ?? body.notes, archived: body.archived });
        return NextResponse.json({ customer: await customerPayload(companyId, id) });
    } catch (error) {
        return failed(error);
    }
}
