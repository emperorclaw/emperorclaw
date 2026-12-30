import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { pipelines } from "@/db/schema";
import { verifyMcpToken } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { mcpAccessForAgent, mcpMayUseRecord } from "@/lib/mcp-access";
import { buildPipelineContextParams } from "@/lib/pipelines";
import { resolveCompanyBrainContext } from "@/lib/resources";
import { and, eq, isNull } from "drizzle-orm";
import { moduleGuard } from "@/lib/modules-server";

// GET /api/mcp/pipelines/[id]/context — resolve the Company Brain Context Pack for one pipeline.
export async function GET(
    req: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const companyId = auth.companyToken!.companyId;
    const moduleOff = await moduleGuard(companyId, "automations");
    if (moduleOff) return moduleOff;
    const { id } = await params;

    const [pipeline] = await db.select().from(pipelines).where(
        and(eq(pipelines.id, id), eq(pipelines.companyId, companyId), isNull(pipelines.deletedAt))
    ).limit(1);

    if (!pipeline || !mcpMayUseRecord(await mcpAccessForAgent(companyId, auth.companyToken!.agentId), pipeline)) {
        return NextResponse.json({ error: "Pipeline not found" }, { status: 404 });
    }

    const context = await resolveCompanyBrainContext({
        companyId,
        ...buildPipelineContextParams(pipeline),
        // Scope the notes to the calling agent when the token is bound to one.
        callerAgentId: auth.companyToken!.agentId ?? null,
    });

    return NextResponse.json({
        pipelineId: pipeline.id,
        pipelineName: pipeline.name,
        contextQuery: pipeline.contextQuery,
        context,
        sourceIds: context.sources.map((source) => source.id),
    });
}
