import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken, resolveBoundAgentId } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { broadcastMcpEvent } from "@/lib/pubsub";
import { normalizeExecutionState } from "@/lib/project-workflow";
import { markMessageFailedByRuntime, updateAgentThreadParticipant, updateThreadExecutionState } from "@/lib/control-plane";
import { notifyRuntimeFailure } from "@/lib/notifications";
import { touchAgentLiveness } from "@/lib/lifecycle";
import { mcpTokenMayUseMessageId, mcpTokenMayUseThreadId } from "@/lib/thread-access";

// How long one typing=true keeps the agent shown as working. The Hermes bridge
// refreshes every ~3 s while a turn runs; a 5 s window lapsed on any late beat
// (flaky network, busy bridge thread, long tool call) and the chat looked stuck.
// 20 s rides out several missed refreshes. The window is not what ends the
// indicator: the runtime sends typing=false on every turn exit (resolved,
// failed, requeued, cancelled), which clears typingUntil and the activity line
// immediately below.
const AGENT_TYPING_TTL_MS = 20_000;

export async function POST(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const companyId = auth.companyToken!.companyId;

    try {
        const body = await req.json();
        const { threadId, typing, markRead, agentId, executionState, activity, messageId } = body;

        if (!threadId) return NextResponse.json({ error: "threadId is required" }, { status: 400 });
        if (!agentId) return NextResponse.json({ error: "agentId is required for status updates" }, { status: 400 });

        const resolvedAgentId = (await resolveBoundAgentId(companyId, auth.companyToken!, agentId))!;
        // A person's private direct thread: only a request acting as its agent.
        if (!(await mcpTokenMayUseThreadId(companyId, resolvedAgentId, threadId))
            || !(await mcpTokenMayUseMessageId(companyId, resolvedAgentId, typeof messageId === "string" ? messageId : null))) {
            return NextResponse.json({ error: "Thread not found" }, { status: 404 });
        }
        await touchAgentLiveness(companyId, resolvedAgentId);

        const updates: { lastReadAt?: Date; typingUntil?: Date | null; currentActivity?: string | null } = {};
        if (markRead) updates.lastReadAt = new Date();
        if (typeof typing === 'boolean') {
            updates.typingUntil = typing ? new Date(Date.now() + AGENT_TYPING_TTL_MS) : null;
            // Clear stale activity text the instant typing stops, so a leftover
            // "working (42s)" never lingers after the turn actually ends.
            updates.currentActivity = typing && typeof activity === "string" && activity.trim()
                ? activity.trim().slice(0, 200)
                : null;
        }

        if (Object.keys(updates).length > 0) {
            await updateAgentThreadParticipant(companyId, threadId, resolvedAgentId, updates);

            // Broadcast for UI reactivity
            broadcastMcpEvent(companyId, {
                type: "participant_status",
                threadId,
                participantId: resolvedAgentId,
                typing: !!typing,
                lastReadAt: updates.lastReadAt,
                currentActivity: updates.currentActivity,
            });
        }

        // A runtime that exhausted its retries reports "cancelled" for that one
        // prompt. Older servers silently dropped this (it isn't an execution
        // state), leaving the message "queued" forever with nobody told.
        if (executionState === "cancelled" && typeof messageId === "string" && messageId) {
            const failed = await markMessageFailedByRuntime({
                companyId,
                threadId,
                messageId,
                agentId: resolvedAgentId,
                reason: typeof body.reason === "string" ? body.reason : null,
            });
            if (failed) {
                broadcastMcpEvent(companyId, { type: "thread_message", threadId, message: failed });
                await notifyRuntimeFailure(companyId, failed, resolvedAgentId).catch((error) => {
                    console.warn("Failure notification not sent:", error instanceof Error ? error.message : error);
                });
            }
            return NextResponse.json({ ok: true, failed: Boolean(failed) });
        }

        const derivedState = normalizeExecutionState(executionState)
            || (typeof typing === "boolean" && typing ? "acting" : null)
            || (markRead ? "seen" : null);

        if (derivedState) {
            const updatedMessages = await updateThreadExecutionState({
                companyId,
                threadId,
                actorType: "agent",
                actorId: resolvedAgentId,
                targetState: derivedState,
                // Advance only the dispatched prompt when the runtime supplies
                // its id; follow-ups retain their own queue state.
                messageId: typeof messageId === "string" ? messageId : null,
            });

            for (const updatedMessage of updatedMessages) {
                broadcastMcpEvent(companyId, {
                    type: "thread_message",
                    threadId,
                    message: updatedMessage,
                });
            }
        }

        return NextResponse.json({ ok: true });
    } catch (e: unknown) {
        const message = e instanceof Error ? e.message : "Internal Server Error";
        return NextResponse.json({ error: message }, { status: message.startsWith("Access denied") ? 403 : 500 });
    }
}
