export const dynamic = "force-dynamic";

// Web API for the pipelines registry UI.
import { NextRequest, NextResponse } from "next/server";
import { AreaError } from "@/lib/areas";
import { createRule, RuleError } from "@/lib/automation-rules";
import { memberMayUseAllAgents } from "@/lib/agent-access-server";
import { memberRecordCaller } from "@/lib/records";
import { recordsWriteDenied } from "@/lib/resource-access";
import { companyRouteAccess } from "@/lib/company-access";
import { isRestrictedMember, memberMayAssignAgents, memberMaySeeRecord, memberAgentCondition, memberCustomerCondition, memberProjectCondition, memberRecordCondition } from "@/lib/member-scope";
import { db } from "@/db";
import { pipelines, pipelineRuns, agents, projects, customers } from "@/db/schema";
import { eq, desc, and, isNull, inArray } from "drizzle-orm";

export async function GET() {
    try {
        const access = await companyRouteAccess("viewer", { module: "automations" });
        if (access.response) return access.response;
        const companyId = access.ctx.companyId;

        const pipelineList = await db.select().from(pipelines)
            .where(and(eq(pipelines.companyId, companyId), isNull(pipelines.deletedAt),
                memberRecordCondition(access.ctx.scope, { projectId: pipelines.projectId, customerId: pipelines.customerId })))
            .orderBy(desc(pipelines.updatedAt));

        const pipelineIds = pipelineList.map(p => p.id);
        const recentRuns = pipelineIds.length > 0
            ? await db.select().from(pipelineRuns)
                .where(and(eq(pipelineRuns.companyId, companyId), inArray(pipelineRuns.pipelineId, pipelineIds)))
                .orderBy(desc(pipelineRuns.startedAt))
                .limit(200)
            : [];

        const agentList = await db.select({ id: agents.id, name: agents.name }).from(agents)
            .where(and(eq(agents.companyId, companyId), isNull(agents.deletedAt), memberAgentCondition(access.ctx.scope, agents.id)));
        const projectList = await db.select({ id: projects.id, goal: projects.goal }).from(projects)
            .where(and(eq(projects.companyId, companyId), isNull(projects.deletedAt), memberProjectCondition(access.ctx.scope, { id: projects.id, customerId: projects.customerId })));
        const customerList = await db.select({ id: customers.id, name: customers.name }).from(customers)
            .where(and(eq(customers.companyId, companyId), isNull(customers.deletedAt), memberCustomerCondition(access.ctx.scope, customers.id)));

        return NextResponse.json({
            pipelines: pipelineList,
            runs: recentRuns,
            agentsMap: Object.fromEntries(agentList.map(a => [a.id, a.name])),
            projectsMap: Object.fromEntries(projectList.map(p => [p.id, p.goal])),
            customersMap: Object.fromEntries(customerList.map(c => [c.id, c.name])),
        });
    } catch (error) {
        console.error("Error fetching pipelines data:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}

/** POST /api/pipelines - a simple rule: when something happens, someone gets a task (lib/automation-rules.ts). */
export async function POST(req: NextRequest) {
    const access = await companyRouteAccess("member", { module: "automations" });
    if (access.response) return access.response;
    const { ctx } = access;
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return NextResponse.json({ error: "A JSON object body is required" }, { status: 400 });
    const areaId = typeof body.areaId === "string" && body.areaId ? body.areaId : null;
    if (isRestrictedMember(ctx.scope) && !areaId) return NextResponse.json({ error: "Choose which one this is for" }, { status: 400 });
    if (areaId) {
        const filed = { projectId: null, customerId: areaId };
        if (!/^[0-9a-f-]{36}$/i.test(areaId) || !(await memberMaySeeRecord(ctx.companyId, ctx.scope, filed))) return NextResponse.json({ error: "Not found" }, { status: 404 });
        const denied = await recordsWriteDenied(ctx, [filed], "member", "Automation");
        if (denied) return denied;
    }
    if (typeof body.agentId === "string" && (!memberMayAssignAgents(ctx.scope, { assignedAgentId: body.agentId }) || !(await memberMayUseAllAgents(ctx, [body.agentId])))) {
        return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    }
    try {
        const row = await createRule(ctx.companyId, memberRecordCaller(ctx), { type: "human", id: ctx.userId }, { name: body.name, instructions: body.instructions, when: body.when, agentId: body.agentId, userId: body.userId, askFirst: body.askFirst, areaId });
        return NextResponse.json({ pipeline: row }, { status: 201 });
    } catch (error) {
        if (error instanceof RuleError || error instanceof AreaError) return NextResponse.json({ error: error.message }, { status: error.status });
        console.error("Automation create error:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
