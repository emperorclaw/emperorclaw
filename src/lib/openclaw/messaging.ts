import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { agentTokenMayUseThread, isPrivateDirectThread } from "@/lib/direct-chat-mode";
import { db } from "@/db";
import { agents, companies, messageThreads, threadMessages, threadParticipants } from "@/db/schema";
import { appendThreadMessage, currentAgentStreak, ensureDirectThread, ensureTeamThread, VIA_ASSISTANT_KEY } from "@/lib/control-plane";
import { resolveAgentId } from "@/lib/mcp";
import { BOUND_AGENT_MISMATCH, McpUnreachableAgentError, mcpAccessForAgent, mcpMayReachAgent, mcpMayUseThread } from "@/lib/mcp-access";
import { broadcastMcpEvent } from "@/lib/pubsub";
import { ensureAgentPairThread, GROUP_THREAD_TYPE, isAgentGroupMember, isAgentPairThread, joinGroupAsHuman, pairThreadCounterpart } from "@/lib/groups";
import { agentLoopHardCap, agentPairLoopHardCap, mentionedAgentIds, NO_WAKE_KEY, unreachableMentionsOf } from "@/lib/message-routing";
import { ChatArchivedError } from "@/lib/multi-chat";
import { assertAgentTakesWork } from "@/lib/agent-lifecycle";

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** The thread a message belongs to, company-scoped. Null when unknown. */
async function sourceThreadId(companyId: string, messageId: string): Promise<string | null> {
  if (!isUuid(messageId)) return null;
  const [source] = await db.select({ threadId: threadMessages.threadId }).from(threadMessages).where(and(
    eq(threadMessages.id, messageId),
    eq(threadMessages.companyId, companyId),
  )).limit(1);
  return source?.threadId ?? null;
}

/**
 * Shared group chats (work teams) that BOTH agents belong to, excluding private
 * pair threads and archived groups. Used for team-first peer messaging.
 */
async function commonTeamThreads(companyId: string, agentA: string, agentB: string) {
  const rows = await db.select({
    id: messageThreads.id,
    description: messageThreads.description,
    createdByType: messageThreads.createdByType,
  }).from(messageThreads)
    .innerJoin(threadParticipants, and(
      eq(threadParticipants.threadId, messageThreads.id),
      eq(threadParticipants.companyId, companyId),
      eq(threadParticipants.participantType, "agent"),
      inArray(threadParticipants.participantId, [agentA, agentB]),
    ))
    .where(and(
      eq(messageThreads.companyId, companyId),
      eq(messageThreads.type, GROUP_THREAD_TYPE),
      isNull(messageThreads.archivedAt),
    ))
    .groupBy(messageThreads.id, messageThreads.description, messageThreads.createdByType)
    // Exactly the two agents (both deduped) belong to the thread.
    .having(sql`count(distinct ${threadParticipants.participantId}) = 2`);
  return rows.filter((row) => !isAgentPairThread(row));
}

/**
 * Pick the shared work-team chat for an agent→agent send that named a recipient
 * but no thread. Prefers the unique common team; when several are shared, only a
 * uniquely identified organization work team is used, otherwise the caller must
 * choose (or go private) — an arbitrary team is never picked.
 */
async function pickSharedTeamThread(companyId: string, agentA: string, agentB: string): Promise<string | null> {
  const common = await commonTeamThreads(companyId, agentA, agentB);
  if (common.length === 0) return null;
  if (common.length === 1) return common[0].id;
  const [company] = await db.select({ organizationJson: companies.organizationJson })
    .from(companies).where(eq(companies.id, companyId)).limit(1);
  const orgTeamIds = new Set<string>(company?.organizationJson?.teamIds ?? []);
  const orgCommon = common.filter((thread) => orgTeamIds.has(thread.id));
  if (orgCommon.length === 1) return orgCommon[0].id;
  throw new Error("This agent shares more than one team chat with the recipient; pass threadId to choose one, or private: true");
}

/** Ensure the recipient is @mentioned so only they are woken in a shared room. */
async function ensureTargetMention(companyId: string, text: string, targetAgentId: string): Promise<string> {
  const [agent] = await db.select({ id: agents.id, name: agents.name }).from(agents).where(and(
    eq(agents.id, targetAgentId),
    eq(agents.companyId, companyId),
  )).limit(1);
  if (!agent?.name) return text;
  // A one-agent roster cannot judge whether a short alias is ambiguous, so only
  // exact/full names count here; otherwise the full name is prepended.
  if (mentionedAgentIds(text, [{ id: agent.id, name: agent.name }], { tokenAliases: false }).has(agent.id)) return text;
  return `@${agent.name} ${text}`;
}

/**
 * May this agent (null: a company-wide token acting as no agent) post in this
 * existing thread? Throws the same errors send_message returns. Also used to
 * validate the thread an approval card goes to (lib/approval-card.ts).
 */
export async function assertAgentMayPostInThread(companyId: string, thread: typeof messageThreads.$inferSelect, senderId: string | null): Promise<void> {
  // A person's private direct thread reads as missing to anyone but its own
  // agent. The sender is the acting agent: a bound token's own agent
  // (enforced by the caller), or the agent a company-wide token sends as.
  if (!agentTokenMayUseThread(thread, senderId)
    || (isPrivateDirectThread(thread) && senderId && senderId !== thread.directAgentId)) {
    throw new Error("Thread not found");
  }

  // A project/task thread is reachable only inside the sender's data scope.
  if (!(await mcpMayUseThread(companyId, await mcpAccessForAgent(companyId, senderId), thread))) {
    throw new Error("Thread not found");
  }

  // Only members talk in a group: an outside agent would never see the
  // replies, and the members never asked for it.
  if (thread.type === GROUP_THREAD_TYPE) {
    if (thread.archivedAt) throw new Error("Access denied: that group is archived");
    if (senderId && !(await isAgentGroupMember(companyId, thread.id, senderId))) {
      throw new Error("Access denied: this agent is not a member of that group");
    }
  }
}

export async function sendThreadMessageFromMcp(input: {
  companyId: string;
  chatId?: string | null;
  text: string;
  threadId?: string | null;
  fromUserId?: string | null;
  agentId?: string | null;
  // The agent the caller's token is bound to (null/omitted: a company-wide
  // token). Gates private direct threads: only their own agent's token.
  callerAgentId?: string | null;
  targetAgentId?: string | null;
  threadType?: string | null;
  // The message this one answers (runtimes send it); lets a request find its reply.
  replyToMessageId?: string | null;
  // Explicit opt-out of team-first peer messaging: force the private pair thread.
  private?: boolean;
  // Server-validated metadata flags for the stored message (never raw caller
  // metadata): `ack` marks an "acknowledge first" post, `idempotencyKey` lets a
  // retried reply be recognised instead of stored twice.
  ack?: boolean;
  idempotencyKey?: string | null;
  // `false` posts an FYI: visible to everyone, wakes no agent (stored with the
  // server-set `noWake` flag and no target). Omitted/true keeps today's routing.
  wake?: boolean;
  // A person's own connection (Claude, ChatGPT…: a company-wide token with no
  // agent bound): the person it belongs to. With no agent named, the message
  // is theirs, posted as a human message "via <assistant>", so agents answer it
  // exactly as if the person had typed it (a direct chat wakes its agent, a
  // mention or @all in a group wakes the members, the agent-loop guard resets).
  operatorUserId?: string | null;
  assistantLabel?: string | null;
}) {
  const noWake = input.wake === false;
  const senderId = input.fromUserId || input.agentId || input.callerAgentId || null;
  const resolvedSenderId = senderId
    ? await resolveAgentId(input.companyId, senderId)
    : null;
  // A wake:false FYI keeps the anonymous system-like post: a person's message
  // always reaches its addressee, so it cannot carry "wake nobody".
  const asPerson = !input.callerAgentId && !resolvedSenderId && Boolean(input.operatorUserId) && !noWake;
  // A token bound to an agent only ever speaks as that agent (agentId or
  // from_user_id naming another agent would impersonate it).
  if (input.callerAgentId && resolvedSenderId !== input.callerAgentId) {
    throw new Error(BOUND_AGENT_MISMATCH);
  }
  const resolvedTargetAgentId = input.targetAgentId
    ? await resolveAgentId(input.companyId, input.targetAgentId)
    : null;
  if (resolvedTargetAgentId && resolvedTargetAgentId !== resolvedSenderId) {
    await assertAgentTakesWork(input.companyId, resolvedTargetAgentId, { status: 409 });
  }
  // The sender's "Agents it can work with" list (one-way): it cannot message
  // or open a pair thread with an agent outside it.
  const senderAccess = await mcpAccessForAgent(input.companyId, resolvedSenderId);
  const refuseUnreachable = async (agentId: string | null) => {
    if (agentId && agentId !== resolvedSenderId && !mcpMayReachAgent(senderAccess, agentId)) {
      const [row] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).limit(1);
      throw new McpUnreachableAgentError(row?.name ?? "that agent");
    }
  };
  await refuseUnreachable(resolvedTargetAgentId);

  if (input.threadType === "direct" && !resolvedTargetAgentId && !resolvedSenderId) {
    throw new Error("Direct messages require targetAgentId or agentId");
  }

  // An agent messaging another agent goes to a dedicated two-way pair thread
  // (both are participants), not into the target's human↔agent direct thread —
  // otherwise the target's reply would stay out of the sender's reach and the
  // handoff would pollute a human DM session.
  const isAgentToAgent = Boolean(resolvedSenderId && resolvedTargetAgentId && resolvedSenderId !== resolvedTargetAgentId && !input.fromUserId);

  // Carry explicit thread context: a reply is anchored to the thread of the
  // message it answers. Without this, a runtime that omits (or loses) the
  // thread id falls through to a default thread — which for an agent is its
  // own operator DM. Deriving the thread from `replyToMessageId` keeps a
  // two-agent handoff inside its pair thread across every subsequent turn.
  const replyThreadId = input.replyToMessageId
    ? await sourceThreadId(input.companyId, input.replyToMessageId)
    : null;
  if (input.replyToMessageId && !replyThreadId) throw new Error("Thread not found");
  if (input.threadId && !isUuid(input.threadId)) throw new Error("Invalid threadId");
  if (replyThreadId && input.threadId && input.threadId !== replyThreadId) {
    throw new Error("A reply must stay in the thread of the message it answers");
  }
  const explicitThreadId = replyThreadId || input.threadId || null;
  if (resolvedSenderId && !explicitThreadId && !resolvedTargetAgentId && !input.threadType) {
    throw new Error("Choose threadId or replyToMessageId; use threadType=team only for an intentional shared message");
  }

  let responseThread: typeof messageThreads.$inferSelect;
  if (explicitThreadId) {
    const [existingThread] = await db.select().from(messageThreads).where(and(
      eq(messageThreads.id, explicitThreadId),
      eq(messageThreads.companyId, input.companyId),
    )).limit(1);

    if (!existingThread) throw new Error("Thread not found");
    await assertAgentMayPostInThread(input.companyId, existingThread, resolvedSenderId);
    // A direct thread names its agent even when no targetAgentId is passed:
    // the agent must be able to take work there.
    if (existingThread.directAgentId) {
      await assertAgentTakesWork(input.companyId, existingThread.directAgentId, { status: 409 });
    }
    if (asPerson) {
      // As in the app: another person's private chat is not theirs to write
      // in, and an agent pair thread is read-only for people.
      if (isPrivateDirectThread(existingThread) && existingThread.ownerUserId && existingThread.ownerUserId !== input.operatorUserId) {
        throw new Error("Thread not found");
      }
      if (isAgentPairThread(existingThread)) {
        throw new Error("Read-only: people cannot post in a private agent pair thread");
      }
    }
    // An archived private chat is read-only, for its agent as for its owner.
    if (existingThread.archivedAt && isPrivateDirectThread(existingThread)) throw new ChatArchivedError();

    responseThread = existingThread;

    if (existingThread.type === GROUP_THREAD_TYPE) {
      // A peer message names a recipient who must also belong to the group,
      // otherwise the handoff would be invisible to them (or leak to a
      // non-member). Never address someone who is not in the room.
      if (resolvedTargetAgentId && !(await isAgentGroupMember(input.companyId, existingThread.id, resolvedTargetAgentId))) {
        throw new Error("Access denied: the recipient is not a member of that group");
      }
    }
  } else if (isAgentToAgent && !input.private) {
    // Team-first: an agent messaging a peer it shares a work team with posts in
    // the team chat (mentioning the recipient) instead of opening a private pair.
    // With no uniquely safe team, it retains the private pair fallback.
    const teamId = await pickSharedTeamThread(input.companyId, resolvedSenderId!, resolvedTargetAgentId!);
    if (teamId) {
      const [team] = await db.select().from(messageThreads).where(and(
        eq(messageThreads.id, teamId),
        eq(messageThreads.companyId, input.companyId),
      )).limit(1);
      if (!team) throw new Error("Thread not found");
      responseThread = team;
    } else {
      responseThread = await ensureAgentPairThread(input.companyId, resolvedSenderId!, resolvedTargetAgentId!);
    }
  } else if (isAgentToAgent) {
    // Explicit private request (or team-first unavailable): the two-agent pair.
    responseThread = await ensureAgentPairThread(input.companyId, resolvedSenderId!, resolvedTargetAgentId!);
  } else if (resolvedTargetAgentId) {
    responseThread = await ensureDirectThread(input.companyId, resolvedTargetAgentId);
  } else if (input.threadType === "direct") {
    // Refuse to guess: silently defaulting an agent's direct reply to its own
    // thread is exactly the operator-DM leak. Callers must name the thread or
    // the peer, or answer a specific message (replyToMessageId).
    throw new Error("A direct message needs a targetAgentId or threadId");
  } else {
    responseThread = await ensureTeamThread(input.companyId);
  }

  const targetThreadId = responseThread.id;
  const isGroup = responseThread.type === GROUP_THREAD_TYPE;
  const isAgentPair = isGroup && isAgentPairThread(responseThread);

  // In a shared team, address the recipient by name so the routing verdict is
  // "mention" for them and "not_addressed" for everyone else in the room.
  let outboundText = input.text;
  if (!noWake && isGroup && !isAgentPair && isAgentToAgent && resolvedTargetAgentId) {
    outboundText = await ensureTargetMention(input.companyId, outboundText, resolvedTargetAgentId);
  }

  // In a pair thread the counterpart is addressed without a targetAgentId, but
  // old runtimes only understand `targeted`. Infer the other agent so they
  // still route the reply, without letting a caller forge a target elsewhere.
  const effectiveTargetAgentId = isAgentPair && !resolvedTargetAgentId && resolvedSenderId
    ? await pairThreadCounterpart(input.companyId, responseThread.id, resolvedSenderId)
    : resolvedTargetAgentId;

  // An existing pair thread whose counterpart left the sender's list is closed to it too.
  await refuseUnreachable(effectiveTargetAgentId);

  // Hard backstop for runtimes that ignore the routing verdict: past this many
  // agent messages in a row in a shared thread, agent posts are refused until
  // a person writes. Compliant runtimes stop well before (routeReason "loop_paused").
  // A wake:false post wakes nobody, so it cannot extend a loop: it is never refused.
  const hardCap = isAgentPair ? agentPairLoopHardCap() : agentLoopHardCap();
  if (!asPerson && !noWake && responseThread.type !== "direct" && (await currentAgentStreak(input.companyId, responseThread.id)) >= hardCap) {
    throw new Error("Loop guard: too many agent messages in a row in this thread; retry after five minutes of inactivity or ask a person to write");
  }

  // Posting in a group makes the person a member of it, as in the app.
  if (asPerson && isGroup) await joinGroupAsHuman(input.companyId, targetThreadId, input.operatorUserId!);

  const message = await appendThreadMessage({
    companyId: input.companyId,
    threadId: targetThreadId,
    senderType: asPerson ? "human" : "agent",
    senderId: asPerson ? input.operatorUserId! : resolvedSenderId,
    // A group message is addressed by @mention, never to one agent — EXCEPT a
    // pair thread, which is a two-agent handoff: keep targetAgentId set there so
    // runtimes that only understand `targeted` still route it to the counterpart.
    // A wake:false post carries no target at all, so no runtime routes it.
    targetAgentId: noWake || (isGroup && !isAgentPair) ? null : effectiveTargetAgentId,
    text: outboundText,
    metadataJson: {
      chatId: input.chatId || null,
      threadType: isGroup ? GROUP_THREAD_TYPE : input.threadType || null,
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      ...(input.ack ? { ack: true } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(noWake ? { [NO_WAKE_KEY]: true } : {}),
      ...(asPerson ? { [VIA_ASSISTANT_KEY]: input.assistantLabel || "AI assistant" } : {}),
    },
    mirrorToLegacyChat: !effectiveTargetAgentId && !isGroup,
  });

  await broadcastMcpEvent(input.companyId, { type: "thread_message", thread: responseThread, message });

  // Mentions of agents outside the sender's list were posted but not routed:
  // tell the agent, so it does not wait for an answer that will never come.
  const unreachable = unreachableMentionsOf(message.metadataJson);
  const unreachableNames = unreachable.size > 0
    ? (await db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, [...unreachable]))).map((a) => a.name)
    : [];

  return {
    ok: true,
    messageId: message.id,
    threadId: targetThreadId,
    ...(asPerson ? { postedAs: "person", sender: (message.metadataJson as Record<string, unknown>)?.senderName ?? null } : {}),
    ...(noWake ? { wake: false, wakeNotice: "Posted without waking any agent (wake:false)." } : {}),
    ...(unreachableNames.length > 0
      ? { notice: `Posted, but you can't reach ${unreachableNames.join(", ")}: ${unreachableNames.length > 1 ? "those agents are" : "that agent is"} outside your scope, so the mention did not notify ${unreachableNames.length > 1 ? "them" : "it"}.`, unreachableAgents: unreachableNames }
      : {}),
  };
}
