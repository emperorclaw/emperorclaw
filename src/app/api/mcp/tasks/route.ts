import { NextRequest, NextResponse } from "next/server";
import { AgentDeactivatedError } from "@/lib/agent-lifecycle";
import { z } from "zod";
import { verifyMcpToken, checkIdempotency, saveIdempotencyResponse, resolveAgentId } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { getPendingApprovalSummaryForTaskIds } from "@/lib/project-workflow";
import { createTaskForProject, listTasksForCompany } from "@/lib/openclaw/tasks";
import { getTaskSpecValidationErrors } from "@/lib/openclaw/task-spec";
import { parseJsonBody, optionalString } from "@/lib/validation";
import { serializeTaskWithAssignee } from "@/lib/task-assignee";
import { loadAgentScopeContext, isProjectAllowed } from "@/lib/agent-scope";
import { assertMcpMayAssign, mcpAccessErrorResponse, mcpAccessForAgent, mcpRouteAccess } from "@/lib/mcp-access";
import { lengthError, TASK_TITLE_MAX } from "@/lib/input-limits";

const createTaskSchema = z.object({
    projectId: z.string().min(1, "projectId is required"),
    taskType: z.string().min(1, "taskType is required"),
    templateVersion: optionalString,
    contractVersion: optionalString,
    inputJson: z.record(z.string(), z.unknown()).nullish(),
    title: optionalString,
    description: optionalString,
    acceptanceCriteria: z.unknown().optional(),
    definitionOfDone: z.unknown().optional(),
    deliverables: z.unknown().optional(),
    blockedReason: optionalString,
    goal: optionalString,
    ownerRole: optionalString,
    priority: z.number().int().default(0),
    proofRequired: z.boolean().default(false),
    humanApprovalRequired: z.boolean().nullish(),
    proofTypesJson: z.union([z.string(), z.array(z.unknown())]).default("[]"),
    blockedByTaskIds: z.array(z.string()).default([]),
    taskKind: z.string().default("standard"),
    recurringTaskDefinitionId: optionalString.default(null),
    allowUnderspecified: z.boolean().default(false),
    assignee: z.unknown().optional(),
    assignedAgentId: optionalString,
    agentId: optionalString,
}).loose();

export async function GET(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const companyId = auth.companyToken!.companyId;
    const { searchParams } = new URL(req.url);
    const limit = Math.min(parseInt(searchParams.get("limit") || "100", 10), 500);
    const stateParam = searchParams.get("state");
    const projectId = searchParams.get("projectId");
    const agentIdParam = searchParams.get("agentId");
    const assignedAgentId = searchParams.get("assignedAgentId");

    try {
        const scoped = await mcpRouteAccess(companyId, auth.companyToken!, agentIdParam);
        if (scoped.response) return scoped.response;
        // The assignee filter accepts an id or a name (company-scoped). An
        // unknown agent is a caller error, never an internal 500.
        let resolvedAssignedAgentId: string | null = null;
        if (assignedAgentId) {
            try {
                resolvedAssignedAgentId = await resolveAgentId(companyId, assignedAgentId);
            } catch {
                return NextResponse.json({ error: "Agent not found" }, { status: 400 });
            }
        }
        const { allowedProjectIds } = scoped.access;
        if (projectId) {
            // Caller explicitly asked for one project — 404 if it's out of scope,
            // rather than silently returning an empty list for an explicit ask.
            if (!isProjectAllowed(allowedProjectIds, projectId)) {
                return NextResponse.json({ error: "Project not found" }, { status: 404 });
            }
        }
        const rows = await listTasksForCompany({
            companyId,
            limit,
            state: stateParam,
            projectId,
            assignedAgentId: resolvedAssignedAgentId,
            projectIdFilter: projectId ? null : allowedProjectIds,
        });

        const approvalSummary = await getPendingApprovalSummaryForTaskIds(
            companyId,
            rows.map((task) => task.id),
        );

        return NextResponse.json({
            tasks: rows.map((task) => {
                const summary = approvalSummary.get(task.id);
                return {
                    ...serializeTaskWithAssignee(task),
                    approvalSummary: {
                        total: summary?.total || 0,
                        pending: summary?.pending || 0,
                        latestPendingApprovalId: summary?.latestApprovalId || null,
                    },
                };
            }),
        });
    } catch (err) {
        if (err instanceof Error && err.message === "Invalid state") {
            return NextResponse.json({ error: "Invalid state" }, { status: 400 });
        }
        console.error("Error fetching tasks:", err);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}

export async function POST(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const companyId = auth.companyToken!.companyId;
    const endpoint = "/api/mcp/tasks";

    const { requestHash, cachedResponse, error: idempError, status } = await checkIdempotency(req, companyId, endpoint);
    if (idempError) return NextResponse.json({ error: idempError }, { status });
    if (cachedResponse) return NextResponse.json(cachedResponse);

    const parsed = await parseJsonBody(req, createTaskSchema);
    if (parsed.error !== undefined) {
        return NextResponse.json({ error: parsed.error }, { status: 400 });
    }
    const {
        projectId,
        taskType,
        templateVersion,
        contractVersion,
        inputJson,
        title,
        description,
        acceptanceCriteria,
        definitionOfDone,
        deliverables,
        blockedReason,
        goal,
        ownerRole,
        priority,
        proofRequired,
        humanApprovalRequired,
        proofTypesJson,
        blockedByTaskIds,
        taskKind,
        recurringTaskDefinitionId,
        allowUnderspecified,
        assignee,
        assignedAgentId,
        agentId,
    } = parsed.data;

    let actorAgentId: string | null = null;
    const actorIdentity = auth.companyToken!.agentId || agentId;
    if (actorIdentity) {
        try {
            actorAgentId = await resolveAgentId(companyId, actorIdentity);
            const { allowedProjectIds } = await loadAgentScopeContext(companyId, actorAgentId);
            if (!isProjectAllowed(allowedProjectIds, projectId)) {
                return NextResponse.json({ error: "Project is outside this agent's scope" }, { status: 403 });
            }
        } catch {
            return NextResponse.json({ error: "Agent not found" }, { status: 404 });
        }
    } else {
        // A token bound to an agent creates the task as that agent, so the
        // wake-on-assignment skips self-assignment and stall escalation can find
        // the creator.
        actorAgentId = auth.companyToken!.agentId || null;
    }
    // Creating work for another agent: it must be one the actor may work with.
    try {
        await assertMcpMayAssign(companyId, await mcpAccessForAgent(companyId, actorAgentId), { assignee, assignedAgentId });
    } catch (error) {
        const denied = mcpAccessErrorResponse(error);
        if (denied) return denied;
        throw error;
    }

    const inputPayload = {
        ...(inputJson && typeof inputJson === "object" ? inputJson : {}),
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
        ...(definitionOfDone ? { definitionOfDone } : {}),
        ...(deliverables !== undefined ? { deliverables } : {}),
        ...(blockedReason ? { blockedReason } : {}),
        ...(goal ? { goal } : {}),
        ...(ownerRole ? { ownerRole } : {}),
    };

    const titleTooLong = lengthError("title", inputPayload.title, TASK_TITLE_MAX);
    if (titleTooLong) return NextResponse.json({ error: titleTooLong }, { status: 400 });

    if (!allowUnderspecified) {
        const validationErrors = getTaskSpecValidationErrors({
            taskType,
            inputJson: inputPayload,
        });
        if (validationErrors.length > 0) {
            return NextResponse.json({
                error: "TASK_SPEC_UNDERSPECIFIED",
                details: "Tasks must include a specific machine-key taskType plus title, description, acceptanceCriteria or definitionOfDone, and deliverables. Set allowUnderspecified=true only for an intentional draft placeholder.",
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
            inputJson: inputPayload,
            priority,
            proofRequired,
            humanApprovalRequired: humanApprovalRequired ?? undefined,
            proofTypesJson,
            blockedByTaskIds,
            assignee,
            assignedAgentId,
            source: "mcp_api",
            actorType: actorAgentId ? "agent" : "system",
            actorId: actorAgentId,
        });

        const res = { message: "Task generated", task: serializeTaskWithAssignee(task) };
        await saveIdempotencyResponse(companyId, endpoint, requestHash!, res);
        return NextResponse.json(res, { status: 201 });
    } catch (dbError) {
        if (dbError instanceof AgentDeactivatedError) return NextResponse.json({ error: dbError.message, code: dbError.code }, { status: dbError.status });
        if (dbError instanceof Error && dbError.message === "RELATIONSHIP_VIOLATION") {
            return NextResponse.json({ error: "RELATIONSHIP_VIOLATION", details: "projectId does not exist or belong to this company" }, { status: 400 });
        }
        const message = dbError instanceof Error ? dbError.message : "Failed to generate task";
        const routeStatus = message === "Invalid assignee" ? 400 : message.includes("not found") ? 404 : 500;
        console.error("DB Error:", dbError);
        return NextResponse.json({ error: message }, { status: routeStatus });
    }
}
