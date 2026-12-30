import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken, resolveAgentId } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { db } from "@/db";
import { threadMessages } from "@/db/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import { broadcastMcpEvent } from "@/lib/pubsub";
import { privateThreadsHiddenFromToken } from "@/lib/thread-access";

async function actor(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) return { error: mcpAuthErrorResponse(auth) };
    const companyId = auth.companyToken!.companyId;
    // Control still answers for a deactivated agent (it delivers the kill and
    // accepts its acknowledgement), so the acting-agent guard is not applied here.
    const bound = auth.companyToken!.agentId || null;
    const requested = new URL(req.url).searchParams.get("agentId");
    let agentId: string | null = bound;
    if (bound) {
        if (requested) {
            const resolved = await resolveAgentId(companyId, requested).catch(() => null);
            if (resolved && resolved !== bound) return { error: NextResponse.json({ error: "Access denied: this token is bound to a different agent" }, { status: 403 }) };
        }
    } else {
        agentId = requested ? await resolveAgentId(companyId, requested) : null;
    }
    if (!agentId) return { error: NextResponse.json({ error: "agentId is required" }, { status: 400 }) };
    return { companyId, agentId };
}
export async function GET(req: NextRequest) {
    try {
        const auth = await actor(req);
        if (auth.error) return auth.error;
        const { companyId, agentId } = auth;
        const commands = await db.select().from(threadMessages).where(and(
            eq(threadMessages.companyId, companyId!), eq(threadMessages.targetAgentId, agentId!),
            // The acting agent (bound, or named by a company-wide token) gets its own private threads' commands.
            privateThreadsHiddenFromToken(companyId!, agentId!),
            eq(threadMessages.senderType, "system"), eq(threadMessages.deliveryState, "queued"),
            sql`${threadMessages.metadataJson}->'runtimeControl'->>'action' IN ('kill', 'replace')`,
        )).orderBy(asc(threadMessages.createdAt), asc(threadMessages.id)).limit(100);
        const messageId = new URL(req.url).searchParams.get("messageId");
        let cancelled = false;
        if (messageId) {
            const [message] = await db.select({ state: threadMessages.deliveryState }).from(threadMessages).where(and(
                eq(threadMessages.companyId, companyId!), eq(threadMessages.id, messageId),
            )).limit(1);
            cancelled = !message || message.state === "cancelled";
        }
        return NextResponse.json({ commands, cancelled });
    } catch (e) {
        const error = e instanceof Error ? e.message : "Control polling failed";
        return NextResponse.json({ error }, { status: error.startsWith("Access denied") ? 403 : 500 });
    }
}
export async function POST(req: NextRequest) {
    try {
        const auth = await actor(req);
        if (auth.error) return auth.error;
        const body = await req.json();
        if (typeof body.commandId !== "string") return NextResponse.json({ error: "commandId required" }, { status: 400 });
        const [message] = await db.update(threadMessages).set({ deliveryState: "resolved", text: "Hermes stopped the previous work and cleared its session. Pending prompts were cancelled." }).where(and(
            eq(threadMessages.companyId, auth.companyId!), eq(threadMessages.targetAgentId, auth.agentId!),
            eq(threadMessages.id, body.commandId), eq(threadMessages.senderType, "system"),
            eq(threadMessages.deliveryState, "queued"),
            sql`${threadMessages.metadataJson}->'runtimeControl'->>'action' IN ('kill', 'replace')`,
        )).returning();
        if (message) broadcastMcpEvent(auth.companyId!, { type: "thread_message", threadId: message.threadId, message });
        return NextResponse.json({ ok: true });
    } catch (e) {
        const error = e instanceof Error ? e.message : "Control acknowledgment failed";
        return NextResponse.json({ error }, { status: error.startsWith("Access denied") ? 403 : 500 });
    }
}
