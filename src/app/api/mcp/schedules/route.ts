import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { schedules, playbooks, projects, customers } from "@/db/schema";
import { verifyMcpToken, checkIdempotency, saveIdempotencyResponse } from "@/lib/mcp";
import { mcpDenyOutOfScope, mcpRecordCondition, mcpRouteAccess } from "@/lib/mcp-access";
import { and, count, desc, eq, isNull } from "drizzle-orm";
import { randomUUID } from "crypto";
import { moduleGuard } from "@/lib/modules-server";

export async function GET(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const companyId = auth.companyToken!.companyId;
    const moduleOff = await moduleGuard(companyId, "automations");
    if (moduleOff) return moduleOff;
    const { searchParams } = new URL(req.url);
    const rawLimit = parseInt(searchParams.get("limit") || "100", 10);
    const rawPage = parseInt(searchParams.get("page") || "1", 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 2000) : 200;
    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
    const offset = (page - 1) * limit;

    try {
        const scoped = await mcpRouteAccess(companyId, auth.companyToken!, searchParams.get("agentId"));
        if (scoped.response) return scoped.response;
        const whereClause = and(
            eq(schedules.companyId, companyId),
            isNull(schedules.deletedAt),
            mcpRecordCondition(scoped.access, { projectId: schedules.targetProjectId, customerId: schedules.targetCustomerId }),
        );

        const [summary] = await db.select({ total: count() })
            .from(schedules)
            .where(whereClause);

        const rows = await db.select()
            .from(schedules)
            .where(whereClause)
            .orderBy(desc(schedules.createdAt))
            .limit(limit)
            .offset(offset);

        const total = summary?.total ?? 0;

        return NextResponse.json({
            schedules: rows,
            pagination: {
                page,
                limit,
                total,
                totalPages: total === 0 ? 0 : Math.ceil(total / limit),
                hasMore: offset + rows.length < total,
            },
        });
    } catch (err) {
        console.error("Error fetching schedules:", err);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}

export async function POST(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const companyId = auth.companyToken!.companyId;
    const moduleOff = await moduleGuard(companyId, "automations");
    if (moduleOff) return moduleOff;
    // Nothing in Emperor ever ran these rows and no page shows them, so a new
    // one would look saved and never happen. Existing rows stay readable.
    return NextResponse.json({
        error: "Schedules are not run by Emperor. Create an automation instead: the create_automation tool, or POST /api/mcp/pipelines with trigger \"cron\" and scheduledBy \"emperor\".",
        code: "use_automations",
    }, { status: 410 });
}
