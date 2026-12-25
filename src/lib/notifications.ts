import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import {
    agents,
    companyMembers,
    companyNotificationWebhooks,
    messageThreads,
    notificationPreferences,
    notifications,
    threadMessages,
    threadParticipants,
    users,
} from "@/db/schema";
import { isEmailConfigured, sendEmail } from "@/lib/email";
import { emailLocale, serverTranslator } from "@/i18n/server-translator";
import type { Locale } from "@/i18n/config";
import { getAppUrl } from "@/lib/env";
import { mentionedAgentIds } from "@/lib/message-routing";
import { directThreadLink, isPrivateDirectThread } from "@/lib/direct-chat-mode";
import { decryptSecretPayload } from "@/lib/secrets";
import { checkWebhookTarget, pinnedPost } from "@/lib/llm-endpoint-policy";
import { taskHref } from "@/lib/task-story";
import { richMessagePreview } from "@/lib/rich-preview";
import { isNoReply } from "@/lib/no-reply";

/**
 * Notifications: what a person needs to know without watching the app.
 *
 * Every notification lands in the in-app inbox. Email (per person, per kind,
 * when SMTP is configured) and one company webhook (Slack, Discord, or JSON)
 * are optional channels. Repeats collapse through a dedupe key, so a busy
 * thread produces one notification per window, not one per message.
 *
 * Delivery never breaks the action that caused it: every public `notify*`
 * catches its own failures.
 */

export const NOTIFICATION_KINDS = ["mention", "decision", "approval", "task_assigned", "agent_failed", "agent_down", "incident", "stall", "loop_paused", "doctrine", "view_transferred", "agent_transferred"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const NOTIFICATION_KIND_LABELS: Record<NotificationKind, string> = {
    mention: "An agent @mentions you",
    decision: "An agent is waiting on your decision",
    approval: "An approval is requested",
    task_assigned: "A task is assigned to you",
    agent_failed: "An agent could not process your message",
    agent_down: "An agent goes offline with work waiting",
    incident: "A serious incident opens",
    stall: "A task has stalled",
    loop_paused: "Agent conversation paused",
    doctrine: "New team doctrine available",
    view_transferred: "A view is handed to you or away from you",
    agent_transferred: "An agent is handed to you or away from you",
};

/**
 * What a phone may be notified about: every inbox kind plus push-only
 * "reply" (an agent answered you in a direct chat). Replies are not inbox
 * rows, emails or webhooks: the chat itself is their record.
 */
export const MOBILE_PUSH_KINDS = [...NOTIFICATION_KINDS, "reply"] as const;
export const DEFAULT_MOBILE_PUSH_KINDS = ["approval", "decision", "mention", "reply", "agent_failed", "agent_down"];

/** Default email kinds for someone who never changed their preferences. */
export const DEFAULT_EMAIL_KINDS: NotificationKind[] = [...NOTIFICATION_KINDS];

const DEDUPE_WINDOW_MS = 10 * 60 * 1000;

export interface NotificationInput {
    kind: NotificationKind;
    title: string;
    body?: string | null;
    link?: string | null;
    sourceType?: string | null;
    sourceId?: string | null;
    /** Repeats with the same key inside the window collapse into one. */
    dedupeKey?: string | null;
    /**
     * Set when the event is about a private direct thread. Company-wide
     * channels (the webhook: Slack, Discord, generic) then get only this
     * content-free title, never the message text, link or ids. The recipient's
     * own in-app notification and email keep the full details.
     */
    privateOutboundTitle?: string | null;
}

/** What a company-wide outbound channel may see of a notification. */
export function outboundNotification(input: NotificationInput): NotificationInput {
    if (!input.privateOutboundTitle) return input;
    return { kind: input.kind, title: input.privateOutboundTitle, body: null, link: null, sourceType: null, sourceId: null, dedupeKey: input.dedupeKey ?? null };
}

function windowBucket(now = Date.now()): number {
    return Math.floor(now / DEDUPE_WINDOW_MS);
}

function clip(text: string | null | undefined, max: number): string | null {
    if (!text) return null;
    const clean = text.replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ").trim();
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean || null;
}

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]!));
}

// ─── Core ──────────────────────────────────────────────────────────────────

/**
 * Create notifications for `userIds` and fan them out to email and the
 * company webhook. Returns how many new notifications were created.
 */
export async function notify(companyId: string, userIds: string[], input: NotificationInput): Promise<number> {
    const recipients = [...new Set(userIds.filter(Boolean))];
    if (recipients.length === 0) return 0;
    try {
        const dedupeKey = input.dedupeKey ? `${input.dedupeKey}:${windowBucket()}` : null;
        const rows = await db.insert(notifications).values(recipients.map((userId) => ({
            companyId,
            userId,
            kind: input.kind,
            title: input.title.slice(0, 200),
            body: clip(input.body, 500),
            link: input.link ?? null,
            sourceType: input.sourceType ?? null,
            sourceId: input.sourceId ?? null,
            dedupeKey,
        }))).onConflictDoNothing().returning();
        if (rows.length === 0) return 0;

        await Promise.allSettled([
            deliverEmails(companyId, rows),
            deliverWebhook(companyId, input),
            import("@/lib/mobile-push").then(({ deliverMobilePush }) => deliverMobilePush(companyId, rows)),
        ]);
        return rows.length;
    } catch (error) {
        console.warn("[notifications] notify failed:", error instanceof Error ? error.message : error);
        return 0;
    }
}

async function deliverEmails(companyId: string, rows: (typeof notifications.$inferSelect)[]) {
    if (!(await isEmailConfigured()) || rows.length === 0) return;
    const userIds = rows.map((r) => r.userId);
    const [people, prefs] = await Promise.all([
        db.select({ id: users.id, email: users.email, locale: users.locale }).from(users).where(inArray(users.id, userIds)),
        db.select().from(notificationPreferences).where(and(eq(notificationPreferences.companyId, companyId), inArray(notificationPreferences.userId, userIds))),
    ]);
    const emailOf = new Map(people.map((p) => [p.id, p.email]));
    // The subject and body are the stored notification (English); the frame around them is in the recipient's language.
    const localeOf = new Map(people.map((p) => [p.id, emailLocale(null, p.locale ?? null)]));
    const kindsOf = new Map(prefs.map((p) => [p.userId, new Set(p.emailKinds)]));
    const base = getAppUrl();
    for (const row of rows) {
        const wanted = kindsOf.get(row.userId) ?? new Set<string>(DEFAULT_EMAIL_KINDS);
        const to = emailOf.get(row.userId);
        if (!to || !wanted.has(row.kind)) continue;
        const link = row.link ? `${base}${row.link.startsWith("/") ? "" : "/"}${row.link}` : base;
        const sent = await sendEmail({ to, subject: row.title, html: notificationEmailHtml(row.title, row.body, link, localeOf.get(row.userId)) });
        if (sent) await db.update(notifications).set({ emailedAt: new Date() }).where(eq(notifications.id, row.id));
    }
}

export function notificationEmailHtml(title: string, body: string | null, link: string, locale: Locale = "en"): string {
    const t = serverTranslator(locale);
    return `
    <div style="font-family: -apple-system, Segoe UI, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #18181b;">
        <p style="margin: 0 0 4px; font-size: 12px; letter-spacing: .12em; text-transform: uppercase; color: #0891b2;">EmperorClaw</p>
        <h1 style="margin: 0 0 12px; font-size: 18px;">${escapeHtml(title)}</h1>
        ${body ? `<p style="margin: 0 0 20px; font-size: 14px; line-height: 1.5; color: #3f3f46;">${escapeHtml(body)}</p>` : ""}
        <a href="${escapeHtml(link)}" style="display: inline-block; background: #22d3ee; color: #083344; padding: 10px 16px; border-radius: 8px; font-weight: 600; text-decoration: none;">${escapeHtml(t("email.notification.open"))}</a>
        <p style="margin: 24px 0 0; font-size: 12px; color: #71717a;">${escapeHtml(t("email.notification.footer"))}</p>
    </div>`;
}

// ─── Webhook ───────────────────────────────────────────────────────────────

export type WebhookFormat = "slack" | "discord" | "generic";

export function detectWebhookFormat(url: string): WebhookFormat {
    try {
        const host = new URL(url).hostname;
        if (host === "hooks.slack.com") return "slack";
        if (host === "discord.com" || host === "discordapp.com" || host.endsWith(".discord.com")) return "discord";
    } catch { /* fall through */ }
    return "generic";
}

export function webhookPayload(format: WebhookFormat, input: NotificationInput, link: string | null) {
    const line = `*${input.title}*${input.body ? `\n${clip(input.body, 400)}` : ""}${link ? `\n${link}` : ""}`;
    if (format === "slack") return { text: line };
    if (format === "discord") return { content: line.replace(/^\*(.*)\*/, "**$1**").slice(0, 1900) };
    return { source: "emperorclaw", kind: input.kind, title: input.title, body: clip(input.body, 1000), link };
}

async function deliverWebhook(companyId: string, input: NotificationInput) {
    const [hook] = await db.select().from(companyNotificationWebhooks)
        .where(and(eq(companyNotificationWebhooks.companyId, companyId), eq(companyNotificationWebhooks.enabled, true)))
        .limit(1);
    if (!hook || !hook.kinds.includes(input.kind)) return;
    // Company-wide channel: a private-thread event goes out content-free.
    await postWebhook(hook, outboundNotification(input));
}

/** The network POST a webhook delivery makes; tests replace it to observe payloads without a network. */
let webhookTransport: typeof pinnedPost = pinnedPost;

export function setWebhookDeliveryForTests(transport: typeof pinnedPost | null): void {
    webhookTransport = transport ?? pinnedPost;
}

/** Post one notification to a stored webhook; records the outcome on the row. */
export async function postWebhook(hook: typeof companyNotificationWebhooks.$inferSelect, input: NotificationInput): Promise<{ ok: boolean; error?: string }> {
    let url: string | null = null;
    try {
        const decrypted = decryptSecretPayload(hook.encryptedUrl) as { url?: string } | null;
        url = decrypted?.url ?? null;
    } catch {
        url = null;
    }
    if (!url) {
        await db.update(companyNotificationWebhooks).set({ lastError: "Webhook URL can't be decrypted (check EMPEROR_CLAW_MASTER_KEY)", updatedAt: new Date() }).where(eq(companyNotificationWebhooks.id, hook.id));
        return { ok: false, error: "Webhook URL can't be decrypted" };
    }
    const base = getAppUrl();
    const link = input.link ? `${base}${input.link.startsWith("/") ? "" : "/"}${input.link}` : null;
    // Check the host again at delivery time and connect to the address it
    // resolves to now (pinned), not to whatever DNS answers a moment later.
    const target = await checkWebhookTarget(url);
    if (!target.ok) {
        await db.update(companyNotificationWebhooks).set({ lastError: target.error, updatedAt: new Date() }).where(eq(companyNotificationWebhooks.id, hook.id));
        return { ok: false, error: target.error };
    }
    try {
        const res = await webhookTransport(target.url.toString(), target.addresses[0], { "Content-Type": "application/json" }, JSON.stringify(webhookPayload(hook.format as WebhookFormat, input, link)), 8000);
        const error = res.status >= 200 && res.status < 300 ? null : `HTTP ${res.status}`;
        await db.update(companyNotificationWebhooks).set({ lastDeliveryAt: new Date(), lastError: error, updatedAt: new Date() }).where(eq(companyNotificationWebhooks.id, hook.id));
        return error ? { ok: false, error } : { ok: true };
    } catch (e) {
        const error = e instanceof Error ? e.message : "Request failed";
        await db.update(companyNotificationWebhooks).set({ lastError: error.slice(0, 300), updatedAt: new Date() }).where(eq(companyNotificationWebhooks.id, hook.id));
        return { ok: false, error };
    }
}

// ─── Recipients ────────────────────────────────────────────────────────────

/** Owners and admins: who hears about approvals and incidents. */
export async function companyAdminIds(companyId: string): Promise<string[]> {
    const rows = await db.select({ userId: companyMembers.userId }).from(companyMembers)
        .where(and(eq(companyMembers.companyId, companyId), inArray(companyMembers.role, ["owner", "admin"])));
    return rows.map((r) => r.userId);
}

/** Company people an agent's text @mentions, by display name or email name. */
export async function mentionedHumanIds(companyId: string, text: string): Promise<string[]> {
    if (!text.includes("@")) return [];
    const people = await db.select({ id: users.id, displayName: users.displayName, email: users.email })
        .from(companyMembers)
        .innerJoin(users, eq(users.id, companyMembers.userId))
        .where(and(eq(companyMembers.companyId, companyId), isNull(users.deletedAt)));
    const roster = people.flatMap((p) => [
        ...(p.displayName ? [{ id: p.id, name: p.displayName }] : []),
        { id: p.id, name: p.email.split("@")[0] },
    ]);
    // People are notified by display name or email name only, never by a
    // single name token (that alias is for agent routing).
    return [...mentionedAgentIds(text, roster, { tokenAliases: false })];
}

type NotifiedThread = { id: string; type: string; ownerUserId?: string | null; isPrivate?: boolean | null };

function threadLink(thread: NotifiedThread, agentId: string | null): string {
    if (thread.type === "group") return `/messages?group=${thread.id}`;
    // The exact conversation: a private thread, or the agent's shared one.
    if (thread.type === "direct") return directThreadLink(thread.id, agentId);
    return "/messages";
}

// ─── Triggers ──────────────────────────────────────────────────────────────

/**
 * An agent posted: tell people it @mentioned, and — when the message carries
 * a ```choices block — the people it is waiting on.
 */
export async function notifyAgentMessage(companyId: string, message: typeof threadMessages.$inferSelect): Promise<void> {
    try {
        if (message.senderType !== "agent") return;
        const text = message.text || "";
        const hasChoices = /^\s*(`{3,}|~{3,})\s*choices\b/im.test(text);
        const quiet = !text.trim() || isNoReply(text);
        if (quiet) return;

        const [thread] = await db.select({ id: messageThreads.id, type: messageThreads.type, title: messageThreads.title, ownerUserId: messageThreads.ownerUserId, isPrivate: messageThreads.isPrivate })
            .from(messageThreads).where(eq(messageThreads.id, message.threadId)).limit(1);
        if (!thread) return;
        // Group/team chatter only reaches people it @mentions or asks to decide.
        if (thread.type !== "direct" && !text.includes("@") && !hasChoices) return;
        const [agent] = message.senderId
            ? await db.select({ id: agents.id, name: agents.name }).from(agents).where(eq(agents.id, message.senderId)).limit(1)
            : [];
        const agentName = agent?.name ?? "An agent";
        const where = thread.type === "group" ? ` in ${thread.title || "a group"}` : thread.type === "team" ? " in team chat" : "";
        const link = threadLink(thread, agent?.id ?? null);
        // Readable text, never a raw ```choices JSON block.
        const preview = richMessagePreview(text);
        const isPrivate = isPrivateDirectThread(thread);

        // A private direct thread is only its owner's: nobody else is told
        // about (or linked to) a conversation they cannot open.
        const mentioned = text.includes("@")
            ? (await mentionedHumanIds(companyId, text)).filter((id) => !isPrivateDirectThread(thread) || id === thread.ownerUserId)
            : [];
        // A decision is the more specific signal: whoever it is for gets that
        // one notification, not a second "mentioned you" for the same message.
        const decisionFor = hasChoices ? (mentioned.length ? mentioned : await threadHumans(companyId, thread)) : [];
        const mentionOnly = mentioned.filter((id) => !decisionFor.includes(id));

        if (mentionOnly.length) {
            await notify(companyId, mentionOnly, {
                kind: "mention",
                title: `${agentName} mentioned you${where}`,
                privateOutboundTitle: isPrivate ? `${agentName} mentioned a teammate in a private chat` : null,
                body: preview,
                link,
                sourceType: "message",
                sourceId: message.id,
                dedupeKey: `mention:${thread.id}`,
            });
        }
        if (decisionFor.length) {
            await notify(companyId, decisionFor, {
                kind: "decision",
                title: `${agentName} is waiting on your decision${where}`,
                privateOutboundTitle: isPrivate ? `${agentName} needs a decision from a teammate in a private chat` : null,
                body: preview,
                link,
                sourceType: "message",
                sourceId: message.id,
                dedupeKey: `decision:${thread.id}`,
            });
        }
        // A plain answer in your direct chat: a phone notification you can reply to.
        // Only when it answers a person: work an agent does for another agent or for
        // the system (a task assigned, an org report) is not a reply to you.
        if (thread.type === "direct" && await answersAHuman(companyId, message)) {
            const already = new Set([...mentionOnly, ...decisionFor]);
            // Nobody is buzzed about a reply in a chat they have open in front of them.
            const { isViewing } = await import("@/lib/thread-presence");
            const readers = (await threadHumans(companyId, thread)).filter((id) => !already.has(id) && !isViewing(companyId, thread.id, id));
            if (readers.length) {
                const { pushOnlyToPhones } = await import("@/lib/mobile-push");
                await pushOnlyToPhones(companyId, readers, {
                    kind: "reply", title: agentName, body: preview, sourceType: "message", sourceId: message.id,
                    reply: { agentId: agent?.id ?? null, threadId: thread.id },
                });
            }
        }
    } catch (error) {
        console.warn("[notifications] agent message:", error instanceof Error ? error.message : error);
    }
}

/**
 * Whether an agent's message answers a person: the message it replies to (or,
 * without that link, the last non-agent message before it) was written by a human.
 */
export async function answersAHuman(companyId: string, message: typeof threadMessages.$inferSelect): Promise<boolean> {
    const replyTo = (message.metadataJson as Record<string, unknown> | null)?.replyToMessageId;
    if (typeof replyTo === "string" && /^[0-9a-f-]{36}$/i.test(replyTo)) {
        const [target] = await db.select({ senderType: threadMessages.senderType }).from(threadMessages)
            .where(and(eq(threadMessages.companyId, companyId), eq(threadMessages.id, replyTo))).limit(1);
        if (target) return target.senderType === "human";
    }
    const [last] = await db.select({ senderType: threadMessages.senderType }).from(threadMessages).where(and(
        eq(threadMessages.companyId, companyId),
        eq(threadMessages.threadId, message.threadId),
        sql`${threadMessages.senderType} <> 'agent'`,
        sql`${threadMessages.createdAt} <= ${message.createdAt}`,
    )).orderBy(desc(threadMessages.createdAt)).limit(1);
    return last?.senderType === "human";
}

/** The people a thread's decision is for: group members, a private thread's owner, or who spoke last in a shared direct thread. */
async function threadHumans(companyId: string, thread: NotifiedThread): Promise<string[]> {
    if (thread.type === "group") {
        const rows = await db.select({ ref: threadParticipants.participantRef }).from(threadParticipants).where(and(
            eq(threadParticipants.companyId, companyId),
            eq(threadParticipants.threadId, thread.id),
            eq(threadParticipants.participantType, "human"),
            sql`${threadParticipants.role} <> 'reader'`,
        ));
        return rows.map((r) => r.ref).filter((r): r is string => Boolean(r));
    }
    // A private thread is its owner's alone; an orphaned one (owner gone) nobody's.
    if (isPrivateDirectThread(thread)) return thread.ownerUserId ? [thread.ownerUserId] : [];
    if (thread.type === "direct") {
        const [last] = await db.select({ senderId: threadMessages.senderId }).from(threadMessages).where(and(
            eq(threadMessages.companyId, companyId),
            eq(threadMessages.threadId, thread.id),
            eq(threadMessages.senderType, "human"),
        )).orderBy(desc(threadMessages.createdAt)).limit(1);
        return last?.senderId ? [last.senderId] : [];
    }
    return [];
}

/** A runtime gave up on someone's message after its retries. */
export async function notifyRuntimeFailure(companyId: string, message: typeof threadMessages.$inferSelect, agentId: string): Promise<void> {
    if (!message.senderId || message.senderType !== "human") return;
    const [agent] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).limit(1);
    const [thread] = await db.select({ id: messageThreads.id, type: messageThreads.type, ownerUserId: messageThreads.ownerUserId, isPrivate: messageThreads.isPrivate }).from(messageThreads).where(eq(messageThreads.id, message.threadId)).limit(1);
    await notify(companyId, [message.senderId], {
        kind: "agent_failed",
        title: `${agent?.name ?? "An agent"} couldn't process your message`,
        privateOutboundTitle: thread && isPrivateDirectThread(thread) ? `${agent?.name ?? "An agent"} couldn't process a message in a private chat` : null,
        body: `It gave up after several attempts: "${clip(message.text, 160) ?? ""}". Send it again, or check the agent's health.`,
        link: thread ? threadLink(thread, agentId) : "/messages",
        sourceType: "message",
        sourceId: message.id,
        dedupeKey: `agent_failed:${message.id}`,
    });
}

export async function notifyApprovalRequested(companyId: string, approval: { id: string; rationale: string | null; requesterAgentId: string | null; actionType: string }): Promise<void> {
    try {
        const [agent] = approval.requesterAgentId
            ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, approval.requesterAgentId)).limit(1)
            : [];
        await notify(companyId, await companyAdminIds(companyId), {
            kind: "approval",
            title: `${agent?.name ?? "An agent"} requests approval`,
            body: approval.rationale || `Action: ${approval.actionType}`,
            link: "/approvals",
            sourceType: "approval",
            sourceId: approval.id,
            dedupeKey: `approval:${approval.id}`,
        });
    } catch (error) {
        console.warn("[notifications] approval:", error instanceof Error ? error.message : error);
    }
}

/** A task got a human assignee (a company member). */
export async function notifyTaskAssigned(companyId: string, task: { id: string; projectId: string; assignedMemberId: string | null; inputJson: unknown; taskType: string }, previousMemberId?: string | null): Promise<void> {
    try {
        if (!task.assignedMemberId || task.assignedMemberId === previousMemberId) return;
        const [member] = await db.select({ userId: companyMembers.userId }).from(companyMembers)
            .where(and(eq(companyMembers.id, task.assignedMemberId), eq(companyMembers.companyId, companyId))).limit(1);
        if (!member) return;
        const input = task.inputJson && typeof task.inputJson === "object" ? task.inputJson as Record<string, unknown> : {};
        const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : task.taskType;
        await notify(companyId, [member.userId], {
            kind: "task_assigned",
            title: `Task assigned to you: ${title}`,
            body: typeof input.description === "string" ? input.description : null,
            link: taskHref(task.id),
            sourceType: "task",
            sourceId: task.id,
            dedupeKey: `task_assigned:${task.id}`,
        });
    } catch (error) {
        console.warn("[notifications] task assigned:", error instanceof Error ? error.message : error);
    }
}

const SERIOUS_SEVERITIES = new Set(["high", "critical"]);

export async function notifyIncident(companyId: string, incident: { id: string; severity: string; summary: string; reasonCode: string }): Promise<void> {
    try {
        if (!SERIOUS_SEVERITIES.has(incident.severity)) return;
        await notify(companyId, await companyAdminIds(companyId), {
            kind: "incident",
            title: `${incident.severity === "critical" ? "Critical" : "High"} incident: ${incident.reasonCode.replace(/_/g, " ")}`,
            body: incident.summary,
            link: "/",
            sourceType: "incident",
            sourceId: incident.id,
            dedupeKey: `incident:${incident.id}`,
        });
    } catch (error) {
        console.warn("[notifications] incident:", error instanceof Error ? error.message : error);
    }
}

/** An agent stopped sending heartbeats while it had work waiting. */
export async function notifyAgentDown(companyId: string, agent: { id: string; name: string }, pending: { openTasks: number; waitingMessages: number }): Promise<void> {
    try {
        const parts = [
            pending.waitingMessages ? `${pending.waitingMessages} message${pending.waitingMessages === 1 ? "" : "s"} waiting` : null,
            pending.openTasks ? `${pending.openTasks} open task${pending.openTasks === 1 ? "" : "s"}` : null,
        ].filter(Boolean);
        await notify(companyId, await companyAdminIds(companyId), {
            kind: "agent_down",
            title: `${agent.name} went offline with work waiting`,
            body: `${parts.join(" and ")}. Its runtime stopped checking in; restart it or reassign the work.`,
            link: "/agents/health",
            sourceType: "agent",
            sourceId: agent.id,
            dedupeKey: `agent_down:${agent.id}`,
        });
    } catch (error) {
        console.warn("[notifications] agent down:", error instanceof Error ? error.message : error);
    }
}
