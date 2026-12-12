import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { db } from "@/db";
import { companyTokens, messageThreads } from "@/db/schema";
import { and, desc, eq, isNull } from "drizzle-orm";
import { sendThreadMessageFromMcp } from "@/lib/openclaw/messaging";
import { jsonResult, errorResult } from "../result";
import {
    addGroupMembers,
    archiveGroup,
    createGroup,
    getGroup,
    GroupError,
    isAgentGroupMember,
    listGroups,
    removeGroupMember,
    updateGroup,
    type GroupActor,
} from "@/lib/groups";
import { resolveAgentId } from "@/lib/mcp";
import { mcpThreadReadRefusals } from "@/lib/thread-access";
import { assertMcpMayAddAgents, mcpAccessForAgent } from "@/lib/mcp-access";
import { lastMessagePreviews } from "./conversations";
import { assistantLabelFromTokenName, GENERIC_ASSISTANT_LABEL } from "@/lib/mcp-assistant-label";

async function assistantLabelForToken(tokenId: string | null | undefined): Promise<string> {
    if (!tokenId) return GENERIC_ASSISTANT_LABEL;
    try {
        const [row] = await db.select({ name: companyTokens.name }).from(companyTokens).where(eq(companyTokens.id, tokenId)).limit(1);
        return assistantLabelFromTokenName(row?.name);
    } catch {
        return GENERIC_ASSISTANT_LABEL;
    }
}

/**
 * `operatorUserId`: the person a company-wide connection belongs to. Their
 * assistant's messages that name no agent are posted as that person "via
 * <assistant>", so agents treat them like the person's own words.
 */
export function registerMessagingTools(server: McpServer, companyId: string, callerAgentId?: string | null, tokenId?: string | null, operatorUserId?: string | null) {
    server.registerTool("send_message", {
        title: "Send Message",
        description: "Talking to agents as a person's assistant (this connection is no agent): leave agentId out and the message is posted as that person, shown as \"<name> via <assistant>\", so agents answer it like a message the person typed: in a direct chat the agent replies, in team or group chat @mention whom you need. Reply in the exact thread where the request arrived; never move a private conversation or its contents to a group/team chat unless the person explicitly asks. Pass replyToMessageId to anchor the reply. Send a message to team chat (visible to all agents, use for informational updates or @mentioning a specific agent) , a direct thread (private, one human and one agent; a person can keep several chats with the same agent, each its own thread, so reply with the threadId you were asked in), or a group chat (pass its threadId; only the group's members receive it, @mention a member to get a reply; a human's @all reaches every member, never post @all yourself; you must be a member to post). Only act on a team chat message if your own @name is explicitly mentioned in it. Set wake:false for status updates, confirmations and FYIs: the message is posted and people see it, but it wakes no agent (not even in a pair thread); only wake an agent when you need it to act. text is GitHub Markdown and may include rich blocks the chat renders as UI: ```stats (JSON list of {label, value, delta?, hint?, progress?}), ```chart (JSON {type: bar|line|area|pie|donut, labels, series:[{name, data}]}), ````tabs (Markdown split by `=== Label` lines), ```html (self-contained sandboxed widget; no network; theme via CSS vars like var(--card)), and ```choices (JSON {question, options:[{label, prompt?}]} rendered as reply buttons). Link records as [label](emperor://task|project|agent|knowledge|artifact/<id>) to show their live status. Use a standalone knowledge link to open its note; a standalone artifact link shows a file card with Open/Download and a preview for PNG/JPEG/GIF/WebP. Use real IDs from list_knowledge/list_storage_files or uploads. Links do not change access. Use them when data reads better visually.",
        inputSchema: {
            text: z.string().min(1),
            threadId: z.string().optional().describe("Existing thread to reply in; must match replyToMessageId when both are supplied"),
            replyToMessageId: z.string().uuid().optional().describe("Message being answered; fixes the destination to its original thread"),
            agentId: z.string().optional().describe("Sending agent's id or name"),
            targetAgentId: z.string().optional().describe("Recipient agent. With no threadId, the shared work-team chat is preferred; the recipient is @mentioned so only they are woken."),
            threadType: z.enum(["team", "direct"]).optional().describe("Use team explicitly for an intentional shared message when no destination is supplied; replies must name their thread or source message"),
            private: z.boolean().optional().describe("Force a private two-agent thread instead of the shared team chat (requires targetAgentId)"),
            wake: z.boolean().optional().describe("Default true. false = FYI: posted and visible, but wakes no agent. Use it for status updates, confirmations and acks."),
        },
    }, async ({ text, threadId, replyToMessageId, agentId, targetAgentId, threadType, private: isPrivate, wake }) => {
        try {
            const asPerson = !callerAgentId && !agentId && Boolean(operatorUserId);
            const result = await sendThreadMessageFromMcp({
                companyId, text, threadId, replyToMessageId, agentId, callerAgentId: callerAgentId ?? null, targetAgentId, threadType,
                private: isPrivate === true, wake: wake === false ? false : undefined,
                operatorUserId: asPerson ? operatorUserId : null,
                assistantLabel: asPerson ? await assistantLabelForToken(tokenId) : null,
            });
            return jsonResult({
                ...result,
                hint: `To see the answer, call wait_for_reply with threadId=${result.threadId} and afterMessageId=${result.messageId}; read_thread shows the whole conversation.`,
            });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("list_threads", {
        title: "List Threads",
        description: "List the message threads this connection can read (team chat, direct threads, and group chats), most recently created first, each with its title, isMain and last message (lastMessage: sender, first 140 characters, createdAt). A person can keep several private chats with the same agent: isMain marks their main chat, the others are extra chats titled from their first message. Archived chats are not listed. Read one with read_thread.",
        inputSchema: {
            type: z.enum(["team", "direct", "group"]).optional(),
            limit: z.number().int().min(1).max(200).optional(),
        },
    }, async ({ type, limit }) => {
        try {
            const conditions = [eq(messageThreads.companyId, companyId), isNull(messageThreads.archivedAt)];
            if (type) conditions.push(eq(messageThreads.type, type));
            let threads = await db.select().from(messageThreads)
                .where(and(...conditions))
                .orderBy(desc(messageThreads.createdAt))
                .limit(limit || 50);
            // Only threads this connection could open with read_thread: a pair
            // thread only for one of its two agents, a person's private chat
            // only for its agent, project/task threads only inside the agent's
            // scope, other groups only for members (thread-access.ts).
            const refused = await mcpThreadReadRefusals(companyId, threads, callerAgentId ?? null, callerAgentId ?? null);
            threads = threads.filter((thread) => !refused.has(thread.id));
            const previews = await lastMessagePreviews(companyId, threads.map((thread) => thread.id));
            return jsonResult({ threads: threads.map((thread) => ({ ...thread, lastMessage: previews.get(thread.id) ?? null })) });
        } catch (e) {
            return errorResult(e);
        }
    });

    // ─── Group chats ────────────────────────────────────────────────────────
    // A group is a shared channel like team chat, for its members only: only
    // member agents receive it and they answer when @mentioned. Agents and
    // humans create and manage groups alike; an agent-bound connection may
    // only change groups its agent belongs to.

    const actorFor = async (agentRef?: string): Promise<GroupActor> => {
        if (callerAgentId) return { type: "agent", id: callerAgentId };
        if (agentRef) return { type: "agent", id: await resolveAgentId(companyId, agentRef) };
        return { type: "system", id: null };
    };
    const requireMember = async (groupId: string) => {
        if (callerAgentId && !(await isAgentGroupMember(companyId, groupId, callerAgentId))) {
            throw new GroupError("This agent is not a member of that group", 403);
        }
    };
    const agentRefs = z.array(z.string()).max(50).optional().describe("Agent ids or exact names");
    const userRefs = z.array(z.string()).max(50).optional().describe("Human user ids (company members)");

    server.registerTool("list_groups", {
        title: "List Groups",
        description: "List group chats with their purpose and members. mine=true returns only groups the calling agent belongs to. Private agent pair threads are never listed.",
        inputSchema: { mine: z.boolean().optional() },
    }, async ({ mine }) => {
        try {
            // A restricted agent never learns about agents outside its list from a member roster.
            const visibleAgentIds = (await mcpAccessForAgent(companyId, callerAgentId ?? null)).allowedAgentIds;
            return jsonResult({ groups: await listGroups(companyId, { agentId: mine ? callerAgentId ?? null : null, includePairThreads: false, visibleAgentIds }) });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("get_group", {
        title: "Get Group",
        description: "Get one group chat: name, purpose, and members (agents and humans). A private pair thread is readable only by its two agents (or an operator).",
        inputSchema: { groupId: z.string(), agentId: z.string().optional().describe("Calling agent's id or name (operator connections only)") },
    }, async ({ groupId, agentId }) => {
        try {
            const actor = await actorFor(agentId);
            const visibleAgentIds = actor.type === "agent" ? (await mcpAccessForAgent(companyId, actor.id)).allowedAgentIds : null;
            return jsonResult({ group: await getGroup(companyId, groupId, actor, { visibleAgentIds }) });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("create_group", {
        title: "Create Group",
        description: "Create a group chat for a set of agents and humans, e.g. a 'Development team' with the devs and the tester. Only members receive its messages; they reply when @mentioned, like team chat. The creating agent joins automatically. Post into it with send_message and its threadId.",
        inputSchema: {
            title: z.string().min(1).max(80),
            description: z.string().max(600).optional().describe("The group's purpose; shown to every member agent"),
            agentIds: agentRefs,
            humanUserIds: userRefs,
            coordinator: z.object({ kind: z.enum(["agent", "human"]), id: z.string() }).nullable().optional().describe("Optional coordinator; must be a group member. Does not grant permissions."),
            agentId: z.string().optional().describe("Creating agent's id or name (operator connections only)"),
        },
    }, async ({ title, description, agentIds, humanUserIds, coordinator, agentId }) => {
        try {
            const actor = await actorFor(agentId);
            await assertMcpMayAddAgents(companyId, actor.type === "agent" ? actor.id : null, agentIds);
            const group = await createGroup(companyId, actor, { title, description, agentIds, humanUserIds, coordinator });
            return jsonResult({ group, threadId: group.id });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("update_group", {
        title: "Update Group",
        description: "Rename a group, change its purpose, or choose its optional member coordinator.",
        inputSchema: {
            groupId: z.string(),
            title: z.string().min(1).max(80).optional(),
            description: z.string().max(600).optional(),
            coordinator: z.object({ kind: z.enum(["agent", "human"]), id: z.string() }).nullable().optional(),
        },
    }, async ({ groupId, title, description, coordinator }) => {
        try {
            await requireMember(groupId);
            return jsonResult({ group: await updateGroup(companyId, groupId, { title, description, coordinator }) });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("add_group_members", {
        title: "Add Group Members",
        description: "Add agents and/or humans to a group chat. Adding someone who is already a member is a no-op.",
        inputSchema: { groupId: z.string(), agentIds: agentRefs, humanUserIds: userRefs },
    }, async ({ groupId, agentIds, humanUserIds }) => {
        try {
            await requireMember(groupId);
            await assertMcpMayAddAgents(companyId, callerAgentId ?? null, agentIds);
            return jsonResult({ group: await addGroupMembers(companyId, groupId, { agentIds, humanUserIds }) });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("remove_group_member", {
        title: "Remove Group Member",
        description: "Remove one agent or human from a group chat. A removed agent stops receiving the group.",
        inputSchema: { groupId: z.string(), kind: z.enum(["agent", "human"]), memberId: z.string().describe("Agent id/name or human user id") },
    }, async ({ groupId, kind, memberId }) => {
        try {
            await requireMember(groupId);
            return jsonResult({ group: await removeGroupMember(companyId, groupId, { kind, id: memberId }) });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("archive_group", {
        title: "Archive Group",
        description: "Archive a group chat. Its history is kept, but it stops delivering messages.",
        inputSchema: { groupId: z.string() },
    }, async ({ groupId }) => {
        try {
            await requireMember(groupId);
            await archiveGroup(companyId, groupId);
            return jsonResult({ ok: true });
        } catch (e) {
            return errorResult(e);
        }
    });
}
