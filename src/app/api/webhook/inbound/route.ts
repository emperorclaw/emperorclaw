import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { chatMessages, messageThreads } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { verifyMcpToken } from "@/lib/mcp";
import { appendThreadMessage, ensureTeamThread } from "@/lib/control-plane";
import { broadcastMcpEvent } from "@/lib/pubsub";
import { parseJsonBody, optionalString } from "@/lib/validation";
import { agentTokenMayUseThread, isPrivateDirectThread } from "@/lib/direct-chat-mode";

const inboundWebhookSchema = z.object({
    event: z.string(),
    message: z.object({
        id: z.string().min(1),
        chat_id: z.string().min(1),
        thread_id: optionalString,
        from_user_id: optionalString,
        text: z.string().min(1),
        timestamp: z.union([z.string(), z.number()]).nullish(),
    }).loose(),
}).loose();

export async function POST(req: NextRequest) {
    try {
        // 1. Verify signature/token using our MCP standard company tokens
        const auth = await verifyMcpToken(req);
        if (auth.error) {
            return NextResponse.json({ error: auth.error, ...(auth.code ? { code: auth.code } : {}) }, { status: auth.status });
        }
        const companyId = auth.companyToken!.companyId;

        const parsed = await parseJsonBody(req, inboundWebhookSchema);
        if (parsed.error !== undefined) {
            return NextResponse.json({ error: parsed.error }, { status: 400 });
        }

        if (parsed.data.event !== "message.created") {
            return NextResponse.json({ error: "Unsupported event" }, { status: 400 });
        }

        // chat_id is required by the schema but only id/thread routing is used below.
        const { id, thread_id, from_user_id, text, timestamp } = parsed.data.message;

        // 2. Dedupe by message.id — scoped to the caller's company, so one
        // tenant can neither drop another tenant's messages by colliding ids
        // nor probe whether a given platform message id exists elsewhere.
        const [existingMessage] = await db.select().from(chatMessages)
            .where(and(
                eq(chatMessages.companyId, companyId),
                eq(chatMessages.platformMessageId, id),
            ))
            .limit(1);

        if (existingMessage) {
            // Idempotent success
            return NextResponse.json({ ok: true, note: "deduplicated" });
        }

        // 3. Transform and Route
        // This inserts the message into Emperor Claw's system-of-record.
        const thread = await ensureTeamThread(companyId);

        // A caller-supplied thread_id must belong to the caller's company —
        // otherwise a token from one tenant could inject messages into another
        // tenant's thread.
        let target: typeof messageThreads.$inferSelect = thread;
        if (thread_id) {
            const [ownedThread] = await db.select().from(messageThreads)
                .where(and(
                    eq(messageThreads.id, thread_id),
                    eq(messageThreads.companyId, companyId),
                ))
                .limit(1);
            // A person's private direct thread reads as missing to any token
            // but one bound to that thread's own agent.
            if (!ownedThread || !agentTokenMayUseThread(ownedThread, auth.companyToken!.agentId)) {
                return NextResponse.json({ error: "Thread not found" }, { status: 404 });
            }
            // Its only human is its owner: nobody may post there as someone else.
            if (isPrivateDirectThread(ownedThread) && (!ownedThread.ownerUserId || from_user_id !== ownedThread.ownerUserId)) {
                return NextResponse.json({ error: "Access denied: only the thread's owner can write in a private chat" }, { status: 403 });
            }
            target = ownedThread;
        }
        const threadId = target.id;

        const newMessage = await appendThreadMessage({
            companyId,
            threadId,
            senderType: "human",
            senderId: from_user_id,
            text,
            platformMessageId: id,
            mirrorToLegacyChat: true,
            createdAt: timestamp ? new Date(timestamp) : new Date(),
        });

        // The thread the message was actually stored in (its audience follows it).
        broadcastMcpEvent(companyId, { type: 'thread_message', thread: target, message: newMessage });

        // 5. Return 200
        return NextResponse.json({ ok: true });

    } catch (error) {
        console.error("Inbound webhook error:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
