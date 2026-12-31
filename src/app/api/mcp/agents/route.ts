import { hireHermesAgent } from "@/lib/hire-hermes-agent";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { verifyMcpToken, resolveAgentId, checkIdempotency, saveIdempotencyResponse } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { mcpAccessForAgent, mcpRouteAccess } from "@/lib/mcp-access";
import { parseJsonBody, optionalString } from "@/lib/validation";
import { AgentInputError, listAgentsForCompany, createAgentForCompany } from "@/lib/agents-crud";
import { normalizeAppearance } from "@/lib/character/model";
import { mcpActor } from "@/lib/audit";
import { NAME_MAX } from "@/lib/input-limits";

const registerAgentSchema = z.object({
    deploymentMode: z.enum(["remote", "local"]).optional(),
    sourceAgentId: z.string().optional(),
    doctrineJson: z.record(z.string(), z.string()).optional(),
    name: z.string().min(1, "name is required").max(NAME_MAX, `name must be at most ${NAME_MAX} characters`),
    role: optionalString,
    avatarUrl: optionalString,
    // null clears the drawn override; anything else must be a valid appearance.
    avatarAppearance: z.unknown().refine((v) => v === undefined || v === null || normalizeAppearance(v) !== null, { message: "Invalid avatarAppearance" }).optional(),
    skillsJson: z.array(z.unknown()).nullish(),
    memory: optionalString,
    modelPolicyJson: z.record(z.string(), z.unknown()).nullish(),
    concurrencyLimit: z.number().int().min(0).nullish(),
    llmProvider: optionalString,
    llmModel: optionalString,
}).loose();

export async function GET(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const companyId = auth.companyToken!.companyId;
    const { searchParams } = new URL(req.url);
    const limit = parseInt(searchParams.get("limit") || "100", 10);

    try {
        // The list still answers for a deactivated agent (and includes it).
        // ?agentId= may be a name: resolve it before the scope lookup, which
        // needs the canonical agent id (an unknown one is a clean 404).
        let requested: string | null = auth.companyToken!.agentId ?? null;
        const requestedParam = searchParams.get("agentId");
        if (!requested && requestedParam) {
            try {
                requested = await resolveAgentId(companyId, requestedParam);
            } catch {
                return NextResponse.json({ error: `Agent not found: ${requestedParam}` }, { status: 404 });
            }
        }
        const access = requested
            ? await mcpAccessForAgent(companyId, requested)
            : (await mcpRouteAccess(companyId, auth.companyToken!, null)).access;
        const rows = await listAgentsForCompany({ companyId, limit, agentIdFilter: access?.allowedAgentIds ?? null });
        return NextResponse.json({ agents: rows });
    } catch (err) {
        console.error("Error fetching agents:", err);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}

export async function POST(req: NextRequest) {
    const authResult = await verifyMcpToken(req);
    if ("error" in authResult) {
        return mcpAuthErrorResponse(authResult);
    }
    const { companyToken } = authResult;
    const companyId = companyToken.companyId;
    // Registering or hiring agents is an owner/admin action: an agent token
    // could otherwise mint an unscoped agent with owner-only settings.
    if (companyToken.agentId) {
        return NextResponse.json({ error: "Access denied: agents cannot create agents" }, { status: 403 });
    }

    const idempotencyResult = await checkIdempotency(req, companyId, "/api/mcp/agents");
    if ("error" in idempotencyResult) {
        return NextResponse.json({ error: idempotencyResult.error }, { status: idempotencyResult.status });
    }
    if ("cachedResponse" in idempotencyResult) {
        return NextResponse.json(idempotencyResult.cachedResponse);
    }
    const { requestHash } = idempotencyResult;

    try {
        const parsed = await parseJsonBody(req, registerAgentSchema);
        if (parsed.error !== undefined) {
            return NextResponse.json({ error: parsed.error }, { status: 400 });
        }
        if (parsed.data.deploymentMode === "local") {
            const sourceAgentId = companyToken.agentId || parsed.data.sourceAgentId;
            if (!sourceAgentId) return NextResponse.json({ error: "sourceAgentId is required" }, { status: 400 });
            const result = await hireHermesAgent({ companyId, name: parsed.data.name, role: parsed.data.role ?? undefined, sourceAgentId, doctrineJson: parsed.data.doctrineJson, accessFrom: "inherit", actor: mcpActor(companyToken.agentId, companyToken.id) });
            await saveIdempotencyResponse(companyId, "/api/mcp/agents", requestHash, result);
            return NextResponse.json(result, { status: 201 });
        }
        const { name, role, skillsJson, memory, modelPolicyJson, concurrencyLimit, avatarUrl, avatarAppearance, llmProvider, llmModel } = parsed.data;
        const agent = await createAgentForCompany({
            companyId,
            name,
            role,
            avatarUrl,
            avatarAppearance,
            skillsJson: skillsJson ?? undefined,
            memory,
            modelPolicyJson: modelPolicyJson ?? undefined,
            concurrencyLimit: concurrencyLimit ?? undefined,
            llmProvider,
            llmModel,
            actorType: "agent",
            actor: mcpActor(companyToken.agentId, companyToken.id),
        });

        const responseObj = { message: "Agent registered", agent };
        await saveIdempotencyResponse(companyId, "/api/mcp/agents", requestHash, responseObj);
        return NextResponse.json(responseObj, { status: 201 });
    } catch (error: unknown) {
        if (error instanceof AgentInputError) return NextResponse.json({ error: error.message }, { status: 400 });
        console.error("MCP Agents Register Error:", error);
        const details = error instanceof Error ? error.message : undefined;
        const responseBody = details
            ? { error: "Internal server error", details }
            : { error: "Internal server error" };
        return NextResponse.json(responseBody, { status: 500 });
    }
}
