import { NextRequest, NextResponse } from "next/server";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { agents } from "@/db/schema";
import { companyRouteAccess } from "@/lib/company-access";
import { roleGte } from "@/lib/role-matrix";
import { humanActor } from "@/lib/audit";
import { AgentLifecycleError, reactivateAgent } from "@/lib/agent-lifecycle";

type Params = { params: Promise<{ id: string }> };

function safeAgent(agent: typeof agents.$inferSelect) {
    const { llmApiKeyEncrypted: _e, llmApiKeyVersion: _v, ...safe } = agent;
    void _e;
    void _v;
    return safe;
}

/** POST /api/agents/[id]/reactivate: set a deactivated agent back to active. */
export async function POST(_req: NextRequest, { params }: Params) {
    const access = await companyRouteAccess("member");
    if (access.response) return access.response;
    const { id } = await params;
    const [agent] = await db.select().from(agents).where(and(
        eq(agents.id, id), eq(agents.companyId, access.ctx.companyId), isNull(agents.deletedAt),
    )).limit(1);
    if (!agent) return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    const allowed = roleGte(access.ctx.role, "admin")
        || (Boolean(agent.ownerUserId) && agent.ownerUserId === access.ctx.userId);
    if (!allowed) return NextResponse.json({ error: "Only owners, admins and the agent's owner can reactivate it" }, { status: 403 });
    try {
        const result = await reactivateAgent({
            companyId: access.ctx.companyId, agentId: agent.id, actor: humanActor(access.ctx.userId),
        });
        return NextResponse.json({ agent: safeAgent(result.agent), changed: result.changed, runtime: result.runtime });
    } catch (error) {
        if (error instanceof AgentLifecycleError) {
            return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
        }
        throw error;
    }
}
