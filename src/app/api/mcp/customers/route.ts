import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken, checkIdempotency, saveIdempotencyResponse } from "@/lib/mcp";
import { db } from "@/db";
import { customers } from "@/db/schema";
import { eq, and, desc, isNull } from "drizzle-orm";
import { mcpAccessErrorResponse, mcpCustomerCondition, mcpMayUseCustomer, resolveMcpAgentAccess } from "@/lib/mcp-access";
import { mcpRequestActor } from "@/lib/audit";
import { AreaError, createArea, customerPayload, loadAreaAbouts, publicCustomer, updateArea } from "@/lib/areas";
import { lengthError, NAME_MAX } from "@/lib/input-limits";
import { moduleGuard } from "@/lib/modules-server";

export async function GET(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const companyId = auth.companyToken!.companyId;
    const moduleOff = await moduleGuard(companyId, "customers");
    if (moduleOff) return moduleOff;
    const { searchParams } = new URL(req.url);
    const limit = Math.min(parseInt(searchParams.get("limit") || "100", 10), 500);
    const agentIdParam = searchParams.get("agentId");

    try {
        const access = await resolveMcpAgentAccess(companyId, auth.companyToken!, agentIdParam);
        const conditions = [eq(customers.companyId, companyId), isNull(customers.deletedAt)];
        const scoped = mcpCustomerCondition(access, customers.id);
        if (scoped) conditions.push(scoped);

        const rows = await db.select()
            .from(customers)
            .where(and(...conditions))
            .orderBy(desc(customers.createdAt))
            .limit(limit);

        const abouts = await loadAreaAbouts(companyId, rows);
        return NextResponse.json({ customers: rows.map((row) => publicCustomer(row, abouts.get(row.id))) });
    } catch (err) {
        const denied = mcpAccessErrorResponse(err);
        if (denied) return denied;
        console.error("Error fetching customers:", err);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}

export async function POST(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const companyId = auth.companyToken!.companyId;
    const moduleOff = await moduleGuard(companyId, "customers");
    if (moduleOff) return moduleOff;
    const endpoint = "/api/mcp/customers";

    const { requestHash, cachedResponse, error, status } = await checkIdempotency(req, companyId, endpoint);
    if (error) return NextResponse.json({ error }, { status });
    if (cachedResponse) return NextResponse.json(cachedResponse);

    try {
        const body = await req.json();
        const { name, notes } = body;

        if (!name || typeof name !== "string") {
            return NextResponse.json({ error: "name is required" }, { status: 400 });
        }
        const tooLong = lengthError("name", name, NAME_MAX);
        if (tooLong) return NextResponse.json({ error: tooLong }, { status: 400 });
        const access = await resolveMcpAgentAccess(companyId, auth.companyToken!, body.agentId);

        // Check if customer exists by name to avoid duplicates (naive approach for this example)
        const [existing] = await db.select().from(customers).where(
            and(eq(customers.name, name), eq(customers.companyId, companyId), isNull(customers.deletedAt))
        ).limit(1);

        if (existing && !mcpMayUseCustomer(access, existing.id)) {
            // Upsert-by-name must not let a scoped agent overwrite a customer it cannot see.
            return NextResponse.json({ error: "Customer is outside this agent's scope" }, { status: 403 });
        }
        const caller = { kind: "agent" as const, access, actor: await mcpRequestActor(companyId, auth.companyToken!, body.agentId) };
        const about = typeof notes === "string" && notes.trim() ? notes : undefined;
        const area = existing
            ? await updateArea(companyId, caller, existing.id, { about })
            : await createArea(companyId, caller, { type: body.kind, name, about });
        const customer = await customerPayload(companyId, area.id);
        const res = { message: "Customer saved", customer };
        await saveIdempotencyResponse(companyId, endpoint, requestHash!, res);
        return NextResponse.json(res, { status: existing ? 200 : 201 });
    } catch (err) {
        const denied = mcpAccessErrorResponse(err);
        if (denied) return denied;
        if (err instanceof AreaError) return NextResponse.json({ error: err.message }, { status: err.status });
        console.error("Error creating customer:", err);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
