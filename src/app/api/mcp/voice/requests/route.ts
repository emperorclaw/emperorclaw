import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken, resolveBoundAgentId } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { nextVoiceRequests } from "@/lib/voice-calls";

export const dynamic = "force-dynamic";

/** The agent's bridge waits here (up to ~25 s) for calls to open. Bridges only connect out. */
export async function GET(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) return mcpAuthErrorResponse(auth);
    const companyId = auth.companyToken!.companyId;
    const agentId = await resolveBoundAgentId(companyId, auth.companyToken!, req.nextUrl.searchParams.get("agentId"));
    if (!agentId) return NextResponse.json({ error: "agentId is required" }, { status: 400 });
    const wait = Math.min(Math.max(Number(req.nextUrl.searchParams.get("waitMs") ?? 25_000) || 0, 0), 25_000);
    const requests = await nextVoiceRequests(companyId, agentId, wait, req.signal);
    return NextResponse.json({ requests: requests.map(({ id, sdp, history, agentName, language }) => ({ id, sdp, history, agentName, language })) },
        { headers: { "Cache-Control": "no-store" } });
}
