import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken, resolveBoundAgentId } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { answerVoiceRequest, VOICE_SDP_LIMIT } from "@/lib/voice-calls";

/** The bridge's answer to a call request: OpenAI's SDP, or why the call could not open. */
export async function POST(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) return mcpAuthErrorResponse(auth);
    const companyId = auth.companyToken!.companyId;
    const agentId = await resolveBoundAgentId(companyId, auth.companyToken!, req.nextUrl.searchParams.get("agentId"));
    if (!agentId) return NextResponse.json({ error: "agentId is required" }, { status: 400 });
    const body = await req.json().catch(() => null) as { id?: unknown; ok?: unknown; sdp?: unknown; sessionId?: unknown; error?: unknown } | null;
    if (!body || typeof body.id !== "string") return NextResponse.json({ error: "id required" }, { status: 400 });
    const answer = body.ok === true && typeof body.sdp === "string" && body.sdp.length <= VOICE_SDP_LIMIT
        ? { ok: true as const, sdp: body.sdp, sessionId: typeof body.sessionId === "string" ? body.sessionId : null }
        : { ok: false as const, error: typeof body.error === "string" && body.error ? body.error.slice(0, 300) : "The agent could not open the call" };
    return NextResponse.json({ ok: answerVoiceRequest(companyId, agentId, body.id, answer) });
}
