import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken, checkIdempotency, saveIdempotencyResponse } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { finalizeTaskForAgent } from "@/lib/openclaw/tasks";
import { serializeTaskWithAssignee } from "@/lib/task-assignee";
import { mcpMayUseTask, mcpRouteAccess } from "@/lib/mcp-access";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const resolvedParams = await params;
    const companyId = auth.companyToken!.companyId;
    const taskId = resolvedParams.id;
    const endpoint = `/api/mcp/tasks/${taskId}/result`;

    const { requestHash, cachedResponse, error, status } = await checkIdempotency(req, companyId, endpoint);
    if (error) return NextResponse.json({ error }, { status });
    if (cachedResponse) return NextResponse.json(cachedResponse);

    const body = await req.json();
    const { state, outputJson, agentId, comment, approvalRationale, confidence = 0 } = body;

    if (!state || !agentId) {
        return NextResponse.json({ error: "state and agentId are required" }, { status: 400 });
    }

    try {
        // Only the bound agent may report its own result, and only on a task in scope.
        const scoped = await mcpRouteAccess(companyId, auth.companyToken!, agentId);
        if (scoped.response) return scoped.response;
        if (!(await mcpMayUseTask(companyId, scoped.access, taskId))) {
            return NextResponse.json({ error: "Task not found" }, { status: 404 });
        }
        const result = await finalizeTaskForAgent({
            companyId,
            taskId,
            agentId,
            state,
            outputJson,
            comment,
            approvalRationale,
            confidence,
        });

        if ("error" in result) {
            const payload = result.approval
                ? { error: result.error, approval: result.approval }
                : { error: result.error };
            return NextResponse.json(payload, { status: result.status });
        }

        const res = { message: "Task result saved", task: serializeTaskWithAssignee(result.task) };
        await saveIdempotencyResponse(companyId, endpoint, requestHash!, res);
        return NextResponse.json(res);
    } catch (error) {
        const message = error instanceof Error ? error.message : "Internal Server Error";
        const status = message.startsWith("Agent not found") ? 404 : 500;
        return NextResponse.json({ error: message }, { status });
    }
}
