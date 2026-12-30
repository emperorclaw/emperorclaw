import { db } from "@/db";
import {
    agentMemoryEntries,
    agentMemorySnapshots,
    agentSessions,
    agents,
    artifacts,
    chatMessages,
    companies,
    companyMembers,
    credentialAccessLogs,
    integrationSecretVersions,
    messageThreads,
    runtimeNodes,
    taskEvents,
    tasks,
    threadMessageReasoning,
    threadMessages,
    threadParticipants,
    users,
} from "@/db/schema";
import { and, desc, eq, gte, inArray, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { nextCheckinDeadline } from "./lifecycle";
import { normalizeExecutionState, type ExecutionState } from "./project-workflow";
import { truncateReasoningForStorage } from "./reasoning-history";
import { agentMessageWakesAgent, agentStreakState, agentLoopMaxTurnsFor, AGENT_LOOP_COOLDOWN_MS, isLoopGuardResume, mentionedAgentIds, streakProgressTimestamps, UNREACHABLE_MENTIONS_KEY, type AgentStreakState } from "./message-routing";
import { loadAgentScopeContext } from "./agent-scope";
import { notifyAgentMessage, notify, companyAdminIds } from "./notifications";
import { isAgentPairThread } from "./groups";
import { parseObjectiveStatusMarker, OBJECTIVE_STATUS_METADATA_KEY } from "./objective-status-marker";
import { normalizeDirectChatMode, operationsThreadTitle, PRIVATE_DIRECT_THREAD_TITLE, agentTokenMayUseThread, userMayUseThread, type DirectChatMode, type ThreadPrivacy } from "./direct-chat-mode";
import { isMissingSchemaError } from "./schema-compat";
import { ChatArchivedError } from "./multi-chat";
import { assertAgentTakesWork } from "./agent-lifecycle";

type SenderType = "human" | "agent" | "system";
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

/** Compact reference to a file attached to a message (stored in metadataJson). */
export type ThreadMessageAttachment = {
    id: string;
    name: string;
    contentType: string;
    sizeBytes: number;
};

const USER_ID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolves a human sender's display identity for inclusion in message
 * metadata. Only succeeds when senderId is a users.id that belongs to the
 * company — external platform sender ids (e.g. webhook from_user_id) and
 * cross-company ids resolve to null, so the agent falls back to a generic
 * label. Never throws.
 */
/**
 * Server-set on a person's message that their own assistant (Claude, ChatGPT…)
 * posted through MCP: the assistant's name. The sender is still that person;
 * the name shows as "Jose via Claude" to people and agents alike.
 */
export const VIA_ASSISTANT_KEY = "viaAssistant";

async function resolveHumanSender(companyId: string, senderId: string, executor: Executor = db): Promise<{
    senderName: string;
    senderEmail: string | null;
    senderRole: string | null;
} | null> {
    if (!USER_ID_UUID_RE.test(senderId)) return null;
    try {
        const [user] = await executor.select({
            name: users.displayName,
            email: users.email,
            role: users.roleTitle,
        }).from(users)
            .innerJoin(companyMembers, eq(companyMembers.userId, users.id))
            .where(and(
                eq(users.id, senderId),
                eq(companyMembers.companyId, companyId),
            ))
            .limit(1);
        if (!user) return null;
        return {
            senderName: user.name || user.email?.split("@")[0] || "User",
            senderEmail: user.email || null,
            senderRole: user.role || null,
        };
    } catch {
        return null;
    }
}

/**
 * Shared-channel membership: every company member gets their own
 * threadParticipants row on a thread, so read state (lastReadAt) and unread
 * counts are per-user even though the conversation itself is shared. Idempotent
 * — only missing members are inserted, and they start "caught up" (lastReadAt =
 * now) so joining a channel does not surface every historical message as unread.
 */
export async function ensureThreadHumanParticipants(companyId: string, threadId: string, executor: Executor = db) {
    const members = await executor.select({ userId: companyMembers.userId })
        .from(companyMembers)
        .where(eq(companyMembers.companyId, companyId));
    if (members.length === 0) return;

    const existing = await executor.select({ ref: threadParticipants.participantRef })
        .from(threadParticipants)
        .where(and(
            eq(threadParticipants.companyId, companyId),
            eq(threadParticipants.threadId, threadId),
            eq(threadParticipants.participantType, "human"),
        ));
    const have = new Set(existing.map((row) => row.ref));

    const missing = members
        .filter((member) => !have.has(member.userId))
        .map((member) => ({
            threadId,
            companyId,
            participantType: "human" as const,
            participantRef: member.userId,
            role: "member" as const,
            // DB now() so it's directly comparable to thread_messages.created_at
            // (also DB now()); a JS Date can skew read state on non-UTC servers.
            lastReadAt: sql`now()`,
        }));
    if (missing.length > 0) {
        await executor.insert(threadParticipants).values(missing).onConflictDoNothing();
    }
}

type TeamThreadRow = typeof messageThreads.$inferSelect;

/**
 * The storage the team-thread get-or-create needs. Split out from the drizzle
 * implementation so the race policy below is testable without a database.
 */
export type TeamThreadStore = {
    /** Run `work` with every other creator of this company's team thread excluded. */
    serialized<T>(work: (tx: Executor) => Promise<T>): Promise<T>;
    find(tx: Executor): Promise<TeamThreadRow | undefined>;
    create(tx: Executor): Promise<TeamThreadRow>;
};

/**
 * Serialize creation of a company's team thread with a transaction-scoped
 * advisory lock, the same way the direct-thread get-or-create does. Without it
 * two concurrent `/messages` renders both see "no team thread", both insert,
 * and the loser hits the partial unique index: the page answers 500 and the
 * chat e2e cannot find the composer.
 */
export function drizzleTeamThreadStore(companyId: string, executor: Executor = db): TeamThreadStore {
    const oneTeamThread = and(
        eq(messageThreads.companyId, companyId),
        eq(messageThreads.type, "team"),
        isNull(messageThreads.archivedAt),
    );
    const find = async (tx: Executor) => {
        const [row] = await tx.select().from(messageThreads)
            .where(oneTeamThread)
            .orderBy(messageThreads.createdAt)
            .limit(1);
        return row;
    };
    return {
        async serialized(work) {
            const ensure = async (tx: Executor) => {
                await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`team-thread:${companyId}`}))`);
                return work(tx);
            };
            return executor === db ? await db.transaction((tx) => ensure(tx)) : await ensure(executor);
        },
        find,
        async create(tx) {
            const [row] = await tx.insert(messageThreads).values({
                companyId,
                type: "team",
                title: "Agent Team Chat",
                createdByType: "system",
            }).returning();
            return row;
        },
    };
}

/**
 * Find or create the company's team thread. The lock is the primary guarantee;
 * the unique-violation fallback keeps a caller that somehow raced outside it
 * (older build, lock unavailable) adopting the winner instead of answering 500.
 */
export async function getOrCreateTeamThread(companyId: string, store: TeamThreadStore): Promise<TeamThreadRow> {
    return store.serialized(async (tx) => {
        const existing = await store.find(tx);
        if (existing) return existing;

        try {
            return await store.create(tx);
        } catch (error) {
            // message_threads_one_team_per_company is a partial unique index.
            if (!isUniqueViolation(error)) throw error;
            const winner = await store.find(tx);
            if (!winner) throw error;
            return winner;
        }
    });
}

export async function ensureTeamThread(companyId: string, executor: Executor = db) {
    const thread = await getOrCreateTeamThread(companyId, drizzleTeamThreadStore(companyId, executor));
    await ensureThreadHumanParticipants(companyId, thread.id, executor);
    return thread;
}

/**
 * True for a Postgres unique violation, however it is nested. Drizzle wraps
 * driver errors in a DrizzleQueryError (message "Failed query: ...") and keeps
 * the pg error on `cause`, so checking `error.code` alone silently misses every
 * 23505 that goes through the query builder — which is exactly how the team
 * thread get-or-create answered 500 under concurrency.
 */
function isUniqueViolation(error: unknown): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
        if ((current as { code?: unknown }).code === "23505") return true;
        current = (current as { cause?: unknown }).cause;
    }
    return false;
}

/** The company's direct-chat mode; "shared" for a database without the column yet. */
export async function getDirectChatMode(companyId: string, executor: Executor = db): Promise<DirectChatMode> {
    try {
        const [row] = await executor.select({ mode: companies.directChatMode }).from(companies)
            .where(eq(companies.id, companyId)).limit(1);
        return normalizeDirectChatMode(row?.mode);
    } catch (error) {
        if (isMissingSchemaError(error)) return "shared";
        throw error;
    }
}

async function isCompanyMember(companyId: string, userId: string, executor: Executor = db): Promise<boolean> {
    if (!USER_ID_UUID_RE.test(userId)) return false;
    const [row] = await executor.select({ id: companyMembers.id }).from(companyMembers)
        .where(and(eq(companyMembers.companyId, companyId), eq(companyMembers.userId, userId)))
        .limit(1);
    return Boolean(row);
}

/**
 * The direct thread for one agent, per the company's direct-chat mode
 * (lib/direct-chat-mode.ts).
 *
 * - shared mode, or no person given: the agent's shared thread — exactly one
 *   live "direct" thread per (company, agent) with no owner, every member a
 *   participant (for per-user read state). In private mode this is the agent's
 *   "Operations" thread, where system traffic with nobody behind it lands.
 * - private mode with a person: that person's own thread with the agent, one
 *   per (company, agent, person); the person is its only human participant.
 *
 * No participant ref is ever overwritten.
 */
export async function ensureDirectThread(companyId: string, agentId: string, userId?: string | null, executor: Executor = db) {
    const mode = await getDirectChatMode(companyId, executor);
    const ownerUserId = mode === "private" && userId && (await isCompanyMember(companyId, userId, executor)) ? userId : null;
    if (ownerUserId) return ensurePrivateDirectThread(companyId, agentId, ownerUserId, executor);

    // Serialize creation per (company, agent) with a transaction-scoped advisory
    // lock. Without it, two concurrent callers both see "no thread yet" and each
    // insert one, permanently splitting the agent's DM history across duplicate
    // threads (a message written to the loser thread becomes unreachable).
    const ensure = async (tx: Executor) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`direct-thread:${companyId}:${agentId}`}))`);

        // A private thread is never the shared one, even after its owner is
        // deleted (owner_user_id then reads NULL, but is_private stays true).
        const [existing] = await tx.select().from(messageThreads)
            .where(and(
                eq(messageThreads.companyId, companyId),
                eq(messageThreads.type, "direct"),
                eq(messageThreads.directAgentId, agentId),
                isNull(messageThreads.ownerUserId),
                eq(messageThreads.isPrivate, false),
                isNull(messageThreads.archivedAt),
            ))
            .orderBy(messageThreads.createdAt)
            .limit(1);
        if (existing) return existing;

        let title = "Direct Agent Thread";
        if (mode === "private") {
            const [agent] = await tx.select({ name: agents.name }).from(agents)
                .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId))).limit(1);
            title = operationsThreadTitle(agent?.name);
        }

        // None yet — create the agent's shared channel.
        const [created] = await tx.insert(messageThreads).values({
            companyId,
            type: "direct",
            title,
            createdByType: "system",
            directAgentId: agentId,
        }).returning();

        await tx.insert(threadParticipants).values({
            threadId: created.id,
            companyId,
            participantType: "agent",
            participantId: agentId,
            role: "member",
        });

        return created;
    };
    const thread = executor === db ? await db.transaction((tx) => ensure(tx)) : await ensure(executor);

    await ensureThreadHumanParticipants(companyId, thread.id, executor);
    return thread;
}

/**
 * The transaction-scoped advisory lock that serializes every change to one
 * person's chats with one agent: get-or-create of the main chat, creating an
 * extra chat (cap check) and restoring one (lib/private-chats.ts).
 */
export async function lockPrivateChats(tx: Pick<typeof db, "execute">, companyId: string, agentId: string, ownerUserId: string) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`direct-thread:${companyId}:${agentId}:${ownerUserId}`}))`);
}

/**
 * Private mode: one person's MAIN chat with an agent (see ensureDirectThread).
 * Their extra chats (is_main = false, lib/private-chats.ts) are never returned
 * here: every caller without a thread id lands in the main chat.
 */
async function ensurePrivateDirectThread(companyId: string, agentId: string, ownerUserId: string, executor: Executor = db) {
    const ensure = async (tx: Executor) => {
        await lockPrivateChats(tx, companyId, agentId, ownerUserId);
        return getOrCreateMainChatLocked(tx, companyId, agentId, ownerUserId);
    };
    return executor === db ? db.transaction((tx) => ensure(tx)) : ensure(executor);
}

/**
 * The person's main chat with an agent, created when missing. The caller must
 * hold lockPrivateChats for (company, agent, person) in `tx` (creating an extra
 * chat calls it first, so the open-chat cap always counts the main chat).
 */
export async function getOrCreateMainChatLocked(tx: Pick<typeof db, "select" | "insert">, companyId: string, agentId: string, ownerUserId: string) {
    const [existing] = await tx.select().from(messageThreads)
        .where(and(
            eq(messageThreads.companyId, companyId),
            eq(messageThreads.type, "direct"),
            eq(messageThreads.directAgentId, agentId),
            eq(messageThreads.ownerUserId, ownerUserId),
            eq(messageThreads.isMain, true),
            isNull(messageThreads.archivedAt),
        ))
        .limit(1);
    if (existing) return existing;

    const [created] = await tx.insert(messageThreads).values({
        companyId,
        type: "direct",
        title: PRIVATE_DIRECT_THREAD_TITLE,
        createdByType: "human",
        createdById: ownerUserId,
        directAgentId: agentId,
        ownerUserId,
        isPrivate: true,
        isMain: true,
    }).returning();

    // Only the owner: no ensureThreadHumanParticipants fan-out here.
    await tx.insert(threadParticipants).values([
        { threadId: created.id, companyId, participantType: "agent", participantId: agentId, role: "member" },
        { threadId: created.id, companyId, participantType: "human", participantRef: ownerUserId, role: "member", lastReadAt: sql`now()` },
    ]);

    return created;
}

/**
 * Whether a person may use a thread as a direct chat: any thread that is not
 * a private direct thread, or a private one they own. Opening someone else's
 * private thread must never make the viewer a participant.
 */
export function canUseDirectThread(thread: ThreadPrivacy, userId: string | null | undefined): boolean {
    return userMayUseThread(thread, userId);
}

/**
 * A person left the company: their private direct threads are archived (kept,
 * hidden from everyone, including the agents' sync). Pass a transaction to run
 * it with the membership removal.
 */
export async function archivePrivateThreadsOf(companyId: string, userId: string, executor: Pick<typeof db, "update"> = db) {
    await executor.update(messageThreads).set({ archivedAt: new Date(), archiveReason: "member_left" }).where(and(
        eq(messageThreads.companyId, companyId),
        eq(messageThreads.type, "direct"),
        eq(messageThreads.ownerUserId, userId),
        isNull(messageThreads.archivedAt),
    ));
}

/**
 * A specific direct thread of an agent that a person takes part in (e.g. the
 * agent's Operations thread in private mode), or null when it is not one.
 */
export async function getDirectThreadForUser(companyId: string, agentId: string, threadId: string, userId: string) {
    if (!USER_ID_UUID_RE.test(threadId)) return null;
    const [thread] = await db.select().from(messageThreads).where(and(
        eq(messageThreads.id, threadId),
        eq(messageThreads.companyId, companyId),
        eq(messageThreads.type, "direct"),
        eq(messageThreads.directAgentId, agentId),
        isNull(messageThreads.archivedAt),
    )).limit(1);
    if (!thread || !canUseDirectThread(thread, userId)) return null;
    const [participant] = await db.select({ id: threadParticipants.id }).from(threadParticipants).where(and(
        eq(threadParticipants.companyId, companyId),
        eq(threadParticipants.threadId, thread.id),
        eq(threadParticipants.participantType, "human"),
        eq(threadParticipants.participantRef, userId),
    )).limit(1);
    return participant ? thread : null;
}

/**
 * Marks a thread read for a human user. Direct threads always have a human
 * `threadParticipants` row (created by ensureDirectThread), but the shared
 * team thread does not — ensureTeamThread only creates the thread itself, so
 * a blind UPDATE against threadParticipants would silently affect 0 rows.
 * This finds-or-creates the participant row first.
 */
export async function markThreadRead(companyId: string, threadId: string, userId: string) {
    const [existing] = await db.select({ id: threadParticipants.id })
        .from(threadParticipants)
        .where(and(
            eq(threadParticipants.companyId, companyId),
            eq(threadParticipants.threadId, threadId),
            eq(threadParticipants.participantType, "human"),
            eq(threadParticipants.participantRef, userId),
        ))
        .limit(1);

    if (existing) {
        await db.update(threadParticipants).set({ lastReadAt: sql`now()` }).where(eq(threadParticipants.id, existing.id));
    } else {
        // Only threads of this company. Opening a group records a read cursor
        // but doesn't make you a member: that happens when you post or are added.
        const [thread] = await db.select({ type: messageThreads.type, description: messageThreads.description, createdByType: messageThreads.createdByType, ownerUserId: messageThreads.ownerUserId, isPrivate: messageThreads.isPrivate }).from(messageThreads)
            .where(and(eq(messageThreads.id, threadId), eq(messageThreads.companyId, companyId)))
            .limit(1);
        if (!thread) return;
        // Someone else's private direct thread: opening it must not add a reader.
        if (!canUseDirectThread(thread, userId)) return;
        // A pair thread is a private two-agent handoff: a human opening it must
        // not gain a reader row (which would look like a third participant).
        if (thread.type === "group" && isAgentPairThread(thread)) return;
        await db.insert(threadParticipants).values({
            threadId,
            companyId,
            participantType: "human",
            participantRef: userId,
            role: thread.type === "group" ? "reader" : "member",
            lastReadAt: sql`now()`,
        }).onConflictDoNothing();
    }
}

/**
 * Applies a status update (typing/read) for an agent participant. Same
 * find-or-create need as markThreadRead: agents only get a threadParticipants
 * row for direct threads via ensureDirectThread — the shared team thread
 * never creates one, so a blind UPDATE from the team channel would silently
 * affect 0 rows and agent typing indicators would never appear there.
 */
export async function updateAgentThreadParticipant(
    companyId: string,
    threadId: string,
    agentId: string,
    updates: { lastReadAt?: Date; typingUntil?: Date | null; currentActivity?: string | null },
) {
    const [existing] = await db.select({ id: threadParticipants.id })
        .from(threadParticipants)
        .where(and(
            eq(threadParticipants.companyId, companyId),
            eq(threadParticipants.threadId, threadId),
            eq(threadParticipants.participantType, "agent"),
            eq(threadParticipants.participantId, agentId),
        ))
        .limit(1);

    if (existing) {
        await db.update(threadParticipants).set(updates).where(eq(threadParticipants.id, existing.id));
    } else {
        // A status update must never make another agent a participant of a
        // person's private direct thread (that would route it into its sync).
        const [thread] = await db.select({ type: messageThreads.type, ownerUserId: messageThreads.ownerUserId, isPrivate: messageThreads.isPrivate, directAgentId: messageThreads.directAgentId })
            .from(messageThreads)
            .where(and(eq(messageThreads.id, threadId), eq(messageThreads.companyId, companyId)))
            .limit(1);
        if (!thread || !agentTokenMayUseThread(thread, agentId)) return;
        await db.insert(threadParticipants).values({
            threadId,
            companyId,
            participantType: "agent",
            participantId: agentId,
            role: "member",
            ...updates,
        });
    }
}

/**
 * Persist the reasoning transcript for one agent message.
 *
 * Tenancy is enforced here, not by the caller: the message must exist inside
 * `companyId`, and it must be an agent message authored by `agentId`. Without
 * that second check a runtime token could staple arbitrary text onto a human's
 * message, or onto another agent's reply, inside its own company.
 *
 * Returns false when the target is not a message this agent may annotate.
 */
export async function saveThreadMessageReasoning(input: {
    companyId: string;
    messageId: string;
    agentId: string;
    reasoning: string;
}): Promise<boolean> {
    const reasoning = truncateReasoningForStorage(input.reasoning);
    if (!reasoning) return false;

    const [message] = await db.select({
        id: threadMessages.id,
        senderType: threadMessages.senderType,
        senderId: threadMessages.senderId,
    })
        .from(threadMessages)
        .where(and(
            eq(threadMessages.id, input.messageId),
            eq(threadMessages.companyId, input.companyId),
        ))
        .limit(1);

    if (!message) return false;
    if (message.senderType !== "agent" || message.senderId !== input.agentId) return false;

    // One row per message. A retried write (the bridge posts once per turn, but
    // a network retry can duplicate that post) must replace the transcript
    // rather than fail or accumulate.
    await db.insert(threadMessageReasoning)
        .values({ messageId: input.messageId, companyId: input.companyId, reasoning })
        .onConflictDoUpdate({
            target: threadMessageReasoning.messageId,
            set: { reasoning, createdAt: new Date() },
        });

    // Mark the message so the UI knows a transcript exists WITHOUT fetching it.
    // `metadata_json` already travels with every message in the list payload, so
    // a boolean there costs nothing, while rendering a "Show reasoning" control
    // on every agent message would give most readers a button that resolves to
    // "nothing recorded" — history is off by default. Merged with jsonb `||`
    // rather than read-modify-write so a concurrent metadata update (attachments,
    // delivery state) cannot be clobbered.
    await db.update(threadMessages)
        .set({ metadataJson: sql`coalesce(${threadMessages.metadataJson}, '{}'::jsonb) || '{"hasReasoning":true}'::jsonb` })
        .where(and(
            eq(threadMessages.id, input.messageId),
            eq(threadMessages.companyId, input.companyId),
        ));
    return true;
}

/**
 * Read one message's reasoning transcript, or null when there is none.
 *
 * Company-scoped by joining through the message, so a reasoning id alone is
 * never enough to read across tenants. Called only from the on-demand UI route
 * — never from the message-list query, whose payload must stay small.
 */
export async function getThreadMessageReasoning(companyId: string, messageId: string) {
    const [row] = await db.select({
        messageId: threadMessageReasoning.messageId,
        reasoning: threadMessageReasoning.reasoning,
        createdAt: threadMessageReasoning.createdAt,
    })
        .from(threadMessageReasoning)
        .innerJoin(threadMessages, eq(threadMessages.id, threadMessageReasoning.messageId))
        .where(and(
            eq(threadMessageReasoning.messageId, messageId),
            eq(threadMessageReasoning.companyId, companyId),
            eq(threadMessages.companyId, companyId),
        ))
        .limit(1);
    return row ?? null;
}

/** Task events that are never progress (they neither state nor assign work). */
const NOTE_EVENT_TYPES = ["task_note", "task_handoff"] as const;
const NON_PROGRESS_EVENT_TYPES = ["stall_nudge", "stall_escalation", "task_note", "task_handoff"] as const;

export type ThreadProgressTimestamps = {
    /** Task state/assignee changes, task creation, and delivered artifacts. */
    core: Date[];
    /** Task notes eligible to reset the streak (task linked to the thread, or its assignee is a thread agent). */
    notes: Date[];
};

/**
 * The agent actors whose progress counts for a thread. Team threads have no
 * agent participant rows (agents only get a row for their direct thread), so
 * their actor set is derived from the thread's recent agent senders, falling
 * back to all company agents. Other thread types use participant rows.
 */
async function threadAgentActorIds(companyId: string, threadId: string, threadType: string): Promise<string[]> {
    if (threadType === "team") {
        const recent = await db.select({ senderId: threadMessages.senderId })
            .from(threadMessages)
            .where(and(
                eq(threadMessages.companyId, companyId),
                eq(threadMessages.threadId, threadId),
                eq(threadMessages.senderType, "agent"),
            ))
            .orderBy(desc(threadMessages.createdAt))
            .limit(50);
        const ids = [...new Set(recent.map((r) => r.senderId).filter((id): id is string => Boolean(id)))];
        if (ids.length > 0) return ids;
        const all = await db.select({ id: agents.id }).from(agents)
            .where(and(eq(agents.companyId, companyId), isNull(agents.deletedAt)));
        return all.map((a) => a.id);
    }
    const participants = await db.select({ participantId: threadParticipants.participantId })
        .from(threadParticipants)
        .where(and(
            eq(threadParticipants.companyId, companyId),
            eq(threadParticipants.threadId, threadId),
            eq(threadParticipants.participantType, "agent"),
        ));
    return participants.map((p) => p.participantId).filter((id): id is string => Boolean(id));
}

async function fetchThreadProgress(companyId: string, threadId: string, threadType: string, since: Date): Promise<ThreadProgressTimestamps> {
    const actorIds = await threadAgentActorIds(companyId, threadId, threadType);
    if (actorIds.length === 0) return { core: [], notes: [] };

    const [thread] = await db.select({ taskId: messageThreads.taskId }).from(messageThreads)
        .where(and(eq(messageThreads.id, threadId), eq(messageThreads.companyId, companyId))).limit(1);
    const threadTaskId = thread?.taskId ?? null;

    const [coreEvents, noteEvents, artifactRows] = await Promise.all([
        db.select({ at: taskEvents.createdAt })
            .from(taskEvents)
            .where(and(
                eq(taskEvents.companyId, companyId),
                gte(taskEvents.createdAt, since),
                notInArray(taskEvents.eventType, [...NON_PROGRESS_EVENT_TYPES]),
                inArray(taskEvents.actorId, actorIds),
            )),
        db.select({ at: taskEvents.createdAt })
            .from(taskEvents)
            .innerJoin(tasks, eq(tasks.id, taskEvents.taskId))
            .where(and(
                eq(taskEvents.companyId, companyId),
                gte(taskEvents.createdAt, since),
                inArray(taskEvents.eventType, [...NOTE_EVENT_TYPES]),
                inArray(taskEvents.actorId, actorIds),
                or(
                    threadTaskId ? eq(tasks.id, threadTaskId) : undefined,
                    inArray(tasks.assignedAgentId, actorIds),
                ),
            )),
        db.select({ at: artifacts.createdAt })
            .from(artifacts)
            .where(and(
                eq(artifacts.companyId, companyId),
                gte(artifacts.createdAt, since),
                eq(artifacts.createdByType, "agent"),
                inArray(artifacts.createdById, actorIds),
            )),
    ]);

    return {
        core: [
            ...coreEvents.map((r) => r.at),
            ...artifactRows.map((r) => r.at),
        ],
        notes: noteEvents.map((r) => r.at),
    };
}

// A short per-thread cache: the progress lookup runs on every agent message
// post and every sync cycle, so a few seconds of reuse avoids a UNION/join on
// every single message. Bounded so it never grows without limit.
const PROGRESS_CACHE_TTL_MS = 3_000;
const PROGRESS_CACHE_MAX_ENTRIES = 1_000;
const progressCache = new Map<string, { at: number; windowStart: number; core: Date[]; notes: Date[] }>();

/**
 * Progress since `since` for a thread, split into core (state/assignee changes,
 * task creation, artifacts) and notes (task notes). Notes are returned raw here
 * — the caller enforces the "at most one note reset per N messages" cap because
 * that needs the message timeline.
 */
export async function progressTimestampsForThread(companyId: string, threadId: string, since: Date): Promise<ThreadProgressTimestamps> {
    try {
        const [threadType] = await db.select({ type: messageThreads.type }).from(messageThreads)
            .where(and(eq(messageThreads.id, threadId), eq(messageThreads.companyId, companyId))).limit(1)
            .then((rows) => rows.map((r) => r.type));
        if (!threadType) return { core: [], notes: [] };

        const key = `${companyId}:${threadId}`;
        const now = Date.now();
        const cached = progressCache.get(key);
        if (cached && now - cached.at < PROGRESS_CACHE_TTL_MS && cached.windowStart <= since.getTime()) {
            return {
                core: cached.core.filter((d) => d.getTime() >= since.getTime()),
                notes: cached.notes.filter((d) => d.getTime() >= since.getTime()),
            };
        }

        const result = await fetchThreadProgress(companyId, threadId, threadType, since);
        if (progressCache.size >= PROGRESS_CACHE_MAX_ENTRIES) progressCache.clear();
        progressCache.set(key, { at: now, windowStart: since.getTime(), ...result });
        return result;
    } catch (error) {
        console.warn("[loop-guard] progress lookup failed:", error instanceof Error ? error.message : error);
        return { core: [], notes: [] };
    }
}

/** Messages read to compute a thread's streak (matches the sync route's tail). */
const STREAK_TAIL_WINDOW = 200;

/**
 * Consecutive agent-authored messages at the end of a thread with no progress
 * (0 when the last counted message is a human's, a resume marker, or after a
 * task state change / artifact; a note only under EMPEROR_LOOP_NOTES_RESET). System notices neither count nor reset.
 */
export async function currentAgentStreak(companyId: string, threadId: string, window = 100): Promise<number> {
    return (await currentAgentStreakState(companyId, threadId, window)).streak;
}

/**
 * The current streak and the moment it last reset, for a thread. The reset
 * time is the point the current streak started counting from: a human message,
 * a resume marker, a progress event, or a cooldown gap. It is what lets the
 * loop-guard notice be posted exactly once per pause rather than once per
 * resume marker.
 */
export async function currentAgentStreakState(companyId: string, threadId: string, window = 100): Promise<AgentStreakState> {
    // Broadcasts that wake nobody are skipped by the streak, so a small window
    // could hide counted messages behind them: read at least the same tail the
    // sync route routes from, so the guard, notice and resume all agree.
    const tail = await db.select({ id: threadMessages.id, senderType: threadMessages.senderType, senderId: threadMessages.senderId, targetAgentId: threadMessages.targetAgentId, text: threadMessages.text, createdAt: threadMessages.createdAt, metadataJson: threadMessages.metadataJson })
        .from(threadMessages)
        .where(and(eq(threadMessages.companyId, companyId), eq(threadMessages.threadId, threadId)))
        .orderBy(desc(threadMessages.createdAt))
        .limit(Math.max(window, STREAK_TAIL_WINDOW));
    if (tail.length === 0) return { streak: 0, resetAt: 0 };
    const ordered = tail.reverse();
    const since = new Date(ordered[0].createdAt.getTime() - AGENT_LOOP_COOLDOWN_MS);
    const [{ core, notes }, [thread], roster] = await Promise.all([
        progressTimestampsForThread(companyId, threadId, since),
        db.select({ description: messageThreads.description, createdByType: messageThreads.createdByType })
            .from(messageThreads)
            .where(and(eq(messageThreads.id, threadId), eq(messageThreads.companyId, companyId))).limit(1),
        db.select({ id: agents.id, name: agents.name }).from(agents)
            .where(and(eq(agents.companyId, companyId), isNull(agents.deletedAt))),
    ]);
    const isAgentPair = thread ? isAgentPairThread(thread) : false;
    const msgs = ordered.map((m) => ({
        id: m.id,
        senderType: m.senderType,
        createdAt: m.createdAt,
        resumes: isLoopGuardResume(m.metadataJson, m.senderType),
        wakesAgent: m.senderType.toLowerCase() === "agent" ? agentMessageWakesAgent(m, roster, isAgentPair) : undefined,
    }));
    return agentStreakState(msgs, streakProgressTimestamps(msgs, core, notes));
}

/**
 * The moment a shared thread's agent streak passes the routing limit, post one
 * visible pause notice. Runtimes stop answering at that point (the server's
 * routing verdict says "loop_paused"), so without it the silence would be
 * unexplained. Posted exactly once per pause: the streak only crosses the
 * threshold on the message that first exceeds it.
 */
async function postLoopGuardNoticeIfNeeded(companyId: string, threadId: string) {
    try {
        const [thread] = await db.select({ id: messageThreads.id, type: messageThreads.type, description: messageThreads.description, createdByType: messageThreads.createdByType, projectId: messageThreads.projectId })
            .from(messageThreads)
            .where(and(eq(messageThreads.id, threadId), eq(messageThreads.companyId, companyId))).limit(1);
        if (!thread || thread.type === "direct") return;
        const isPair = isAgentPairThread(thread);
        const max = agentLoopMaxTurnsFor(isPair);

        // Compute the streak (and when it last reset) BEFORE opening the
        // transaction, so the check-and-insert never holds two pool connections.
        const state = await currentAgentStreakState(companyId, threadId, max + 5);
        if (state.streak !== max + 1) return null;
        const resetAt = new Date(state.resetAt);

        // Post exactly once per pause, even when two agent posts cross the
        // threshold concurrently. The advisory lock serialises check-and-insert;
        // a second caller re-checks and sees the notice (a system message, which
        // neither counts nor resets the streak) already there for THIS pause.
        // "Already noticed" compares against the latest streak reset — a human
        // message, a resume marker, progress, or a cooldown gap — so a streak
        // that resets and re-crosses the threshold gets a fresh notice.
        const notice = await db.transaction(async (tx) => {
            await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`loop-guard-notice:${companyId}:${threadId}`}))`);
            const [existing] = await tx.select({ id: threadMessages.id })
                .from(threadMessages)
                .where(and(
                    eq(threadMessages.threadId, threadId),
                    eq(threadMessages.companyId, companyId),
                    // Only a genuine (system) notice counts: an agent post
                    // carrying a forged flag must not suppress the real one.
                    eq(threadMessages.senderType, "system"),
                    sql`${threadMessages.metadataJson}->>'loopGuard' = 'true'`,
                    sql`${threadMessages.createdAt} > ${resetAt}`,
                ))
                .limit(1);
            if (existing) return null;
            const [row] = await tx.insert(threadMessages).values({
                threadId,
                companyId,
                senderType: "system",
                text: `Paused: ${max + 1} agent messages in a row without progress. A human or the lead can resume.`,
                metadataJson: { loopGuard: true, maxAgentTurns: max, resumable: true },
                deliveryState: "resolved",
            }).returning();
            return row;
        });
        if (!notice) return;
        await notifyLoopPaused(companyId, thread, max).catch((error) => {
            console.warn("[loop-guard] notification failed:", error instanceof Error ? error.message : error);
        });
        return notice;
    } catch (error) {
        console.warn("Loop-guard notice failed:", error instanceof Error ? error.message : error);
        return null;
    }
}

/**
 * Tell the people (and, when known, the lead agent) that a thread was paused.
 * Fires once per pause, with a dedupe key so it never spams.
 */
async function notifyLoopPaused(
    companyId: string,
    thread: { id: string; type: string; projectId: string | null },
    max: number,
): Promise<void> {
    const title = thread.type === "group" ? `Agent conversation paused` : `Team chat paused`;
    await notify(companyId, await companyAdminIds(companyId), {
        kind: "loop_paused",
        title,
        body: `${max + 1} agent messages in a row without progress. A human or the lead can resume it.`,
        link: `/messages`,
        sourceType: "message_thread",
        sourceId: thread.id,
        dedupeKey: `loop_paused:${thread.id}`,
    });
}

/**
 * Authorize a parsed objective-status marker: the reply must be an agent's
 * answer to its OWN objective prompt — same company and thread, source is the
 * system followup addressed to this agent, and the marker's objective id matches
 * the prompt's. Anything else returns null (the marker is still stripped from
 * the visible text, just not applied). No caller metadata is trusted here.
 */
async function authorizeObjectiveMarker(input: {
    companyId: string;
    threadId: string;
    senderId: string | null;
    metadata: Record<string, unknown>;
    marker: import("./objective-status-marker").ObjectiveStatusMarker;
}): Promise<import("./objective-status-marker").ObjectiveStatusMarker | null> {
    const replyTo = typeof input.metadata.replyToMessageId === "string" ? input.metadata.replyToMessageId : null;
    if (!replyTo || !input.senderId) return null;
    const [source] = await db.select().from(threadMessages).where(and(
        eq(threadMessages.id, replyTo),
        eq(threadMessages.companyId, input.companyId),
    )).limit(1);
    if (!source) return null;
    const sourceMeta = (source.metadataJson && typeof source.metadataJson === "object" && !Array.isArray(source.metadataJson))
        ? source.metadataJson as Record<string, unknown>
        : {};
    const matches = source.senderType === "system"
        && sourceMeta.objectiveFollowup === true
        && typeof sourceMeta.objectiveId === "string"
        && source.targetAgentId === input.senderId
        && source.threadId === input.threadId
        && (!sourceMeta.companyId || sourceMeta.companyId === input.companyId)
        && input.marker.objectiveId === sourceMeta.objectiveId;
    return matches ? input.marker : null;
}

/**
 * Agents an agent's text @mentions that its own agent scope does not reach
 * (agents.scope_json.agentIds; one-way). Empty for unrestricted agents.
 */
/** Deactivated agents a message @mentions: stored unreachable, so they are never woken. */
async function deactivatedMentionedAgents(companyId: string, text: string): Promise<string[]> {
    if (!text) return [];
    const roster = await db.select({ id: agents.id, name: agents.name }).from(agents).where(and(
        eq(agents.companyId, companyId), isNull(agents.deletedAt), eq(agents.operatingState, "deactivated"),
    ));
    if (roster.length === 0) return [];
    const mentioned = mentionedAgentIds(text, roster);
    return roster.filter((agent) => mentioned.has(agent.id)).map((agent) => agent.id);
}

export async function unreachableMentionedAgents(companyId: string, senderAgentId: string, text: string): Promise<{ id: string; name: string }[]> {
    const { allowedAgentIds } = await loadAgentScopeContext(companyId, senderAgentId);
    if (!allowedAgentIds) return [];
    const roster = await db.select({ id: agents.id, name: agents.name }).from(agents)
        .where(and(eq(agents.companyId, companyId), isNull(agents.deletedAt)));
    const mentioned = mentionedAgentIds(text || "", roster);
    return roster.filter((a) => mentioned.has(a.id) && !allowedAgentIds.has(a.id));
}

export type AppendThreadMessageInput = {
    clientMessageId?: string;
    companyId: string;
    threadId: string;
    senderType: SenderType;
    senderId?: string | null;
    targetAgentId?: string | null;
    text: string;
    metadataJson?: Record<string, unknown>;
    attachments?: ThreadMessageAttachment[];
    platformMessageId?: string | null;
    mirrorToLegacyChat?: boolean;
    createdAt?: Date;
    deliveryState?: ExecutionState;
    /**
     * Refuse (ChatArchivedError) when the thread is archived, checked under a
     * share lock on the thread row in the same transaction as the insert, so a
     * concurrent archive (which locks the row FOR UPDATE before cancelling the
     * chat's open work) either sees this message or makes it fail.
     */
    requireLiveThread?: boolean;
};

type MessageExecutor = Pick<typeof db, "insert" | "execute" | "select">;

/** A prepared message: every read (sender, scope, marker) done, nothing written yet. */
export type PreparedThreadMessage = {
    input: AppendThreadMessageInput;
    values: typeof threadMessages.$inferInsert;
};

/**
 * Reads everything a message needs before it is stored (the human sender's
 * identity, agent reach, the objective marker), without writing anything.
 * Split from the insert so a caller can store it inside its own transaction
 * (lib/private-chats.ts creates a chat and its first message atomically)
 * without doing these reads on a second pooled connection while it holds a lock.
 */
export async function prepareThreadMessage(input: AppendThreadMessageInput, executor: Executor = db): Promise<PreparedThreadMessage> {
    // Work aimed at a deactivated agent is refused (409); system notices that
    // merely record an outcome are allowed through.
    if (input.senderType !== "system" && input.targetAgentId) {
        await assertAgentTakesWork(input.companyId, input.targetAgentId, { status: 409 });
    }
    const senderIdentity = input.senderType === "human" && input.senderId
        ? await resolveHumanSender(input.companyId, input.senderId, executor)
        : null;
    // Tool-less objective fallback: an agent reply may carry an isolated
    // EMPEROR_OBJECTIVE_STATUS marker. Sanitize it BEFORE persisting, mirroring
    // or broadcasting, so the control line is never visible chat text. An
    // authorized marker (a reply to this agent's own objective prompt) is kept
    // in server-only metadata and applied after the send. A caller-supplied key
    // is always discarded — only this server-side derivation is trusted.
    const metadata: Record<string, unknown> = { ...(input.metadataJson || {}) };
    // Server-only: never trust a caller's copy of the unreachable-mention list.
    delete metadata[UNREACHABLE_MENTIONS_KEY];
    let text = input.text;
    if (input.senderType === "agent") {
        delete metadata[OBJECTIVE_STATUS_METADATA_KEY];
        // An agent whose scope limits the agents it works with may still post,
        // but an @mention of an agent outside that list never routes or wakes it.
        if (input.senderId) {
            const unreachable = await unreachableMentionedAgents(input.companyId, input.senderId, input.text);
            if (unreachable.length > 0) metadata[UNREACHABLE_MENTIONS_KEY] = unreachable.map((a) => a.id);
        }
    }
    if (input.senderType === "human" && input.senderId) {
        // A person's message never wakes an agent limited to other people
        // (0.20): in a group or the team chat it is posted, but routing skips
        // those agents (message-routing decideDelivery "out_of_scope").
        // A company with no limited agent pays one small query and nothing else.
        // An unknown sender (an inbound webhook's free-form id) may use none of
        // them. A lookup failure never loses the post: it falls back to "none
        // of the limited agents" when that list is known.
        let limitedIds: string[] | null = null;
        try {
            const { agentsNotUsableBy, loadLimitedAgents, viewerForUser } = await import("@/lib/agent-access-server");
            limitedIds = [...(await loadLimitedAgents(input.companyId)).keys()];
            if (limitedIds.length > 0) {
                const viewer = await viewerForUser(input.companyId, input.senderId);
                const hidden = viewer ? [...(await agentsNotUsableBy(viewer)).hidden] : limitedIds;
                if (hidden.length > 0) metadata[UNREACHABLE_MENTIONS_KEY] = hidden;
            }
        } catch (error) {
            console.error("[control-plane] agent access lookup for a human message failed:", error);
            if (limitedIds && limitedIds.length > 0) metadata[UNREACHABLE_MENTIONS_KEY] = limitedIds;
        }
    }
    // A deactivated agent an @mention names is reported unreachable (never routed to).
    if (input.senderType !== "system" && input.text) {
        const deactivated = await deactivatedMentionedAgents(input.companyId, input.text);
        if (deactivated.length > 0) {
            const prior = Array.isArray(metadata[UNREACHABLE_MENTIONS_KEY]) ? metadata[UNREACHABLE_MENTIONS_KEY] as unknown[] : [];
            metadata[UNREACHABLE_MENTIONS_KEY] = [...new Set([
                ...prior.filter((id): id is string => typeof id === "string"),
                ...deactivated,
            ])];
        }
    }
    if (input.senderType === "agent") {
        const { marker, strippedText } = parseObjectiveStatusMarker(text);
        if (marker) {
            text = strippedText;
            const marker_ = await authorizeObjectiveMarker({
                companyId: input.companyId,
                threadId: input.threadId,
                senderId: input.senderId || null,
                metadata,
                marker,
            });
            if (marker_) metadata[OBJECTIVE_STATUS_METADATA_KEY] = marker_;
        }
    }

    let deliveryState: string = input.deliveryState || (input.senderType === "human" ? "queued" : "resolved");
    // A system notice for a deactivated agent is recorded but never delivered
    // later, whatever its initial state: it is cancelled on insert (runtime
    // control commands still queue).
    if (input.senderType === "system" && input.targetAgentId && !metadata.runtimeControl) {
        try {
            await assertAgentTakesWork(input.companyId, input.targetAgentId, { status: 409 });
        } catch (error) {
            if (error instanceof Error && (error as { code?: string }).code === "agent_deactivated") deliveryState = "cancelled";
            else throw error;
        }
    }

    const createdAt = input.createdAt || new Date();
    return {
        input: { ...input, text, createdAt },
        values: {
            clientMessageId: input.clientMessageId ?? null,
            threadId: input.threadId,
            companyId: input.companyId,
            senderType: input.senderType,
            senderId: input.senderId || null,
            targetAgentId: input.targetAgentId || null,
            text,
            metadataJson: {
                ...metadata,
                ...(senderIdentity || {}),
                ...(senderIdentity && typeof metadata[VIA_ASSISTANT_KEY] === "string"
                    ? { senderName: `${senderIdentity.senderName} via ${metadata[VIA_ASSISTANT_KEY]}` }
                    : {}),
                ...(input.attachments && input.attachments.length > 0
                    ? { attachments: input.attachments }
                    : {}),
            },
            deliveryState,
            platformMessageId: input.platformMessageId || null,
            createdAt,
        },
    };
}

/**
 * Stores a prepared message with `executor` (a transaction, or db). Writes
 * only: the agent-message side effects (loop guard, notifications) run in
 * appendThreadMessage after the insert, never here.
 */
export async function insertPreparedThreadMessage(executor: MessageExecutor, prepared: PreparedThreadMessage, threadId = prepared.values.threadId) {
    const { input } = prepared;
    if (input.requireLiveThread) {
        const locked = await executor.execute(sql`SELECT archived_at FROM message_threads WHERE id = ${threadId}::uuid AND company_id = ${input.companyId}::uuid FOR SHARE`);
        const row = (locked.rows ?? [])[0] as { archived_at: unknown } | undefined;
        if (row?.archived_at) throw new ChatArchivedError();
    }
    const [threadMessage] = await executor.insert(threadMessages).values({ ...prepared.values, threadId }).onConflictDoNothing().returning();
    if (!threadMessage) {
        if (!input.clientMessageId) throw new Error("Message conflict");
        const [existing] = await executor.select().from(threadMessages).where(and(
            eq(threadMessages.companyId, input.companyId), eq(threadMessages.senderId, input.senderId!),
            eq(threadMessages.clientMessageId, input.clientMessageId),
        )).limit(1);
        if (!existing || existing.threadId !== threadId || existing.text !== prepared.values.text || JSON.stringify((existing.metadataJson as Record<string, unknown>)?.attachments ?? []) !== JSON.stringify((prepared.values.metadataJson as Record<string, unknown>).attachments ?? [])) throw new Error("Client message id conflict");
        return existing;
    }
    if (input.mirrorToLegacyChat) {
        await executor.insert(chatMessages).values({
            companyId: input.companyId,
            threadId,
            senderType: input.senderType,
            fromUserId: input.senderId || null,
            text: input.text,
            platformMessageId: input.platformMessageId || null,
            createdAt: input.createdAt || new Date(),
        });
    }
    return threadMessage;
}

/**
 * Stores a message. Pass `executor` (a transaction) to read and insert on the
 * caller's connection: a caller holding a transaction must never need a second
 * pooled connection here (see reportTaskOutcomeToManager).
 */
export async function appendThreadMessage(input: AppendThreadMessageInput, executor: Executor = db) {
    const prepared = await prepareThreadMessage(input, executor);
    const threadMessage = executor !== db
        ? await insertPreparedThreadMessage(executor, prepared)
        : input.requireLiveThread
            ? await db.transaction((tx) => insertPreparedThreadMessage(tx, prepared))
            : await insertPreparedThreadMessage(db, prepared);

    if (input.senderType === "agent") {
        await postLoopGuardNoticeIfNeeded(input.companyId, input.threadId);
        // Mentions of people and pending decisions (```choices) notify them.
        await notifyAgentMessage(input.companyId, threadMessage);
    }

    return threadMessage;
}

export async function updateThreadExecutionState(input: {
    companyId: string;
    threadId: string;
    actorType: "agent" | "human";
    actorId?: string | null;
    targetState: ExecutionState;
    // When given, only this specific message advances instead of every
    // unresolved message in the thread. Required for "resolved": that
    // transition means "a reply now exists for this exact message" —
    // applying it thread-wide would mark still-unprocessed queued messages
    // as done the instant an earlier one finishes, before the agent has
    // even started them. Hermes supplies messageId for every transition,
    // keeping follow-ups queued until their own dispatch starts.
    messageId?: string | null;
}) {
    const targetState = normalizeExecutionState(input.targetState);
    if (!targetState) return [];

    const outstanding = await db.select().from(threadMessages).where(and(
        eq(threadMessages.companyId, input.companyId),
        eq(threadMessages.threadId, input.threadId),
        // People's messages, and work the system hands an agent (daily review,
        // approval decisions, requests from other platforms) — those are
        // created queued; other system notices are created resolved.
        inArray(threadMessages.senderType, ["human", "system"]),
        ne(threadMessages.deliveryState, "resolved"),
        ne(threadMessages.deliveryState, "cancelled"),
        input.messageId ? eq(threadMessages.id, input.messageId) : undefined,
    ));

    const toUpdate = outstanding.filter((m) => m.deliveryState !== targetState);
    if (toUpdate.length === 0) return [];

    const updated = await Promise.all(toUpdate.map(async (m) => {
        const metadata = (m.metadataJson as Record<string, unknown>) || {};
        // A runtime putting an in-flight prompt back in the queue means that
        // attempt failed and it will retry. Count it: agent health reads it.
        const isRetry = input.actorType === "agent" && m.deliveryState === "acting" && targetState === "queued";
        const [row] = await db.update(threadMessages).set({
            deliveryState: targetState,
            metadataJson: {
                ...metadata,
                executionStateUpdatedAt: new Date().toISOString(),
                executionStateUpdatedBy: input.actorType,
                executionActorId: input.actorId || null,
                ...(isRetry ? {
                    failedAttempts: (Number(metadata.failedAttempts) || 0) + 1,
                    lastFailedAt: new Date().toISOString(),
                } : {}),
            },
        }).where(and(eq(threadMessages.id, m.id), ne(threadMessages.deliveryState, "cancelled"))).returning();
        return row;
    }));

    return updated.filter((row): row is typeof threadMessages.$inferSelect => Boolean(row));
}

/**
 * A runtime gave up on a prompt after exhausting its retries. Mark that one
 * human message as failed (cancelled + runtimeFailure) so it is visible in the
 * transcript, agent health, and a notification — instead of sitting "queued"
 * forever. Returns the updated message, or null when nothing applies.
 */
export async function markMessageFailedByRuntime(input: {
    companyId: string;
    threadId: string;
    messageId: string;
    agentId: string;
    reason?: string | null;
}) {
    const [message] = await db.select().from(threadMessages).where(and(
        eq(threadMessages.id, input.messageId),
        eq(threadMessages.companyId, input.companyId),
        eq(threadMessages.threadId, input.threadId),
        inArray(threadMessages.senderType, ["human", "system"]),
    )).limit(1);
    if (!message || message.deliveryState === "resolved" || message.deliveryState === "cancelled") return null;
    const metadata = (message.metadataJson as Record<string, unknown>) || {};
    const [row] = await db.update(threadMessages).set({
        deliveryState: "cancelled",
        metadataJson: {
            ...metadata,
            runtimeFailure: {
                agentId: input.agentId,
                at: new Date().toISOString(),
                attempts: Number(metadata.failedAttempts) || null,
                reason: input.reason ? String(input.reason).slice(0, 300) : null,
            },
            executionStateUpdatedAt: new Date().toISOString(),
            executionStateUpdatedBy: "agent",
            executionActorId: input.agentId,
        },
    }).where(and(eq(threadMessages.id, message.id), ne(threadMessages.deliveryState, "cancelled"))).returning();
    return row ?? null;
}

export async function getThreadMessages(
    companyId: string,
    threadId: string,
    limit = 100,
    since?: Date | null,
    before?: Date | null
) {
    const conditions = [
        eq(threadMessages.companyId, companyId),
        eq(threadMessages.threadId, threadId),
    ];

    if (since) {
        conditions.push(gte(threadMessages.createdAt, since));
    }
    if (before) {
        conditions.push(lt(threadMessages.createdAt, before));
    }

    const rows = await db.select().from(threadMessages)
        .where(and(...conditions))
        .orderBy(desc(threadMessages.createdAt))
        .limit(limit);

    return rows.reverse();
}

export async function writeAgentMemory(input: {
    companyId: string;
    agentId: string;
    sessionId?: string | null;
    projectId?: string | null;
    taskId?: string | null;
    kind?: string;
    content: string;
    summary?: string | null;
    metadataJson?: Record<string, unknown>;
    snapshot?: string | null;
}) {
    const [entry] = await db.insert(agentMemoryEntries).values({
        companyId: input.companyId,
        agentId: input.agentId,
        sessionId: input.sessionId || null,
        projectId: input.projectId || null,
        taskId: input.taskId || null,
        kind: input.kind || "context",
        content: input.content,
        summary: input.summary || null,
        metadataJson: input.metadataJson || {},
    }).returning();

    const snapshotContent = input.snapshot || input.content;

    const [snapshot] = await db.insert(agentMemorySnapshots).values({
        companyId: input.companyId,
        agentId: input.agentId,
        sessionId: input.sessionId || null,
        content: snapshotContent,
        summary: input.summary || null,
    }).returning();

    await db.update(agents).set({
        memory: snapshotContent,
    }).where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)));

    return { entry, snapshot };
}

export async function readAgentMemory(companyId: string, agentId: string, limit = 20) {
    const [snapshot] = await db.select().from(agentMemorySnapshots)
        .where(and(eq(agentMemorySnapshots.companyId, companyId), eq(agentMemorySnapshots.agentId, agentId)))
        .orderBy(desc(agentMemorySnapshots.createdAt))
        .limit(1);

    const entries = await db.select().from(agentMemoryEntries)
        .where(and(eq(agentMemoryEntries.companyId, companyId), eq(agentMemoryEntries.agentId, agentId)))
        .orderBy(desc(agentMemoryEntries.createdAt))
        .limit(limit);

    return {
        snapshot: snapshot || null,
        entries: entries.reverse(),
    };
}

/**
 * Versions a runtime reports on register (bridge 0.9+). A field the runtime
 * omits is stored as null, so rolling a host back to bridge 0.3.x (which sends
 * none) shows it as legacy again.
 */
export interface RuntimeNodeVersions {
    bridgeVersion?: string | null;
    bridgeProtocol?: number | null;
    hermesVersion?: string | null;
    transport?: string | null;
    deployMode?: string | null;
    gatewayTopology?: string | null;
    hostFingerprint?: string | null;
}

export async function registerRuntimeNode(input: {
    companyId: string;
    runtimeId: string;
    name: string;
    hostname?: string | null;
    gatewayVersion?: string | null;
    capabilitiesJson?: unknown[];
    startedAt?: Date | null;
    /** The agent the registering token is bound to (null: company-wide token). */
    agentId?: string | null;
} & RuntimeNodeVersions) {
    const versions = {
        bridgeVersion: input.bridgeVersion || null,
        bridgeProtocol: input.bridgeProtocol ?? null,
        hermesVersion: input.hermesVersion || null,
        transport: input.transport || null,
        deployMode: input.deployMode || null,
        gatewayTopology: input.gatewayTopology || null,
        hostFingerprint: input.hostFingerprint || null,
    };
    const [existing] = await db.select().from(runtimeNodes).where(
        and(eq(runtimeNodes.companyId, input.companyId), eq(runtimeNodes.runtimeId, input.runtimeId))
    ).limit(1);

    if (existing) {
        const [updated] = await db.update(runtimeNodes).set({
            name: input.name,
            hostname: input.hostname || null,
            gatewayVersion: input.gatewayVersion || null,
            capabilitiesJson: input.capabilitiesJson || [],
            status: "active",
            startedAt: input.startedAt || existing.startedAt,
            lastSeenAt: new Date(),
            deletedAt: null,
            // A company-wide token keeps the agent a bound token recorded.
            agentId: input.agentId || existing.agentId,
            ...versions,
        }).where(eq(runtimeNodes.id, existing.id)).returning();

        return updated;
    }

    const [created] = await db.insert(runtimeNodes).values({
        companyId: input.companyId,
        runtimeId: input.runtimeId,
        name: input.name,
        hostname: input.hostname || null,
        gatewayVersion: input.gatewayVersion || null,
        capabilitiesJson: input.capabilitiesJson || [],
        startedAt: input.startedAt || null,
        lastSeenAt: new Date(),
        agentId: input.agentId || null,
        ...versions,
    }).returning();

    return created;
}

/** Another runtime counts as active for the same agent this long after its last sign of life. */
export const DUPLICATE_RUNTIME_WINDOW_MS = 120_000;

/** `duplicateRuntime` in the register response (null when none). */
export interface DuplicateRuntime {
    runtimeId: string;
    hostname: string | null;
    bridgeVersion: string | null;
    lastSeenAt: string;
}

/**
 * One runtime per agent (D19): another runtime id for the same agent that
 * showed a sign of life within the window — it registered/heartbeated
 * (`runtime_nodes.last_seen_at`) or opened/finished a run (`agent_runs`, which
 * also catches a 0.3.x bridge between its 10-minute re-registers). Returns the
 * most recent one, or null.
 */
export async function findDuplicateRuntime(input: {
    companyId: string;
    agentId: string;
    runtimeId: string;
    now?: Date;
    windowMs?: number;
}): Promise<DuplicateRuntime | null> {
    const now = input.now ?? new Date();
    const since = new Date(now.getTime() - (input.windowMs ?? DUPLICATE_RUNTIME_WINDOW_MS));

    const [node] = await db.select({
        runtimeId: runtimeNodes.runtimeId,
        hostname: runtimeNodes.hostname,
        bridgeVersion: runtimeNodes.bridgeVersion,
        lastSeenAt: runtimeNodes.lastSeenAt,
    }).from(runtimeNodes).where(and(
        eq(runtimeNodes.companyId, input.companyId),
        eq(runtimeNodes.agentId, input.agentId),
        ne(runtimeNodes.runtimeId, input.runtimeId),
        isNull(runtimeNodes.deletedAt),
        gte(runtimeNodes.lastSeenAt, since),
    )).orderBy(desc(runtimeNodes.lastSeenAt)).limit(1);

    // Timestamps are UTC `timestamp` columns: compare against an ISO string and
    // read epoch millis back, so neither side depends on the process timezone.
    const sinceUtc = since.toISOString();
    const runRows = await db.execute<{ runtime_id: string; bridge_version: string | null; seen_ms: string | number }>(sql`
        SELECT runtime_id, bridge_version,
               extract(epoch from greatest(started_at, coalesce(ended_at, started_at))) * 1000 AS seen_ms
        FROM agent_runs
        WHERE company_id = ${input.companyId} AND agent_id = ${input.agentId}
          AND runtime_id IS NOT NULL AND runtime_id <> ${input.runtimeId}
          AND (started_at >= ${sinceUtc}::timestamp OR ended_at >= ${sinceUtc}::timestamp)
        ORDER BY seen_ms DESC
        LIMIT 1`);
    const run = runRows.rows[0];
    const runSeenAt = run ? new Date(Math.round(Number(run.seen_ms))) : null;

    if (node && (!runSeenAt || node.lastSeenAt >= runSeenAt)) {
        return {
            runtimeId: node.runtimeId,
            hostname: node.hostname,
            bridgeVersion: node.bridgeVersion,
            lastSeenAt: node.lastSeenAt.toISOString(),
        };
    }
    if (run && runSeenAt) {
        return { runtimeId: run.runtime_id, hostname: null, bridgeVersion: run.bridge_version, lastSeenAt: runSeenAt.toISOString() };
    }
    return null;
}

export const GATEWAY_TOPOLOGIES = ["standalone", "shared", "managed"] as const;
export type GatewayTopology = (typeof GATEWAY_TOPOLOGIES)[number];

/** A shared-topology node from another company blocks a host only while this recent. */
export const SHARED_HOST_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * D21: a shared Hermes gateway may only serve one Emperor company. False only
 * when the registering runtime runs in `shared` topology and another
 * company's live `shared` runtime reported the same host fingerprint. The
 * self-reported hostname is never trusted across tenants. Crosses tenants on
 * purpose and returns only a boolean. No fingerprint (or not shared) → true,
 * so this never blocks a runtime that cannot identify its host. Nodes unseen
 * for SHARED_HOST_WINDOW_MS are ignored so a stale row cannot lock a host.
 */
export async function sharedHostOk(input: {
    companyId: string;
    hostFingerprint: string | null | undefined;
    gatewayTopology: string | null | undefined;
    now?: Date;
}): Promise<boolean> {
    const fingerprint = input.hostFingerprint?.trim();
    if (!fingerprint || input.gatewayTopology !== "shared") return true;
    const since = new Date((input.now ?? new Date()).getTime() - SHARED_HOST_WINDOW_MS);
    const [foreign] = await db.select({ id: runtimeNodes.id }).from(runtimeNodes).where(and(
        eq(runtimeNodes.hostFingerprint, fingerprint),
        eq(runtimeNodes.gatewayTopology, "shared"),
        ne(runtimeNodes.companyId, input.companyId),
        isNull(runtimeNodes.deletedAt),
        gte(runtimeNodes.lastSeenAt, since),
    )).limit(1);
    return !foreign;
}

/**
 * Refresh a runtime node's liveness (for a heartbeat that names its runtime),
 * so duplicate detection sees runtimes between their register calls. No-op
 * for an unknown runtime id.
 */
export async function touchRuntimeNode(companyId: string, runtimeId: string, now: Date = new Date()): Promise<void> {
    await db.update(runtimeNodes).set({ lastSeenAt: now, status: "active" }).where(and(
        eq(runtimeNodes.companyId, companyId),
        eq(runtimeNodes.runtimeId, runtimeId),
        isNull(runtimeNodes.deletedAt),
    ));
}

export async function startAgentSession(input: {
    companyId: string;
    agentId: string;
    runtimeNodeId?: string | null;
    openclawSessionId: string;
    sessionType?: string | null;
    channel?: string | null;
    startedAt?: Date | null;
    checkpointJson?: Record<string, unknown> | null;
}) {
    const [existing] = await db.select().from(agentSessions).where(
        and(
            eq(agentSessions.companyId, input.companyId),
            eq(agentSessions.agentId, input.agentId),
            eq(agentSessions.openclawSessionId, input.openclawSessionId),
            or(eq(agentSessions.status, "starting"), eq(agentSessions.status, "active"), eq(agentSessions.status, "degraded"))
        )
    ).orderBy(desc(agentSessions.createdAt)).limit(1);

    if (existing) {
        const [updated] = await db.update(agentSessions).set({
            runtimeNodeId: input.runtimeNodeId || existing.runtimeNodeId,
            sessionType: input.sessionType || existing.sessionType,
            channel: input.channel || existing.channel,
            checkpointJson: input.checkpointJson || existing.checkpointJson,
            lastWakeAt: new Date(),
            checkinDeadlineAt: nextCheckinDeadline(),
            wakeAttempts: 0,
            lifecycleGeneration: (existing.lifecycleGeneration || 0) + 1,
            lastProvisionError: null,
            status: "active",
        }).where(eq(agentSessions.id, existing.id)).returning();

        return updated;
    }

    const [created] = await db.insert(agentSessions).values({
        companyId: input.companyId,
        agentId: input.agentId,
        runtimeNodeId: input.runtimeNodeId || null,
        openclawSessionId: input.openclawSessionId,
        sessionType: input.sessionType || "main",
        channel: input.channel || null,
        checkpointJson: input.checkpointJson || null,
        startedAt: input.startedAt || new Date(),
        lastWakeAt: new Date(),
        checkinDeadlineAt: nextCheckinDeadline(),
        wakeAttempts: 0,
        lifecycleGeneration: 1,
        status: "active",
    }).returning();

    return created;
}

export async function checkpointAgentSession(input: {
    companyId: string;
    sessionId: string;
    checkpointJson: Record<string, unknown>;
    status?: string;
    syncStatus?: string;
    summary?: string | null;
}) {
    const [updated] = await db.update(agentSessions).set({
        checkpointJson: input.checkpointJson,
        lastCheckpointAt: new Date(),
        status: input.status || "active",
        syncStatus: input.syncStatus || "synced",
        lastProvisionError: null,
        summary: input.summary || undefined,
    }).where(
        and(eq(agentSessions.id, input.sessionId), eq(agentSessions.companyId, input.companyId))
    ).returning();

    return updated;
}

export async function endAgentSession(input: {
    companyId: string;
    sessionId: string;
    status?: string;
    summary?: string | null;
    checkpointJson?: Record<string, unknown> | null;
}) {
    const [updated] = await db.update(agentSessions).set({
        status: input.status || "ended",
        summary: input.summary || null,
        checkpointJson: input.checkpointJson || undefined,
        lastCheckpointAt: input.checkpointJson ? new Date() : undefined,
        checkinDeadlineAt: null,
        endedAt: new Date(),
    }).where(
        and(eq(agentSessions.id, input.sessionId), eq(agentSessions.companyId, input.companyId))
    ).returning();

    return updated;
}

export async function getCompanyContext(companyId: string) {
    const [company] = await db.select({ contextNotes: companies.contextNotes }).from(companies)
        .where(eq(companies.id, companyId))
        .limit(1);

    return company?.contextNotes || null;
}

export async function getLatestManagedSecret(integrationId: string, companyId: string) {
    const [secretVersion] = await db.select().from(integrationSecretVersions)
        .where(and(
            eq(integrationSecretVersions.integrationId, integrationId),
            eq(integrationSecretVersions.companyId, companyId),
            isNull(integrationSecretVersions.revokedAt)
        ))
        .orderBy(desc(integrationSecretVersions.version))
        .limit(1);

    return secretVersion || null;
}

export async function logCredentialAccess(input: {
    companyId: string;
    integrationId: string;
    agentId?: string | null;
    sessionId?: string | null;
    action: string;
    status: string;
    reason?: string | null;
    metadataJson?: Record<string, unknown>;
}) {
    await db.insert(credentialAccessLogs).values({
        companyId: input.companyId,
        integrationId: input.integrationId,
        agentId: input.agentId || null,
        sessionId: input.sessionId || null,
        action: input.action,
        status: input.status,
        reason: input.reason || null,
        metadataJson: input.metadataJson || {},
    });
}
