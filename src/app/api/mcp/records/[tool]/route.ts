import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { mcpRouteAccess } from "@/lib/mcp-access";
import { moduleGuard } from "@/lib/modules-server";
import { callMcpToolInProcess } from "@/lib/mcp-server/call-tool";

/** The collection tools, by their MCP names. */
const RECORD_TOOLS = new Set([
    "list_collections", "get_collection", "define_collection",
    "list_records", "get_record", "summarize_records",
    "create_record", "update_record", "archive_record", "prepare_invoice", "draft_invoice",
]);

/**
 * POST /api/mcp/records/<tool> with the tool's arguments as the JSON body:
 * the REST twin of the collection MCP tools for bridges that speak REST
 * (Hermes). The tool runs in-process through the MCP server, so action
 * permissions ("Create and change collections" asks first, gated stages),
 * the Collections module switch and collection access lists apply exactly as
 * over MCP. The acting agent is the token's bound agent, or ?agentId= on a
 * company-wide token.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ tool: string }> }) {
    const { tool } = await params;
    if (!RECORD_TOOLS.has(tool)) return NextResponse.json({ error: `Unknown collection tool ${tool}. One of: ${[...RECORD_TOOLS].join(", ")}` }, { status: 404 });
    const auth = await verifyMcpToken(req);
    if (auth.error) return mcpAuthErrorResponse(auth);
    const token = auth.companyToken!;
    const moduleOff = await moduleGuard(token.companyId, "collections");
    if (moduleOff) return moduleOff;
    const scoped = await mcpRouteAccess(token.companyId, token, req.nextUrl.searchParams.get("agentId"));
    if (scoped.response) return scoped.response;
    const body = await req.json().catch(() => ({}));
    if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "A JSON object body is required" }, { status: 400 });
    const result = await callMcpToolInProcess(token.companyId, scoped.access.agentId, token.id, tool, body as Record<string, unknown>);
    if (!result.isError) return NextResponse.json(result.json);
    const json = result.json && typeof result.json === "object" ? result.json as Record<string, unknown> : { error: result.text };
    return NextResponse.json("error" in json ? json : { error: json.message ?? result.text }, { status: /not found/i.test(result.text) ? 404 : /approval|ask first|refused|not allowed/i.test(result.text) ? 403 : 400 });
}
