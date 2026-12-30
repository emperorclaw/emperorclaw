import { NextRequest, NextResponse } from "next/server";
import { and, desc, eq, gt, isNotNull, isNull } from "drizzle-orm";
import { db } from "@/db";
import { agents, runtimeNodes } from "@/db/schema";
import { companyRouteAccess } from "@/lib/company-access";
import { resolveAgentId } from "@/lib/mcp";
import { agentUseFor } from "@/lib/agent-access-server";
import { consumeRateLimit } from "@/lib/rate-limit";
import { requestVoiceSession, VOICE_SDP_LIMIT } from "@/lib/voice-calls";
import { AgentDeactivatedError, assertAgentTakesWork } from "@/lib/agent-lifecycle";

/**
 * Opens a voice call with an agent: the caller's WebRTC offer goes to the
 * agent's bridge, which opens the live voice session (the agent's own OpenAI
 * key) and returns OpenAI's answer. Audio then flows phone <-> OpenAI only.
 */
export async function POST(req: NextRequest) {
    const access = await companyRouteAccess("member");
    if (access.response) return access.response;
    const { companyId, userId } = access.ctx;
    const body = await req.json().catch(() => null) as { agentId?: unknown; sdp?: unknown; history?: unknown; language?: unknown } | null;
    if (!body || typeof body.agentId !== "string" || typeof body.sdp !== "string" || !body.sdp.startsWith("v=") || body.sdp.length > VOICE_SDP_LIMIT) {
        return NextResponse.json({ error: "agentId and an SDP offer are required" }, { status: 400 });
    }
    if (!consumeRateLimit({ key: `voice:call:${userId}`, limit: 10, windowMs: 60_000 }).allowed) return NextResponse.json({ error: "Too many calls" }, { status: 429 });
    let agentId: string;
    try { agentId = await resolveAgentId(companyId, body.agentId); } catch { return NextResponse.json({ error: "Agent not found" }, { status: 404 }); }
    if (await agentUseFor(access.ctx, agentId) !== "full") return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    const [agent] = await db.select({ name: agents.name, operatingState: agents.operatingState }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId), isNull(agents.deletedAt))).limit(1);
    if (!agent) return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    try { await assertAgentTakesWork(companyId, agentId, { status: 409 }); }
    catch (error) {
        if (error instanceof AgentDeactivatedError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
        throw error;
    }
    // Calls go through a Hermes bridge that is connected right now.
    const [runtime] = await db.select({ id: runtimeNodes.id, capabilities: runtimeNodes.capabilitiesJson }).from(runtimeNodes).where(and(
        eq(runtimeNodes.companyId, companyId), eq(runtimeNodes.agentId, agentId), isNull(runtimeNodes.deletedAt),
        isNotNull(runtimeNodes.hermesVersion), gt(runtimeNodes.lastSeenAt, new Date(Date.now() - 3 * 60_000)),
    )).orderBy(desc(runtimeNodes.lastSeenAt)).limit(1);
    if (!runtime) return NextResponse.json({ error: `${agent.name} can't take calls right now: calls work with Hermes agents that are online.` }, { status: 409 });
    if (!(Array.isArray(runtime.capabilities) && runtime.capabilities.includes("voice-call-v1"))) {
        return NextResponse.json({ error: `${agent.name}'s Hermes bridge is too old for calls. Update it on its machine (emperor-hermes update).` }, { status: 409 });
    }
    const history = Array.isArray(body.history) ? body.history.slice(-24) : [];
    const answer = await requestVoiceSession({
        companyId, agentId, agentName: agent.name, sdp: body.sdp, history,
        language: typeof body.language === "string" ? body.language.slice(0, 16) : undefined,
    });
    return answer.ok
        ? NextResponse.json({ sdp: answer.sdp, sessionId: answer.sessionId })
        : NextResponse.json({ error: answer.error }, { status: 502 });
}
