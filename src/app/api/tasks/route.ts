import { NextRequest, NextResponse } from "next/server";
import { AgentDeactivatedError } from "@/lib/agent-lifecycle";
import { createTaskForProject, updateTaskForCompany } from "@/lib/openclaw/tasks";
import { serializeTaskWithAssignee } from "@/lib/task-assignee";
import { companyRouteAccess } from "@/lib/company-access";
import { loadResourceFacts, resourceWriteDenied } from "@/lib/resource-access";
import { canWrite, roleGte } from "@/lib/role-matrix";
import { projectForItem } from "@/lib/automation-rules";
import { getRecord, linkTaskToRecord, memberRecordCaller } from "@/lib/records";
import { lengthError, TASK_TITLE_MAX } from "@/lib/input-limits";
import { assignedAgentIds, isRestrictedMember, memberMayAssignAgents, memberMaySeeProjectId } from "@/lib/member-scope";
import { memberMayUseAllAgents } from "@/lib/agent-access-server";
import { ensureDefaultProject } from "@/lib/default-project";
import { humanActor } from "@/lib/audit";

function splitLines(value: unknown) {
    if (Array.isArray(value)) {
        return value.map((item) => String(item).trim()).filter(Boolean);
    }
    if (typeof value !== "string") return [];
    return value.split("\n").map((line) => line.trim()).filter(Boolean);
}

export async function POST(req: NextRequest) {
    // Resource-aware (0.20): the company role is only the floor for reading;
    // writing is decided on the task's project below.
    const access = await companyRouteAccess("viewer");
    if (access.response) return access.response;
    const companyId = access.ctx.companyId;

    try {
        const body = await req.json();
        let projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
        const title = typeof body.title === "string" ? body.title.trim() : "";
        const taskType = typeof body.taskType === "string" && body.taskType.trim() ? body.taskType.trim() : "manual_task";

        // Made from a list row: it goes where the row is filed, so a private client's row never lands in a shared project.
        let recordId: string | null = null;
        if (typeof body.recordId === "string") {
            const found = await getRecord(companyId, memberRecordCaller(access.ctx), body.recordId).catch(() => null);
            if (!found) return NextResponse.json({ error: "Record not found" }, { status: 404 });
            recordId = found.record.id;
            if (!roleGte(access.ctx.role, "member")) return NextResponse.json({ error: "Viewers cannot create tasks" }, { status: 403 });
            projectId = await projectForItem(companyId, projectId || null, found.record) ?? (isRestrictedMember(access.ctx.scope) ? "" : await ensureDefaultProject(companyId, humanActor(access.ctx.userId)));
        }

        // A workspace's first task: no project yet, so it goes into "General"
        // (created once). Restricted members only see their customers' projects,
        // so they still pick one.
        if (!projectId && body.useDefaultProject === true && !isRestrictedMember(access.ctx.scope) && canWrite(access.ctx.role) && title) {
            projectId = await ensureDefaultProject(companyId, humanActor(access.ctx.userId));
        }
        if (!projectId) {
            return NextResponse.json({ error: "projectId is required" }, { status: 400 });
        }
        const project = await loadResourceFacts(companyId, { type: "project", id: projectId });
        if (!project || !(await memberMaySeeProjectId(companyId, access.ctx.scope, projectId))) {
            return NextResponse.json({ error: "Project not found" }, { status: 404 });
        }
        const denied = await resourceWriteDenied(access.ctx, project, "member", "Project");
        if (denied) return denied;
        if (!memberMayAssignAgents(access.ctx.scope, body) || !(await memberMayUseAllAgents(access.ctx, assignedAgentIds(body)))) {
            return NextResponse.json({ error: "Agent not found" }, { status: 404 });
        }
        if (!title) {
            return NextResponse.json({ error: "title is required" }, { status: 400 });
        }
        const titleTooLong = lengthError("title", title, TASK_TITLE_MAX);
        if (titleTooLong) return NextResponse.json({ error: titleTooLong }, { status: 400 });

        const inputJson = {
            title,
            description: typeof body.description === "string" ? body.description.trim() : "",
            goal: typeof body.goal === "string" && body.goal.trim() ? body.goal.trim() : title,
            acceptanceCriteria: splitLines(body.acceptanceCriteria),
            definitionOfDone: typeof body.definitionOfDone === "string" ? body.definitionOfDone.trim() : "",
            deliverables: splitLines(body.deliverables),
            ownerRole: typeof body.ownerRole === "string" ? body.ownerRole.trim() : "",
        };

        const { task } = await createTaskForProject({
            companyId,
            projectId,
            taskType,
            priority: Number(body.priority) || 0,
            proofRequired: Boolean(body.proofRequired),
            humanApprovalRequired: Boolean(body.humanApprovalRequired),
            inputJson,
            assignee: body.assignee !== undefined ? body.assignee : undefined,
            assignedAgentId: body.assignedAgentId || undefined,
            source: "browser_ui",
            actorType: "human",
            actorId: access.ctx.userId,
        });

        if (recordId) await linkTaskToRecord(companyId, recordId, task.id, { type: "human", id: access.ctx.userId });

        if (body.state) {
            const result = await updateTaskForCompany({
                companyId,
                taskId: task.id,
                state: body.state,
                actorType: "human",
                actorId: access.ctx.userId,
            });
            if ("error" in result) {
                return NextResponse.json({ error: result.error }, { status: result.status });
            }
            return NextResponse.json({ task: serializeTaskWithAssignee(result.task) }, { status: 201 });
        }

        return NextResponse.json({ task: serializeTaskWithAssignee(task) }, { status: 201 });
    } catch (error) {
        if (error instanceof AgentDeactivatedError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
        const message = error instanceof Error ? error.message : "Internal Server Error";
        const status = message === "RELATIONSHIP_VIOLATION"
            ? 404
            : message === "Invalid assignee"
                ? 400
                : message.includes("not found")
                    ? 404
                    : 500;
        return NextResponse.json({ error: message === "RELATIONSHIP_VIOLATION" ? "Project not found" : message }, { status });
    }
}
