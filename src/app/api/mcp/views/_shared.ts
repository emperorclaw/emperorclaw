import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { mcpActor } from "@/lib/audit";
import { mcpRouteAccess } from "@/lib/mcp-access";
import type { ViewCaller } from "@/lib/views";
import { moduleGuard } from "@/lib/modules-server";

/**
 * The caller of a /api/mcp/views request: the token's bound agent (or, for a
 * company-wide token, the agent it names with ?agentId=) with that agent's
 * scope. The REST twin of the view MCP tools, used by the Hermes plugin.
 * Every route answers 403 module_off while the Views module is off.
 *
 * The audit actor and the created_by / updated_by stamps come from the SAME
 * resolution as the scope (resolveMcpAgentAccess), so the agent a view is
 * recorded as built by is exactly the agent later writes are checked against.
 * A write naming no agent never reaches the route: verifyMcpToken refuses it
 * (400, lib/mcp-write-actor.ts), and lib/views.ts refuses it again.
 */
export async function viewMcpCaller(req: NextRequest): Promise<{ companyId: string; caller: ViewCaller; tokenId: string; response?: undefined } | { response: NextResponse }> {
    const auth = await verifyMcpToken(req);
    if (auth.error) return { response: mcpAuthErrorResponse(auth) };
    const token = auth.companyToken!;
    const moduleOff = await moduleGuard(token.companyId, "views");
    if (moduleOff) return { response: moduleOff };
    const scoped = await mcpRouteAccess(token.companyId, token, req.nextUrl.searchParams.get("agentId"));
    if (scoped.response) return { response: scoped.response };
    const actor = mcpActor(scoped.access.agentId, token.id);
    return { companyId: token.companyId, caller: { kind: "agent", access: scoped.access, actor, channel: "rest" }, tokenId: token.id };
}

export async function readJson(req: NextRequest): Promise<Record<string, unknown> | null> {
    const body = await req.json().catch(() => null);
    return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
}
