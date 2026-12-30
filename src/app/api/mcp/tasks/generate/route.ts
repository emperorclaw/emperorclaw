import { NextRequest, NextResponse } from "next/server";
import { AgentDeactivatedError } from "@/lib/agent-lifecycle";
import { verifyMcpToken, checkIdempotency, saveIdempotencyResponse } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { createTaskForProject } from "@/lib/openclaw/tasks";
import { getTaskSpecValidationErrors } from "@/lib/openclaw/task-spec";
import { serializeTaskWithAssignee } from "@/lib/task-assignee";
import { mcpMayUseProject, mcpRouteAccess } from "@/lib/mcp-access";

export async function POST(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const companyId = auth.companyToken!.companyId;
    const endpoint = "/api/mcp/tasks/generate";

    const { requestHash, cachedResponse, error: idempError, status } = await checkIdempotency(req, companyId, endpoint);
    if (idempError) return NextResponse.json({ error: idempError }, { status });
    if (cachedResponse) return NextResponse.json(cachedResponse);

    const body = await req.json();
    const {
        projectId,
        taskType,
        templateVersion,
        contractVersion,
        inputJson,
        priority = 0,
        proofRequired = false,
        humanApprovalRequired,
        proofTypesJson = "[]",
        blockedByTaskIds = [],
        taskKind = "standard",
        recurringTaskDefinitionId = null,
        allowUnderspecified = false,
    } = body;

    if (!projectId || !taskType) {
        return NextResponse.json({ error: "projectId and taskType are required" }, { status: 400 });
    }
    const scoped = await mcpRouteAccess(companyId, auth.companyToken!, body.agentId);
    if (scoped.response) return scoped.response;
    if (!mcpMayUseProject(scoped.access, projectId)) {
        return NextResponse.json({ error: "Project is outside this agent's scope" }, { status: 403 });
    }

    if (!allowUnderspecified) {
        const validationErrors = getTaskSpecValidationErrors({
            taskType,
            inputJson: inputJson && typeof inputJson === "object" ? inputJson : {},
        });
        if (validationErrors.length > 0) {
            return NextResponse.json({
                error: "TASK_SPEC_UNDERSPECIFIED",
                details: "Generated tasks must include a specific machine-key taskType plus title, description, acceptanceCriteria or definitionOfDone, and deliverables. Set allowUnderspecified=true only for an intentional draft placeholder.",
                missingFields: validationErrors,
            }, { status: 400 });
        }
    }

    try {
        const { task } = await createTaskForProject({
            companyId,
            projectId,
            recurringTaskDefinitionId,
            taskKind,
            taskType,
            templateVersion,
            contractVersion,
            inputJson,
            priority,
            proofRequired,
            humanApprovalRequired,
            proofTypesJson,
            blockedByTaskIds,
            source: "mcp_api",
        });

        const res = { message: "Task generated", task: serializeTaskWithAssignee(task) };
        await saveIdempotencyResponse(companyId, endpoint, requestHash!, res);
        return NextResponse.json(res, { status: 201 });
    } catch (dbError) {
        if (dbError instanceof AgentDeactivatedError) return NextResponse.json({ error: dbError.message, code: dbError.code }, { status: dbError.status });
        if (dbError instanceof Error && dbError.message === "RELATIONSHIP_VIOLATION") {
            return NextResponse.json({ error: "RELATIONSHIP_VIOLATION", details: "projectId does not exist or belong to this company" }, { status: 400 });
        }
        console.error("DB Error:", dbError);
        return NextResponse.json({ error: "Failed to generate task" }, { status: 500 });
    }
}
