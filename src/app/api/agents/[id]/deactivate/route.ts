import { NextRequest, NextResponse } from "next/server";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { agents } from "@/db/schema";
import { companyRouteAccess } from "@/lib/company-access";
import { roleGte } from "@/lib/role-matrix";
import { humanActor } from "@/lib/audit";
import {
    AgentLifecycleError, OPERATING_STATE_REASON_MAX, deactivateAgent, deactivationImpact,
} from "@/lib/agent-lifecycle";

type Params = { params: Promise<{ id: string }> };

function safeAgent(agent: typeof agents.$inferSelect) {
    const { llmApiKeyEncrypted: _e, llmApiKeyVersion: _v, ...safe } = agent;
    void _e;
    void _v;
    return safe;
}

async function loadAgent(companyId: string, agentId: string) {
    const [agent] = await db.select().from(agents).where(and(
        eq(agents.id, agentId), eq(agents.companyId, companyId), isNull(agents.deletedAt),
    )).limit(1);
    return agent ?? null;
}

function mayDeactivate(viewer: { userId: string; role: string }, agent: { ownerUserId: string | null }): boolean {
    return roleGte(viewer.role as Parameters<typeof roleGte>[0], "admin")
        || (Boolean(agent.ownerUserId) && agent.ownerUserId === viewer.userId);
}

/** GET /api/agents/[id]/deactivate: what deactivating this agent would pause or release. */
export async function GET(_req: NextRequest, { params }: Params) {
    const access = await companyRouteAccess("member");
    if (access.response) return access.response;
    const { id } = await params;
    const agent = await loadAgent(access.ctx.companyId, id);
    if (!agent) return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    if (!mayDeactivate(access.ctx, agent)) return NextResponse.json({ error: "Only owners, admins and the agent's owner can deactivate it" }, { status: 403 });
    return NextResponse.json({ impact: await deactivationImpact(access.ctx.companyId, agent.id) });
}

/** POST /api/agents/[id]/deactivate: deactivate the agent, optionally with a reason. */
export async function POST(req: NextRequest, { params }: Params) {
    const access = await companyRouteAccess("member");
    if (access.response) return access.response;
    const { id } = await params;
    const agent = await loadAgent(access.ctx.companyId, id);
    if (!agent) return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    if (!mayDeactivate(access.ctx, agent)) return NextResponse.json({ error: "Only owners, admins and the agent's owner can deactivate it" }, { status: 403 });
    const body = await req.json().catch(() => ({})) as { reason?: unknown };
    if (body.reason !== undefined && body.reason !== null && typeof body.reason !== "string") {
        return NextResponse.json({ error: "reason must be a string" }, { status: 400 });
    }
    const reason = typeof body.reason === "string" ? body.reason.slice(0, OPERATING_STATE_REASON_MAX) : null;
    try {
        const result = await deactivateAgent({
            companyId: access.ctx.companyId, agentId: agent.id, actor: humanActor(access.ctx.userId), reason,
        });
        return NextResponse.json({ agent: safeAgent(result.agent), changed: result.changed, runtime: result.runtime });
    } catch (error) {
        if (error instanceof AgentLifecycleError) {
            return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
        }
        throw error;
    }
}
