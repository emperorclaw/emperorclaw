import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { agents, pipelines, projects, customers } from "@/db/schema";
import { verifyMcpToken, checkIdempotency, saveIdempotencyResponse, resolveAgentId } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { mcpMayReachAgent, mcpMayUseRecord, mcpOutOfScope, mcpRecordCondition, mcpRouteAccess } from "@/lib/mcp-access";
import { and, desc, eq, isNull } from "drizzle-orm";
import { generateMermaid, isPipelineScheduler, parsePipelineContextConfig, parsePipelineSteps, validateForActivation, PIPELINE_SCHEDULERS, PIPELINE_STATUSES, PipelineStatus } from "@/lib/pipelines";
import { closeScheduleStreak, emperorScheduleProblemFor, nextRunAtFor } from "@/lib/pipeline-runs";
import { moduleGuard } from "@/lib/modules-server";
import { keepOperatorValues, operatorFieldsOf, operatorOwnedNotice } from "@/lib/pipeline-operator-edits";

// GET /api/mcp/pipelines — list registered pipelines.
// Filters: ?name= ?status= ?projectId=
export async function GET(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const companyId = auth.companyToken!.companyId;
    const moduleOff = await moduleGuard(companyId, "automations");
    if (moduleOff) return moduleOff;
    const { searchParams } = new URL(req.url);
    const limit = Math.min(parseInt(searchParams.get("limit") || "100", 10), 500);
    const name = searchParams.get("name");
    const status = searchParams.get("status");
    const projectId = searchParams.get("projectId");

    try {
        const conditions = [eq(pipelines.companyId, companyId), isNull(pipelines.deletedAt)];
        if (name) conditions.push(eq(pipelines.name, name));
        if (status) conditions.push(eq(pipelines.status, status));
        if (projectId) conditions.push(eq(pipelines.projectId, projectId));
        const scoped = await mcpRouteAccess(companyId, auth.companyToken!, searchParams.get("agentId"));
        if (scoped.response) return scoped.response;
        const scopeOr = mcpRecordCondition(scoped.access, { projectId: pipelines.projectId, customerId: pipelines.customerId });
        if (scopeOr) conditions.push(scopeOr);

        const rows = await db.select()
            .from(pipelines)
            .where(and(...conditions))
            .orderBy(desc(pipelines.updatedAt))
            .limit(limit);

        return NextResponse.json({ pipelines: rows });
    } catch (err) {
        console.error("Error fetching pipelines:", err);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}

// POST /api/mcp/pipelines — register (or re-register) a pipeline.
//
// Agent-first contract: the agent builds the pipeline in its own runtime,
// then registers it here. Registration is an UPSERT by (company, name) so an
// agent can safely re-register on every boot without creating duplicates.
//
// Body: {
//   name (required), purpose, docMarkdown,
//   trigger: 'cron' | 'event' | 'manual', triggerConfig: { cron | event },
//   steps: [{ name, agentRef?, taskType?, description?, gate? }],
//   runtimeRef, projectId?, customerId?, agentId? (caller — becomes owner),
//   status? ('draft' | 'active' | 'paused' | 'retired'),
//   scheduledBy? ('agent' = you fire the cron from your runtime, the default;
//                 'emperor' = Emperor starts each run on schedule and hands you a task)
// }
// triggerConfig may carry { cron, timezone } (IANA zone; default the company's, else UTC).
// diagramMermaid is ALWAYS generated server-side. Activation requires
// purpose + docMarkdown + at least one step. Fields a person edited in the app
// (operatorFields: schedule, purpose, docMarkdown, steps, context) keep the
// person's values; the response lists them (operatorOwned, ignoredFields).
export async function POST(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const companyId = auth.companyToken!.companyId;
    const moduleOff = await moduleGuard(companyId, "automations");
    if (moduleOff) return moduleOff;
    const endpoint = "/api/mcp/pipelines";

    const { requestHash, cachedResponse, error: idempError, status: idempStatus } = await checkIdempotency(req, companyId, endpoint);
    if (idempError) return NextResponse.json({ error: idempError }, { status: idempStatus });
    if (cachedResponse) return NextResponse.json(cachedResponse);

    try {
        const body = await req.json();
        const {
            name, purpose, docMarkdown,
            trigger = "manual", triggerConfig = {},
            steps: rawSteps = [],
            contextQuery, contextResourceIds, contextTagFilters, contextMaxChars,
            runtimeRef, projectId, customerId, agentId,
            status: requestedStatus,
            scheduledBy: requestedScheduler,
        } = body;

        if (!name || typeof name !== "string" || !name.trim()) {
            return NextResponse.json({ error: "name is required" }, { status: 400 });
        }
        if (!["cron", "event", "manual"].includes(trigger)) {
            return NextResponse.json({ error: "trigger must be one of: cron, event, manual" }, { status: 400 });
        }
        if (requestedStatus && !PIPELINE_STATUSES.includes(requestedStatus as PipelineStatus)) {
            return NextResponse.json({ error: `status must be one of: ${PIPELINE_STATUSES.join(", ")}` }, { status: 400 });
        }

        if (requestedScheduler !== undefined && !isPipelineScheduler(requestedScheduler)) {
            return NextResponse.json({ error: `scheduledBy must be one of: ${PIPELINE_SCHEDULERS.join(", ")}` }, { status: 400 });
        }

        const { steps, error: stepsError } = parsePipelineSteps(rawSteps);
        if (stepsError) {
            return NextResponse.json({ error: stepsError }, { status: 400 });
        }

        let ownerAgentId: string | null = null;
        if (agentId) {
            try {
                ownerAgentId = await resolveAgentId(companyId, agentId);
            } catch {
                return NextResponse.json({ error: `Agent not found: ${agentId}` }, { status: 404 });
            }
            const [owner] = await db.select({ operatingState: agents.operatingState, name: agents.name }).from(agents)
                .where(and(eq(agents.id, ownerAgentId), eq(agents.companyId, companyId), isNull(agents.deletedAt))).limit(1);
            if (owner?.operatingState === "deactivated") {
                return NextResponse.json({ error: `${owner.name} is deactivated. Choose another agent.`, code: "agent_deactivated" }, { status: 409 });
            }
        }

        if (projectId) {
            const [project] = await db.select({ id: projects.id }).from(projects).where(
                and(eq(projects.id, projectId), eq(projects.companyId, companyId), isNull(projects.deletedAt))
            ).limit(1);
            if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
        }
        if (customerId) {
            const [customer] = await db.select({ id: customers.id }).from(customers).where(
                and(eq(customers.id, customerId), eq(customers.companyId, companyId), isNull(customers.deletedAt))
            ).limit(1);
            if (!customer) return NextResponse.json({ error: "Customer not found" }, { status: 404 });
        }

        const contextConfig = parsePipelineContextConfig({
            contextQuery,
            contextResourceIds,
            contextTagFilters,
            contextMaxChars,
        });

        const [existing] = await db.select().from(pipelines).where(
            and(eq(pipelines.companyId, companyId), eq(pipelines.name, name.trim()), isNull(pipelines.deletedAt))
        ).limit(1);

        // What this registration would store; a person's edits in the app win
        // over it (operator-owned fields keep their stored values).
        const owned = existing ? operatorFieldsOf(existing.operatorFields) : [];
        const proposed = {
            trigger: trigger as string,
            triggerConfig: triggerConfig as unknown,
            scheduledBy: (requestedScheduler ?? existing?.scheduledBy ?? "agent") as string,
            purpose: (purpose ?? existing?.purpose ?? null) as string | null,
            docMarkdown: (docMarkdown ?? existing?.docMarkdown ?? null) as string | null,
            stepsJson: steps as unknown,
            contextQuery: contextQuery !== undefined || !existing ? contextConfig.contextQuery : existing.contextQuery,
            contextResourceIds: contextResourceIds !== undefined || !existing ? contextConfig.contextResourceIds as unknown : existing.contextResourceIds,
            contextTagFilters: contextTagFilters !== undefined || !existing ? contextConfig.contextTagFilters as unknown : existing.contextTagFilters,
            contextMaxChars: contextMaxChars !== undefined || !existing ? contextConfig.contextMaxChars : existing.contextMaxChars,
        };
        const sent = new Set(Object.keys(body).map((key) => (key === "steps" ? "stepsJson" : key)));
        const { values: kept, ignored } = existing && owned.length > 0
            ? keepOperatorValues(owned, proposed, existing, sent)
            : { values: proposed, ignored: [] };
        const keptTrigger = kept.trigger;
        const keptTriggerConfig = kept.triggerConfig;
        const diagramMermaid = generateMermaid(keptTrigger, keptTriggerConfig, Array.isArray(kept.stepsJson) ? kept.stepsJson as typeof steps : steps);

        const candidate = {
            purpose: kept.purpose,
            docMarkdown: kept.docMarkdown,
            stepsJson: kept.stepsJson,
        };
        const status = (requestedStatus as PipelineStatus | undefined) ?? existing?.status ?? "draft";
        if (status === "active") {
            const activationError = validateForActivation(candidate);
            if (activationError) {
                return NextResponse.json({ error: activationError }, { status: 422 });
            }
        }

        const scheduledBy = kept.scheduledBy;

        // Scope: an automation's owner gets its tasks (Run now, Emperor's
        // schedule), so naming one is handing it work: only an agent the caller
        // may reach. A restricted caller also keeps to its own projects and
        // customers, and cannot re-register someone else's automation.
        const scoped = await mcpRouteAccess(companyId, auth.companyToken!, null);
        if (scoped.response) return scoped.response;
        if (existing && !mcpMayUseRecord(scoped.access, existing)) return mcpOutOfScope("Pipeline");
        if (!mcpMayUseRecord(scoped.access, { projectId: projectId ?? null, customerId: customerId ?? null })) {
            return NextResponse.json({ error: "That project or customer is outside your scope" }, { status: 403 });
        }
        const resultingOwner = ownerAgentId ?? existing?.ownerAgentId ?? null;
        if (ownerAgentId && !mcpMayReachAgent(scoped.access, ownerAgentId)) {
            return NextResponse.json({ error: "You can't reach that agent: it is outside your scope" }, { status: 403 });
        }
        if (scheduledBy === "emperor" && keptTrigger === "cron") {
            if (resultingOwner && !mcpMayReachAgent(scoped.access, resultingOwner)) {
                return NextResponse.json({ error: "Emperor's schedule would hand tasks to an agent outside your scope" }, { status: 403 });
            }
            const problem = status === "active" ? await emperorScheduleProblemFor(companyId, { trigger: keptTrigger, triggerConfig: keptTriggerConfig, scheduledBy }) : null;
            if (problem) return NextResponse.json({ error: problem }, { status: 422 });
        }
        // Re-registering on boot with the same schedule keeps the pending slot.
        const sameSchedule = existing?.nextRunAt && existing.trigger === keptTrigger && existing.status === status
            && existing.scheduledBy === scheduledBy && JSON.stringify(existing.triggerConfig) === JSON.stringify(keptTriggerConfig);
        const nextRunAt = sameSchedule ? existing.nextRunAt : await nextRunAtFor(companyId, { status, trigger: keptTrigger, triggerConfig: keptTriggerConfig });

        let row;
        let created = false;
        if (existing) {
            [row] = await db.update(pipelines).set({
                purpose: kept.purpose,
                docMarkdown: kept.docMarkdown,
                trigger: keptTrigger,
                triggerConfig: keptTriggerConfig,
                stepsJson: kept.stepsJson,
                diagramMermaid,
                contextQuery: kept.contextQuery,
                contextResourceIds: kept.contextResourceIds,
                contextTagFilters: kept.contextTagFilters,
                contextMaxChars: kept.contextMaxChars,
                runtimeRef: runtimeRef ?? existing.runtimeRef,
                projectId: projectId ?? existing.projectId,
                customerId: customerId ?? existing.customerId,
                ownerAgentId: ownerAgentId ?? existing.ownerAgentId,
                status,
                scheduledBy,
                nextRunAt,
                ...(status !== "paused" ? { pausedReason: null } : {}),
                updatedAt: new Date(),
            }).where(eq(pipelines.id, existing.id)).returning();
        } else {
            created = true;
            [row] = await db.insert(pipelines).values({
                companyId,
                name: name.trim(),
                purpose: candidate.purpose,
                docMarkdown: candidate.docMarkdown,
                trigger,
                triggerConfig,
                stepsJson: steps,
                diagramMermaid,
                contextQuery: contextConfig.contextQuery,
                contextResourceIds: contextConfig.contextResourceIds,
                contextTagFilters: contextConfig.contextTagFilters,
                contextMaxChars: contextConfig.contextMaxChars,
                runtimeRef: runtimeRef ?? null,
                projectId: projectId ?? null,
                customerId: customerId ?? null,
                ownerAgentId,
                status,
                scheduledBy,
                nextRunAt,
                ...(status !== "paused" ? { pausedReason: null } : {}),
                createdByType: "agent",
                createdById: ownerAgentId,
            }).returning();
        }

        const warnings: string[] = [];
        if (status !== "active") {
            const activationError = validateForActivation(candidate);
            if (activationError) warnings.push(`Not activatable yet: ${activationError}`);
        }

        if (existing && status === "active" && existing.status !== "active") await closeScheduleStreak(existing.id);

        const notice = existing ? operatorOwnedNotice(existing.id, owned, ignored) : null;
        if (notice) warnings.push(notice);

        const res = {
            message: created ? "Pipeline registered" : "Pipeline re-registered (updated)",
            pipeline: row,
            warnings,
            ...(owned.length > 0 ? { operatorOwned: owned, ignoredFields: ignored } : {}),
        };
        await saveIdempotencyResponse(companyId, endpoint, requestHash!, res);
        return NextResponse.json(res, { status: created ? 201 : 200 });
    } catch (e) {
        console.error("Pipelines POST Error:", e);
        return NextResponse.json({ error: "Internal server error" }, { status: 500 });
    }
}
