"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import {
    IconArrowLeft,
    IconCheck,
    IconChecks,
    IconChevronDown,
    IconLayoutSidebarLeftCollapse,
    IconLayoutSidebarLeftExpand,
    IconMessages,
    IconPlus,
    IconSearch,
    IconSettings,
    IconUsers,
} from "@tabler/icons-react";
import { cn } from "@/lib/utils";
import { plainText } from "@/lib/attention-rules";
import { MotionItem, MotionList, PopPresence, Presence, Swap } from "@/components/ui/motion";
import { AgentContextMenu, EntityContextMenu, MENU_ICONS, absoluteUrl, useCopyToClipboard } from "@/components/entity-context-menu";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { AgentDirectChat } from "./agent-direct-chat";
import { AgentTeamChat } from "./agent-team-chat";
import { GroupDialog, type GroupDialogHuman } from "./group-dialog";
import { agentAvatarSrc } from "@/lib/avatar";
import { workLogThreadTitle } from "@/lib/direct-chat-mode";
import { EVERYONE_MENTION } from "./mention-textarea";
import { GroupIcon } from "@/components/group-icon";
import { EmptyState } from "@/components/ui/empty-state";
import { refreshNavBadges } from "@/components/use-nav-badges";
import { toast } from "sonner";
import { readLastChat, rememberableSelection, rememberLastChat, resolveDirectSelection, type DirectSelection } from "@/lib/chat-selection";
import { hasChatDraft } from "@/lib/chat-draft";
import { OPEN_CHAT_EVENT } from "@/lib/tour";
import { shortRole } from "@/lib/short-role";

type Agent = {
    id: string;
    name: string;
    role: string | null;
    avatarUrl: string | null;
    status: string;
    operatingState?: string | null;
};

type TeamMessage = {
    id: string;
    senderType: string;
    senderId?: string | null;
    fromUserId?: string | null;
    text: string;
    createdAt: string | Date;
};

type DirectThreadSummary = {
    agentId: string;
    threadId: string | null;
    agentName: string;
    agentRole: string | null;
    avatarUrl: string | null;
    status: string;
    unreadCount: number;
    lastMessageText: string | null;
    lastMessageAt: string | null;
    kind?: "operations" | "private";
};

export type GroupThreadSummary = {
    id: string;
    title: string;
    description: string | null;
    icon?: string | null;
    isAgentPair?: boolean;
    members: { kind: "agent" | "human"; id: string; name: string; role: string; avatarUrl?: string | null }[];
    unreadCount: number;
    lastMessageText: string | null;
    lastMessageAt: string | null;
};

/** Matches `.ec-push-out` in globals.css. */
const MOBILE_POP_MS = 260;
const GROUP_PREFIX = "group:";
// A direct thread by id: one of the person's own chats with an agent (main or extra), or a
// secondary one (an agent's Operations thread, or an earlier private one).
const DIRECT_THREAD_PREFIX = "thread:";



const ACTIVE_CONVERSATION_KEY = "emperor-messages-active-conversation";
const AGENT_CONVERSATIONS_KEY = "emperor-messages-show-agent-conversations";
const FOCUS_MODE_KEY = "emperor-messages-focus-mode";
const TEAM_CONVERSATION = "team";

/** Keep the address bar on the open conversation (`?agent=&thread=`, `?group=`), so a reload or a copied link opens it again. */
function syncUrl(query: { agent?: string | null; thread?: string | null; group?: string | null }) {
    try {
        const url = new URL(window.location.href);
        for (const key of ["agent", "thread", "group"] as const) {
            url.searchParams.delete(key);
            const value = query[key];
            if (value) url.searchParams.set(key, value);
        }
        const next = `${url.pathname}${url.search}${url.hash}`;
        if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== next) {
            window.history.replaceState(window.history.state, "", next);
        }
    } catch {
        // History unavailable: the remembered conversation still restores it.
    }
}

/** "5m ago", "3d ago" or "Oct 29" for a conversation's last message, in the viewer's language. */
function useRelativeMessageTime() {
    const t = useTranslations("messagingHub");
    const tTime = useTranslations("time");
    const format = useFormatter();
    return (value: string | null) => {
        if (!value) return t("noMessagesYet");
        const timestamp = new Date(value).getTime();
        if (Number.isNaN(timestamp)) return t("noMessagesYet");
        const diffMs = Date.now() - timestamp;
        const diffMinutes = Math.floor(diffMs / 60000);
        if (diffMinutes < 1) return t("justNow");
        if (diffMinutes < 60) return tTime("minutesAgo", { count: diffMinutes });
        const diffHours = Math.floor(diffMinutes / 60);
        if (diffHours < 24) return tTime("hoursAgo", { count: diffHours });
        const diffDays = Math.floor(diffHours / 24);
        if (diffDays < 7) return tTime("daysAgo", { count: diffDays });
        return format.dateTime(new Date(value), { month: "short", day: "numeric" });
    };
}

export function MessagingHub({
    agents,
    directThreads,
    secondaryDirectThreads = [],
    initialTeamMessages = [],
    initialTeamHasMore = false,
    teamThreadId,
    teamUnreadCount = 0,
    groups = [],
    humans = [],
    currentUserId = null,
    extraChatAgents = {},
}: {
    agents: Agent[];
    directThreads: DirectThreadSummary[];
    secondaryDirectThreads?: DirectThreadSummary[];
    /** Private mode: the person's open extra chats, thread id → agent id (they share the agent's row). */
    extraChatAgents?: Record<string, string>;
    initialTeamMessages?: TeamMessage[];
    initialTeamHasMore?: boolean;
    teamThreadId: string;
    teamUnreadCount?: number;
    groups?: GroupThreadSummary[];
    humans?: GroupDialogHuman[];
    currentUserId?: string | null;
}) {
    const t = useTranslations("messagingHub");
    const formatRelativeMessageTime = useRelativeMessageTime();
    const secondaryThreadLabel = (thread: DirectThreadSummary) => (thread.kind === "private" ? t("privateThread", { name: thread.agentName }) : workLogThreadTitle(thread.agentName));
    const router = useRouter();
    const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
    // The exact direct thread open for the selected agent: one of the person's chats
    // (main or extra) or a secondary thread; null = the agent's main chat.
    const [selectedDirectThreadId, setSelectedDirectThreadId] = useState<string | null>(null);
    // Unread across all of the person's chats with the open agent, live from its chat list.
    const [liveUnread, setLiveUnread] = useState<{ agentId: string; count: number } | null>(null);
    // Chats this page learned about after the server props (a chat created or opened here):
    // thread id → agent id, so the agent's row reopens them; archived ones are dropped.
    const [clientChatAgents, setClientChatAgents] = useState<Record<string, string>>({});
    const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
    const [groupDialog, setGroupDialog] = useState<{ mode: "create" } | { mode: "edit"; groupId: string } | null>(null);
    const [showAgentConversations, setShowAgentConversations] = useState(false);
    const [searchQuery, setSearchQuery] = useState("");
    const [mobileChatOpen, setMobileChatOpen] = useState(false);
    // Phones: back keeps the thread on screen briefly so it can slide out (the pop).
    const [mobilePopping, setMobilePopping] = useState(false);
    const popTimer = useRef<number | null>(null);
    useEffect(() => () => { if (popTimer.current) window.clearTimeout(popTimer.current); }, []);
    const closeMobileChat = () => {
        setMobileChatOpen(false);
        setMobilePopping(true);
        if (popTimer.current) window.clearTimeout(popTimer.current);
        popTimer.current = window.setTimeout(() => { popTimer.current = null; setMobilePopping(false); }, MOBILE_POP_MS);
    };
    const [isFocused, setIsFocused] = useState(false);
    // "Mark all as read" zeroes the counts at once. Keyed to the props it
    // cleared: the next server refresh brings the real counts back.
    const [clearedFor, setClearedFor] = useState<DirectThreadSummary[] | null>(null);
    const [markingAllRead, setMarkingAllRead] = useState(false);
    const cleared = clearedFor === directThreads;
    const unread = (count: number) => (cleared ? 0 : count);
    // Exactly what the badge counts and read-all clears: not the Work logs.
    const hasListedUnread = !cleared && (
        teamUnreadCount > 0
        || groups.some((group) => group.unreadCount > 0)
        || directThreads.some((thread) => thread.unreadCount > 0)
        || secondaryDirectThreads.some((thread) => thread.kind !== "operations" && thread.unreadCount > 0)
    );

    const markAllRead = async () => {
        setMarkingAllRead(true);
        try {
            const res = await fetch("/api/chat/read-all", { method: "POST" });
            if (!res.ok) throw new Error(String(res.status));
            setClearedFor(directThreads);
            void refreshNavBadges();
            router.refresh();
        } catch {
            toast.error(t("markAllReadFailed"));
        } finally {
            setMarkingAllRead(false);
        }
    };

    const filteredThreads = useMemo(() => {
        return directThreads.filter((thread) =>
            thread.agentName.toLowerCase().includes(searchQuery.toLowerCase())
        );
    }, [directThreads, searchQuery]);

    const filteredSecondaryThreads = useMemo(() => {
        return secondaryDirectThreads.filter((thread) =>
            thread.agentName.toLowerCase().includes(searchQuery.toLowerCase())
        );
    }, [secondaryDirectThreads, searchQuery]);
    // The agent's shared/Operations thread (its Work log) is not listed among
    // people's chats; it still opens via its deep link and the agent's panel.
    const visibleSecondaryThreads = useMemo(
        () => filteredSecondaryThreads.filter((thread) => thread.kind !== "operations"),
        [filteredSecondaryThreads],
    );
    const activeSecondaryThread = useMemo(
        () => secondaryDirectThreads.find((thread) => thread.threadId === selectedDirectThreadId) ?? null,
        [secondaryDirectThreads, selectedDirectThreadId],
    );

    // Every listed chat of the person by thread id → agent id: the main chats and the extra ones.
    const knownThreads = useMemo(() => {
        const map: Record<string, string> = { ...extraChatAgents, ...clientChatAgents };
        for (const thread of directThreads) if (thread.threadId) map[thread.threadId] = thread.agentId;
        return map;
    }, [directThreads, extraChatAgents, clientChatAgents]);
    const agentUnread = (thread: DirectThreadSummary) => unread(
        liveUnread && liveUnread.agentId === thread.agentId && selectedAgentId === thread.agentId && !activeSecondaryThread ? liveUnread.count : thread.unreadCount,
    );

    const activeAgent = useMemo(() => {
        return agents.find(a => a.id === selectedAgentId);
    }, [agents, selectedAgentId]);

    const activeGroup = useMemo(() => groups.find((g) => g.id === selectedGroupId) ?? null, [groups, selectedGroupId]);
    const filteredGroups = useMemo(
        () => groups.filter((group) => (showAgentConversations || !group.isAgentPair) && group.title.toLowerCase().includes(searchQuery.toLowerCase())),
        [groups, searchQuery, showAgentConversations],
    );
    const groupAgents = useMemo(() => {
        if (!activeGroup) return [];
        const ids = new Set(activeGroup.members.filter((m) => m.kind === "agent").map((m) => m.id));
        return agents.filter((agent) => ids.has(agent.id));
    }, [activeGroup, agents]);

    // Restore the conversation once per page load. The (app) layout refreshes
    // server props every 15s, which hands this component new `agents`/`groups`
    // arrays; re-running the restore then would yank the user back to the
    // deep-linked conversation after they had moved on.
    const restoredRef = useRef(false);
    useEffect(() => {
        if (restoredRef.current) return;
        restoredRef.current = true;
        // `?agent=<id>` is a deep link (onboarding "Open direct chat", shared
        // links). It wins over the last-remembered conversation for this load.
        const requestedAgent = new URLSearchParams(window.location.search).get("agent");
        // `?group=<id>`: a notification or shared link opens that group.
        const requestedGroup = new URLSearchParams(window.location.search).get("group");
        // `?thread=<id>`: a notification names the exact direct conversation.
        const requestedThread = new URLSearchParams(window.location.search).get("thread");
        // `?team=1`: "Also working on the team channel" opens the team channel.
        const requestedTeam = new URLSearchParams(window.location.search).get("team") === "1";
        const requestedSecondary = requestedThread ? secondaryDirectThreads.find((t) => t.threadId === requestedThread) : undefined;
        // `?thread=` is exact for any of the person's chats (an archived one too, when the link names its agent).
        const requestedDirect = requestedThread && !requestedSecondary ? resolveDirect(requestedThread, requestedAgent) : null;
        const savedSecondary = savedConversationThread(localStorage.getItem(ACTIVE_CONVERSATION_KEY));
        const savedConversation = localStorage.getItem(ACTIVE_CONVERSATION_KEY);
        const savedThreadId = savedConversation?.startsWith(DIRECT_THREAD_PREFIX) && !savedSecondary
            ? savedConversation.slice(DIRECT_THREAD_PREFIX.length)
            : null;
        // A remembered chat that is no longer listed (archived meanwhile, e.g. idle): its agent's main chat.
        const savedDirect = savedThreadId
            ? resolveDirect(savedThreadId, null) ?? agentOfRememberedChat(savedThreadId)
            : null;
        setShowAgentConversations(localStorage.getItem(AGENT_CONVERSATIONS_KEY) === "1");
        const savedFocusMode = localStorage.getItem(FOCUS_MODE_KEY) === "1";

        if (requestedTeam) {
            openTeamChannel();
        } else if (requestedSecondary) {
            openSecondaryState(requestedSecondary);
        } else if (requestedDirect) {
            openDirectSelection(requestedDirect);
        } else if (requestedGroup && groups.some((g) => g.id === requestedGroup)) {
            setSelectedGroupId(requestedGroup);
            if (groups.find((g) => g.id === requestedGroup)?.isAgentPair) setShowAgentConversations(true);
            setSelectedAgentId(null);
            setMobileChatOpen(true);
            localStorage.setItem(ACTIVE_CONVERSATION_KEY, `${GROUP_PREFIX}${requestedGroup}`);
        } else if (requestedAgent && agents.some((agent) => agent.id === requestedAgent)) {
            // `?agent=` alone: the chat last viewed with that agent, else its main chat.
            openDirectThread(requestedAgent);
        } else if (savedConversation?.startsWith(GROUP_PREFIX) && groups.some((g) => `${GROUP_PREFIX}${g.id}` === savedConversation)) {
            setSelectedGroupId(savedConversation.slice(GROUP_PREFIX.length));
            setSelectedAgentId(null);
            setMobileChatOpen(true);
        } else if (savedSecondary) {
            openSecondaryState(savedSecondary);
        } else if (savedDirect) {
            openDirectSelection(savedDirect);
        } else if (savedConversation === TEAM_CONVERSATION) {
            setSelectedAgentId(null);
            setMobileChatOpen(true);
        } else if (savedConversation && agents.some((agent) => agent.id === savedConversation)) {
            openDirectThread(savedConversation);
        } else if (savedConversation) {
            localStorage.setItem(ACTIVE_CONVERSATION_KEY, TEAM_CONVERSATION);
        }

        if (savedFocusMode) setIsFocused(true);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [agents]);

    /** The agent whose last-viewed chat is `threadId` (it is no longer listed): open its main chat. */
    function agentOfRememberedChat(threadId: string): DirectSelection | null {
        const agent = agents.find((a) => readLastChat(a.id) === threadId);
        return agent ? { agentId: agent.id, threadId: null } : null;
    }

    function savedConversationThread(saved: string | null) {
        if (!saved?.startsWith(DIRECT_THREAD_PREFIX)) return undefined;
        return secondaryDirectThreads.find((t) => `${DIRECT_THREAD_PREFIX}${t.threadId}` === saved);
    }

    function resolveDirect(thread: string | null, agent: string | null) {
        return resolveDirectSelection({
            thread,
            agent,
            knownThreads,
            lastChatFor: readLastChat,
            agentKnown: (agentId) => agents.some((a) => a.id === agentId),
            // A draft handed over from another page lands in the agent's main chat.
            preferMain: Boolean(agent) && hasChatDraft(agent!),
        });
    }

    function openSecondaryState(thread: DirectThreadSummary) {
        setSelectedGroupId(null);
        setSelectedAgentId(thread.agentId);
        setSelectedDirectThreadId(thread.threadId);
        setMobileChatOpen(true);
        localStorage.setItem(ACTIVE_CONVERSATION_KEY, `${DIRECT_THREAD_PREFIX}${thread.threadId}`);
        syncUrl({ agent: thread.agentId, thread: thread.threadId });
    }

    /**
     * One of the person's own chats with an agent (an archived one too, by link): the agent's row
     * is the selected conversation and the URL names the exact thread. Only a listed chat is
     * remembered as the one to reopen; an archived one leaves its agent's main chat remembered.
     */
    function openDirectSelection(selection: DirectSelection) {
        setSelectedGroupId(null);
        setSelectedAgentId(selection.agentId);
        setSelectedDirectThreadId(selection.threadId);
        setMobileChatOpen(true);
        rememberDirect(rememberableSelection(selection, knownThreads));
        syncUrl({ agent: selection.agentId, thread: selection.threadId });
    }

    function rememberDirect({ agentId, threadId }: DirectSelection) {
        localStorage.setItem(ACTIVE_CONVERSATION_KEY, threadId ? `${DIRECT_THREAD_PREFIX}${threadId}` : agentId);
        rememberLastChat(agentId, threadId);
        syncUrl({ agent: agentId, thread: threadId });
    }

    const openGroup = (groupId: string) => {
        setSelectedDirectThreadId(null);
        setSelectedAgentId(null);
        setSelectedGroupId(groupId);
        setMobileChatOpen(true);
        localStorage.setItem(ACTIVE_CONVERSATION_KEY, `${GROUP_PREFIX}${groupId}`);
        syncUrl({ group: groupId });
    };

    const openTeamChannel = () => {
        setSelectedDirectThreadId(null);
        setSelectedGroupId(null);
        setSelectedAgentId(null);
        setMobileChatOpen(true);
        localStorage.setItem(ACTIVE_CONVERSATION_KEY, TEAM_CONVERSATION);
        syncUrl({});
    };

    /**
     * Open a `/messages?…` link in place. The deep-link params are read only once
     * per page load, so a same-page <Link> would otherwise just leave the current
     * conversation on screen. Returns false for links this page does not handle.
     */
    const openMessagesHref = (href: string): boolean => {
        let url: URL;
        try {
            url = new URL(href, window.location.origin);
        } catch {
            return false;
        }
        if (url.origin !== window.location.origin || url.pathname !== "/messages") return false;
        const group = url.searchParams.get("group");
        const thread = url.searchParams.get("thread");
        const agent = url.searchParams.get("agent");
        if (group) {
            if (!groups.some((g) => g.id === group)) return false;
            if (groups.find((g) => g.id === group)?.isAgentPair) setShowAgentConversations(true);
            openGroup(group);
            return true;
        }
        if (url.searchParams.get("team") === "1") {
            openTeamChannel();
            return true;
        }
        if (thread || agent) {
            const secondary = thread ? secondaryDirectThreads.find((t) => t.threadId === thread) : undefined;
            if (secondary) {
                openSecondaryState(secondary);
                return true;
            }
            const selection = resolveDirect(thread, agent) ?? (agent ? { agentId: agent, threadId: thread } : null);
            if (!selection) return false;
            openDirectSelection(selection);
            return true;
        }
        return false;
    };

    // The guided tour opens a chat in the page that is already on screen.
    const openMessagesHrefRef = useRef(openMessagesHref);
    useEffect(() => { openMessagesHrefRef.current = openMessagesHref; });
    useEffect(() => {
        const open = (event: Event) => { openMessagesHrefRef.current((event as CustomEvent<{ href: string }>).detail.href); };
        window.addEventListener(OPEN_CHAT_EVENT, open);
        return () => window.removeEventListener(OPEN_CHAT_EVENT, open);
    }, []);

    /** The agent's row: the chat last viewed with it, else its main chat. */
    const openDirectThread = (agentId: string) => {
        openDirectSelection(resolveDirect(null, agentId) ?? { agentId, threadId: null });
    };

    // The open chat switched inside the agent's chat (switcher, New chat, a fallback to main).
    const selectedAgentRef = useRef(selectedAgentId);
    useEffect(() => { selectedAgentRef.current = selectedAgentId; });
    const onDirectThreadChange = useCallback((threadId: string | null, info?: { archived?: boolean }) => {
        const agentId = selectedAgentRef.current;
        if (!agentId) return;
        setSelectedDirectThreadId(threadId);
        if (threadId && info?.archived) {
            // An archived chat stays on screen (and in the URL) but is never reopened later:
            // the agent's row and a bare /messages open its main chat instead.
            setClientChatAgents((current) => {
                if (!(threadId in current)) return current;
                const next = { ...current };
                delete next[threadId];
                return next;
            });
            localStorage.setItem(ACTIVE_CONVERSATION_KEY, agentId);
            rememberLastChat(agentId, null);
            syncUrl({ agent: agentId, thread: threadId });
            return;
        }
        if (threadId) setClientChatAgents((current) => (current[threadId] === agentId ? current : { ...current, [threadId]: agentId }));
        rememberDirect({ agentId, threadId });
    }, []);
    const onAgentUnread = useCallback((count: number) => {
        const agentId = selectedAgentRef.current;
        if (agentId) setLiveUnread((current) => (current?.agentId === agentId && current.count === count ? current : { agentId, count }));
    }, []);

    const toggleFocusMode = () => {
        setIsFocused((value) => {
            const nextValue = !value;
            localStorage.setItem(FOCUS_MODE_KEY, nextValue ? "1" : "0");
            return nextValue;
        });
    };

    const conversationTitle = activeGroup?.isAgentPair
        ? t("agentConversation", { title: activeGroup.title })
        : activeGroup?.title || (activeSecondaryThread ? secondaryThreadLabel(activeSecondaryThread) : activeAgent?.name) || t("teamChannel");
    const conversationDescription = activeGroup?.isAgentPair
        ? activeGroup.description || t("privateAgentConversation")
        : activeGroup
            ? activeGroup.description || t("groupDescription", { count: groupAgents.length })
            : activeSecondaryThread
                ? activeSecondaryThread.kind === "private"
                    ? t("privateEarlier")
                    : t("workLogDescription")
            : activeAgent
                ? shortRole(activeAgent.role) || t("directConversation")
                : t("teamDescription");
    const teamSelected = selectedAgentId === null && selectedGroupId === null;
    const tMenu = useTranslations("contextMenu");
    const copy = useCopyToClipboard();
    // The person's own chats with one agent share a key: switching between them happens inside the chat.
    const directChatKey = activeSecondaryThread ? `${selectedAgentId}:${selectedDirectThreadId ?? ""}` : `${selectedAgentId}`;
    const conversationKey = activeGroup ? `group:${activeGroup.id}` : selectedAgentId === null ? `team:${teamThreadId ?? ""}` : `agent:${directChatKey}`;
    const editingGroup = groupDialog?.mode === "edit" ? groups.find((g) => g.id === groupDialog.groupId) ?? null : null;

    return (
        <div className="relative flex min-w-0 flex-1 overflow-hidden">
            {/* Sidebar */}
            <aside className={cn(
                "min-w-0 flex-1 flex-col border-zinc-800/80 bg-zinc-950/70 sm:flex-none sm:border-r",
                mobileChatOpen ? "hidden sm:flex" : mobilePopping ? "ec-pop-under flex" : "flex",
                isFocused ? "sm:hidden" : "sm:w-64 lg:w-72 xl:w-80"
            )}>
                <div className="flex h-16 items-center gap-3 border-b border-zinc-800/80 px-4 sm:hidden">
                    <div className="grid h-9 w-9 place-items-center rounded-xl border border-cyan-400/25 bg-cyan-400/10 text-cyan-300">
                        <IconMessages className="h-4 w-4" />
                    </div>
                    <div>
                        <h1 className="text-lg font-semibold tracking-tight text-zinc-100">{t("title")}</h1>
                        <p className="text-[11px] text-zinc-500">{t("subtitle")}</p>
                    </div>
                </div>
                <div className="flex items-center gap-2 border-b border-zinc-800/80 p-3 sm:p-4">
                    <div className="relative min-w-0 flex-1">
                        <IconSearch className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
                        <input
                            type="text"
                            placeholder={t("filterPlaceholder")}
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            aria-label={t("filterLabel")}
                            className="h-11 w-full rounded-xl border border-zinc-800 bg-zinc-950/80 py-2 pl-9 pr-4 text-sm text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-cyan-400/70"
                        />
                    </div>
                    <button
                        type="button"
                        onClick={() => void markAllRead()}
                        disabled={!hasListedUnread || markingAllRead}
                        aria-label={t("markAllRead")}
                        title={t("markAllRead")}
                        className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-zinc-800 text-zinc-400 transition-colors hover:border-cyan-400/40 hover:bg-cyan-400/10 hover:text-cyan-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70 disabled:pointer-events-none disabled:opacity-40"
                    >
                        <IconChecks className="h-4 w-4" />
                    </button>
                </div>

                <div className="fade-y flex-1 overflow-y-auto">
                    <div className="p-2 space-y-1">
                        {/* Team Channel */}
                        <button
                            onClick={openTeamChannel}
                            className={cn(
                                "group flex min-h-14 w-full items-center gap-3 rounded-xl p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70",
                                teamSelected
                                    ? "border border-cyan-400/30 bg-cyan-400/10"
                                    : "border border-transparent hover:bg-zinc-900/70"
                            )}
                        >
                            <div className={cn(
                                "w-10 h-10 rounded-xl flex items-center justify-center border transition-colors",
                                teamSelected
                                    ? "bg-cyan-400/15 border-cyan-400/35 text-cyan-300"
                                    : "bg-zinc-800 border-zinc-700 text-zinc-500 group-hover:text-zinc-300"
                            )}>
                                <IconUsers className="w-5 h-5" />
                            </div>
                            <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                                <div className="flex flex-col">
                                    <span className={cn(
                                        "text-sm font-semibold tracking-tight",
                                        teamSelected ? "text-cyan-100" : "text-zinc-300"
                                    )}>
                                        {t("teamChannel")}
                                    </span>
                                    <span className="text-[11px] text-zinc-500">{t("everyone")}</span>
                                </div>
                                {unread(teamUnreadCount) > 0 && (
                                    <span className="min-w-5 shrink-0 rounded-full bg-primary px-1.5 py-0.5 text-center text-[10px] font-bold text-primary-foreground">
                                        {unread(teamUnreadCount)}
                                    </span>
                                )}
                            </div>
                        </button>

                        <div className="mt-6 mb-1 flex items-center justify-between px-3 text-[10px] font-bold uppercase tracking-[0.1em] text-zinc-600">
                            {t("groups")}
                            <button
                                type="button"
                                onClick={() => setGroupDialog({ mode: "create" })}
                                aria-label={t("newGroup")}
                                title={t("newGroup")}
                                className="grid h-6 w-6 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-cyan-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70"
                            >
                                <IconPlus className="h-3.5 w-3.5" />
                            </button>
                        </div>
                        {groups.some((g) => g.isAgentPair) && <label className="mb-2 flex min-h-11 cursor-pointer items-center gap-2 px-2 text-xs text-zinc-400">
                            <input type="checkbox" checked={showAgentConversations} onChange={(e) => { setShowAgentConversations(e.target.checked); localStorage.setItem(AGENT_CONVERSATIONS_KEY, e.target.checked ? "1" : "0"); }} className="h-4 w-4 accent-cyan-400 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-300" />
                            {t("showAgentConversations")}
                        </label>}
                        <MotionList>
                        {filteredGroups.map((group) => {
                            const agentCount = group.members.filter((m) => m.kind === "agent").length;
                            const selected = selectedGroupId === group.id;
                            return (
                                <EntityContextMenu key={group.id} label={group.title} entries={[
                                    { key: "open", label: tMenu("open"), icon: MENU_ICONS.open, onSelect: () => openGroup(group.id) },
                                    ...(!group.isAgentPair ? [{ key: "settings", label: tMenu("settings"), icon: IconSettings, onSelect: () => setGroupDialog({ mode: "edit", groupId: group.id }) }] : []),
                                    { key: "copy-link", label: tMenu("copyLink"), icon: MENU_ICONS.link, onSelect: () => void copy(absoluteUrl(`/messages?group=${encodeURIComponent(group.id)}`), tMenu("linkCopied")), separated: true },
                                ]}>
                                <MotionItem
                                    as="button"
                                    type="button"
                                    onClick={() => openGroup(group.id)}
                                    className={cn(
                                        "group flex min-h-14 w-full items-center gap-3 rounded-xl p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70",
                                        selected ? "border border-cyan-400/30 bg-cyan-400/10" : "border border-transparent hover:bg-zinc-900/70"
                                    )}
                                >
                                    <div className={cn(
                                        "grid h-10 w-10 shrink-0 place-items-center rounded-xl border transition-colors",
                                        selected ? "border-cyan-400/35 bg-cyan-400/15 text-cyan-300" : "border-zinc-700 bg-zinc-800 text-zinc-500 group-hover:text-zinc-300"
                                    )}>
                                        <GroupIcon icon={group.icon} className="h-5 w-5 text-lg" />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                        <div className="flex items-center justify-between gap-2">
                                            <span className={cn("truncate text-sm font-semibold tracking-tight", selected ? "text-cyan-100" : "text-zinc-300")}>{group.title}</span>
                                            <span className="flex shrink-0 items-center gap-1.5">
                                                <PopPresence show={unread(group.unreadCount) > 0} className="min-w-5 rounded-full bg-primary px-1.5 py-0.5 text-center text-[10px] font-bold text-primary-foreground">{unread(group.unreadCount)}</PopPresence>
                                                {group.lastMessageAt && <span className="text-[10px] tabular-nums text-zinc-600">{formatRelativeMessageTime(group.lastMessageAt)}</span>}
                                            </span>
                                        </div>
                                        <span className="block truncate text-[11px] text-zinc-500">
                                            {(group.lastMessageText && plainText(group.lastMessageText).trim()) || t("groupRow", { count: agentCount, time: formatRelativeMessageTime(group.lastMessageAt) })}
                                        </span>
                                    </div>
                                </MotionItem>
                                </EntityContextMenu>
                            );
                        })}
                        </MotionList>
                        {groups.length === 0 && (
                            <button
                                type="button"
                                onClick={() => setGroupDialog({ mode: "create" })}
                                className="flex w-full items-center gap-2 rounded-xl border border-dashed border-zinc-800 px-3 py-2.5 text-left text-xs text-zinc-500 transition-colors hover:border-cyan-400/40 hover:text-cyan-200"
                            >
                                <IconPlus className="h-3.5 w-3.5" />
                                {t("createGroupHint")}
                            </button>
                        )}

                        <div className="mt-6 px-3 mb-2 flex items-center text-[10px] font-bold uppercase tracking-[0.1em] text-zinc-600">
                            {t("directMessages")}
                        </div>

                        <MotionList>
                        {filteredThreads.map((thread) => (
                            <AgentContextMenu key={thread.agentId} agent={{ id: thread.agentId, name: thread.agentName }} onMessage={() => openDirectThread(thread.agentId)}>
                            <MotionItem
                                as="button"
                                type="button"
                                onClick={() => openDirectThread(thread.agentId)}
                                className={cn(
                                    "group flex min-h-16 w-full items-start gap-3 rounded-xl p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70",
                                    selectedAgentId === thread.agentId && !activeSecondaryThread
                                        ? "border border-cyan-400/30 bg-cyan-400/10"
                                        : "border border-transparent hover:bg-zinc-900/70"
                                )}
                            >
                                <div className="w-10 h-10 rounded-xl overflow-hidden border border-zinc-800 relative shadow-inner shrink-0">
                                    <img
                                        src={agentAvatarSrc({ id: thread.agentId, avatarUrl: thread.avatarUrl })}
                                        className="w-full h-full object-cover"
                                        alt=""
                                    />
                                    <div className={cn(
                                        "absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full border-2 border-zinc-950 shadow-sm",
                                        thread.status === "online" ? "bg-emerald-500" : "bg-zinc-700"
                                    )} />
                                </div>
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-start justify-between gap-2">
                                        <div className="min-w-0">
                                            <span className={cn(
                                                "block text-sm font-semibold tracking-tight truncate",
                                                selectedAgentId === thread.agentId && !activeSecondaryThread ? "text-cyan-100" : "text-zinc-300"
                                            )}>
                                                {thread.agentName}
                                            </span>
                                            <span className="block text-[10px] font-medium text-zinc-500 truncate">
                                                {shortRole(thread.agentRole) || t("operator")}
                                            </span>
                                        </div>
                                        <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                                            <PopPresence show={agentUnread(thread) > 0} className="min-w-5 rounded-full bg-primary px-1.5 py-0.5 text-center text-[10px] font-bold text-primary-foreground">
                                                {agentUnread(thread)}
                                            </PopPresence>
                                            {thread.lastMessageAt && (
                                                <span className="text-[10px] text-zinc-600">
                                                    {formatRelativeMessageTime(thread.lastMessageAt)}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                    <div className="mt-2 text-xs leading-relaxed text-zinc-500 truncate">
                                        {(thread.lastMessageText && plainText(thread.lastMessageText).trim()) || t("noDirectYet")}
                                    </div>
                                </div>
                            </MotionItem>
                            </AgentContextMenu>
                        ))}
                        </MotionList>

                        {visibleSecondaryThreads.length > 0 && (
                            <div className="mt-6 px-3 mb-2 flex items-center text-[10px] font-bold uppercase tracking-[0.1em] text-zinc-600">
                                {t("sharedThreads")}
                            </div>
                        )}
                        <MotionList>
                        {visibleSecondaryThreads.map((thread) => {
                            const selected = selectedDirectThreadId === thread.threadId;
                            return (
                                <MotionItem
                                    as="button"
                                    type="button"
                                    key={thread.threadId}
                                    onClick={() => openSecondaryState(thread)}
                                    className={cn(
                                        "group flex min-h-14 w-full items-center gap-3 rounded-xl p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70",
                                        selected ? "border border-cyan-400/30 bg-cyan-400/10" : "border border-transparent hover:bg-zinc-900/70"
                                    )}
                                >
                                    <div className="h-10 w-10 shrink-0 overflow-hidden rounded-xl border border-zinc-800">
                                        <img
                                            src={agentAvatarSrc({ id: thread.agentId, avatarUrl: thread.avatarUrl })}
                                            className="h-full w-full object-cover"
                                            alt=""
                                        />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                        <div className="flex items-center justify-between gap-2">
                                            <span className={cn("truncate text-sm font-semibold tracking-tight", selected ? "text-cyan-100" : "text-zinc-300")}>{secondaryThreadLabel(thread)}</span>
                                            <PopPresence show={unread(thread.unreadCount) > 0} className="min-w-5 shrink-0 rounded-full bg-primary px-1.5 py-0.5 text-center text-[10px] font-bold text-primary-foreground">{unread(thread.unreadCount)}</PopPresence>
                                        </div>
                                        <span className="block truncate text-[11px] text-zinc-500">
                                            {(thread.lastMessageText && plainText(thread.lastMessageText).trim()) || formatRelativeMessageTime(thread.lastMessageAt)}
                                        </span>
                                    </div>
                                </MotionItem>
                            );
                        })}
                        </MotionList>

                        <Presence show={filteredThreads.length === 0}>{filteredThreads.length === 0 && (
                            searchQuery.trim() ? (
                                <EmptyState
                                    compact
                                    className="mt-4"
                                    icon={IconSearch}
                                    title={t("noMatches")}
                                    description={<button type="button" onClick={() => setSearchQuery("")} className="text-primary hover:underline">{t("clearSearch")}</button>}
                                />
                            ) : (
                                <EmptyState
                                    compact
                                    className="mt-4"
                                    icon={IconMessages}
                                    title={t("emptyTitle")}
                                    description={t("emptyDescription")}
                                />
                            )
                        )}</Presence>
                    </div>
                </div>
            </aside>

            {/* Chat Content */}
            <section className={cn(
                "relative min-w-0 flex-1 flex-col overflow-hidden bg-zinc-950/60",
                mobileChatOpen ? "ec-push-in flex" : mobilePopping ? "ec-push-out flex max-sm:absolute max-sm:inset-0 max-sm:z-10" : "hidden sm:flex"
            )}>
                <header className="flex h-16 shrink-0 items-center justify-between gap-3 border-b border-zinc-800/80 bg-zinc-950/70 px-3 sm:px-4">
                    <div className="flex min-w-0 items-center gap-1.5">
                        <button
                            type="button"
                            onClick={closeMobileChat}
                            aria-label={t("backToConversations")}
                            className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70 sm:hidden"
                        >
                            <IconArrowLeft className="h-5 w-5" />
                        </button>
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <button
                                    type="button"
                                    aria-label={t("switchCurrent", { title: conversationTitle })}
                                    title={t("switchConversation")}
                                    className="group flex min-w-0 items-center gap-2.5 rounded-xl px-1.5 py-1 transition-colors hover:bg-zinc-800/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70 sm:pr-2"
                                >
                                    {activeGroup ? (
                                        <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-cyan-400/25 bg-cyan-400/10 text-cyan-300">
                                            <GroupIcon icon={activeGroup.icon} className="h-4 w-4 text-base" />
                                        </div>
                                    ) : activeAgent ? (
                                        <div className="relative h-9 w-9 shrink-0 overflow-hidden rounded-xl border border-zinc-800">
                                            <img
                                                src={agentAvatarSrc(activeAgent)}
                                                className="h-full w-full object-cover"
                                                alt=""
                                            />
                                        </div>
                                    ) : (
                                        <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-cyan-400/25 bg-cyan-400/10 text-cyan-300">
                                            <IconUsers className="h-4 w-4" />
                                        </div>
                                    )}
                                    <div className="min-w-0 text-left">
                                        <h2 className="truncate text-sm font-semibold text-zinc-100 sm:text-base">{conversationTitle}</h2>
                                        <p className="text-[11px] text-zinc-500 line-clamp-1">{conversationDescription}</p>
                                    </div>
                                    <IconChevronDown className="h-4 w-4 shrink-0 text-zinc-600 transition-colors group-hover:text-zinc-400" />
                                </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent
                                align="start"
                                className="w-72 rounded-xl border-zinc-800 bg-zinc-950 p-1.5 text-zinc-200 shadow-2xl shadow-black/50"
                            >
                                <DropdownMenuLabel className="px-2.5 py-2 text-[10px] font-bold uppercase tracking-[0.16em] text-zinc-600">
                                    {t("switchConversation")}
                                </DropdownMenuLabel>
                                <DropdownMenuItem
                                    onSelect={openTeamChannel}
                                    className="min-h-12 cursor-pointer rounded-lg px-2.5 py-2 focus:bg-cyan-400/10 focus:text-zinc-100"
                                >
                                    <div className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-cyan-400/20 bg-cyan-400/10 text-cyan-300">
                                        <IconUsers className="h-4 w-4" />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                        <div className="truncate text-sm font-medium">{t("teamChannel")}</div>
                                        <div className="text-[10px] text-zinc-500">{t("everyone")}</div>
                                    </div>
                                    {unread(teamUnreadCount) > 0 && (
                                        <span className="min-w-5 shrink-0 rounded-full bg-primary px-1.5 py-0.5 text-center text-[10px] font-bold text-primary-foreground">
                                            {unread(teamUnreadCount)}
                                        </span>
                                    )}
                                    {teamSelected && <IconCheck className="h-4 w-4 text-cyan-400" />}
                                </DropdownMenuItem>
                                {groups.length > 0 && (
                                    <>
                                        <DropdownMenuSeparator className="my-1.5 bg-zinc-800" />
                                        <DropdownMenuLabel className="px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-[0.16em] text-zinc-600">
                                            {t("groups")}
                                        </DropdownMenuLabel>
                                        {groups.filter((group) => showAgentConversations || !group.isAgentPair).map((group) => (
                                            <DropdownMenuItem
                                                key={group.id}
                                                onSelect={() => openGroup(group.id)}
                                                className="min-h-12 cursor-pointer rounded-lg px-2.5 py-2 focus:bg-cyan-400/10 focus:text-zinc-100"
                                            >
                                                <div className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-zinc-700 bg-zinc-800 text-zinc-400">
                                                    <GroupIcon icon={group.icon} className="h-4 w-4 text-base" />
                                                </div>
                                                <div className="min-w-0 flex-1">
                                                    <div className="truncate text-sm font-medium">{group.title}</div>
                                                    <div className="text-[10px] text-zinc-500">{t("agentCount", { count: group.members.filter((m) => m.kind === "agent").length })}</div>
                                                </div>
                                                {unread(group.unreadCount) > 0 && (
                                                    <span className="min-w-5 rounded-full bg-primary px-1.5 py-0.5 text-center text-[10px] font-bold text-primary-foreground">{unread(group.unreadCount)}</span>
                                                )}
                                                {selectedGroupId === group.id && <IconCheck className="h-4 w-4 text-cyan-400" />}
                                            </DropdownMenuItem>
                                        ))}
                                    </>
                                )}
                                <DropdownMenuSeparator className="my-1.5 bg-zinc-800" />
                                <DropdownMenuLabel className="px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-[0.16em] text-zinc-600">
                                    {t("directMessagesMenu")}
                                </DropdownMenuLabel>
                                {directThreads.map((thread) => (
                                    <DropdownMenuItem
                                        key={thread.agentId}
                                        onSelect={() => openDirectThread(thread.agentId)}
                                        className="min-h-12 cursor-pointer rounded-lg px-2.5 py-2 focus:bg-cyan-400/10 focus:text-zinc-100"
                                    >
                                        <div className="relative h-8 w-8 shrink-0 overflow-hidden rounded-lg border border-zinc-800">
                                            <img
                                                src={agentAvatarSrc({ id: thread.agentId, avatarUrl: thread.avatarUrl })}
                                                className="h-full w-full object-cover"
                                                alt=""
                                            />
                                        </div>
                                        <div className="min-w-0 flex-1">
                                            <div className="truncate text-sm font-medium">{thread.agentName}</div>
                                            <div className="truncate text-[10px] text-zinc-500">{shortRole(thread.agentRole) || t("operator")}</div>
                                        </div>
                                        {unread(thread.unreadCount) > 0 && (
                                            <span className="min-w-5 rounded-full bg-primary px-1.5 py-0.5 text-center text-[10px] font-bold text-primary-foreground">
                                                {unread(thread.unreadCount)}
                                            </span>
                                        )}
                                        {selectedAgentId === thread.agentId && <IconCheck className="h-4 w-4 text-cyan-400" />}
                                    </DropdownMenuItem>
                                ))}
                            </DropdownMenuContent>
                        </DropdownMenu>
                    </div>
                    {activeGroup && !activeGroup.isAgentPair && (
                        <button
                            type="button"
                            onClick={() => setGroupDialog({ mode: "edit", groupId: activeGroup.id })}
                            aria-label={t("manageMembers")}
                            title={t("membersSettings")}
                            className="ml-auto flex h-10 shrink-0 items-center gap-2 rounded-xl border border-zinc-800 px-2 text-zinc-400 transition-colors hover:border-cyan-400/40 hover:bg-cyan-400/10 hover:text-cyan-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70"
                        >
                            <span className="hidden -space-x-2 sm:flex">
                                {groupAgents.slice(0, 4).map((agent) => (
                                    // eslint-disable-next-line @next/next/no-img-element
                                    <img
                                        key={agent.id}
                                        src={agentAvatarSrc(agent)}
                                        alt=""
                                        title={agent.name}
                                        className="h-6 w-6 rounded-full border-2 border-zinc-950 bg-zinc-800 object-cover"
                                    />
                                ))}
                            </span>
                            <span className="text-xs tabular-nums">{activeGroup.members.length}</span>
                            <IconSettings className="h-4 w-4" />
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={toggleFocusMode}
                        aria-label={isFocused ? t("showConversations") : t("focusConversation")}
                        title={isFocused ? t("showConversations") : t("focusMode")}
                        className="hidden h-10 w-10 shrink-0 place-items-center rounded-xl border border-zinc-800 text-zinc-500 transition-colors hover:border-cyan-400/40 hover:bg-cyan-400/10 hover:text-cyan-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70 sm:grid"
                    >
                        {isFocused ? <IconLayoutSidebarLeftExpand className="h-4 w-4" /> : <IconLayoutSidebarLeftCollapse className="h-4 w-4" />}
                    </button>
                </header>
                {/* Switching conversations crossfades the thread instead of swapping it hard. */}
                <Swap id={conversationKey} className="flex min-h-0 flex-1 flex-col" panelClassName="flex min-h-0 flex-1 flex-col">
                {activeGroup ? (
                    <div className="flex min-h-0 flex-1 flex-col">
                        <div className="relative min-h-0 flex-1 overflow-hidden">
                            <div className="h-full">
                                <AgentTeamChat
                                    key={activeGroup.id}
                                    initialMessages={[]}
                                    agents={agents}
                                    mentionAgents={groupAgents.length > 1 ? [EVERYONE_MENTION, ...groupAgents] : groupAgents}
                                    sendable={!activeGroup.isAgentPair}
                                    groupId={activeGroup.id}
                                    placeholder={activeGroup.isAgentPair
                                        ? t("readOnlyPlaceholder")
                                        : t("groupPlaceholder", { title: activeGroup.title })}
                                />
                            </div>
                        </div>
                    </div>
                ) : selectedAgentId === null ? (
                    <div className="flex min-h-0 flex-1 flex-col">
                        <div className="relative min-h-0 flex-1 overflow-hidden">
                            <div className="h-full">
                                <AgentTeamChat
                                    key={teamThreadId ?? "team"}
                                    initialMessages={initialTeamMessages}
                                    initialHasMore={initialTeamHasMore}
                                    agents={agents}
                                    sendable={true}
                                    teamThreadId={teamThreadId}
                                />
                            </div>
                        </div>
                    </div>
                ) : (
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                        <AgentDirectChat
                            key={directChatKey}
                            agentId={selectedAgentId}
                            agentName={activeAgent?.name || t("agent")}
                            hideHeader={true}
                            directThreadId={selectedDirectThreadId}
                            onThreadChange={activeSecondaryThread ? undefined : onDirectThreadChange}
                            onUnreadTotal={activeSecondaryThread ? undefined : onAgentUnread}
                            onOpenMessagesLink={openMessagesHref}
                            agentDeactivated={activeAgent?.operatingState === "deactivated"}
                        />
                    </div>
                )}
                </Swap>
            </section>
            {groupDialog && (
                <GroupDialog
                    key={groupDialog.mode === "edit" ? groupDialog.groupId : "create"}
                    open
                    onOpenChange={(open) => { if (!open) setGroupDialog(null); }}
                    agents={agents}
                    humans={humans}
                    currentUserId={currentUserId}
                    group={editingGroup}
                    onSaved={(groupId) => {
                        router.refresh();
                        openGroup(groupId);
                    }}
                    onArchived={() => {
                        router.refresh();
                        openTeamChannel();
                    }}
                />
            )}
        </div>
    );
}
