"use client";

import { type CSSProperties, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { CharacterAvatar } from "@/components/character/character-avatar";
import { shortRole } from "@/lib/short-role";
import { cn } from "@/lib/utils";

const OPENERS = ["meet", "plan", "week"] as const;

/** Ways to start a conversation: each lands in the box, for the person to change and send. */
export function ChatOpeners({ onSuggest, className }: { onSuggest: (text: string) => void; className?: string }) {
    const t = useTranslations("directChat.hello.openers");
    return (
        <div className={cn("flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none] sm:flex-wrap sm:overflow-visible", className)}>
            {OPENERS.map((id, i) => (
                <button key={id} type="button" onClick={() => onSuggest(t(`${id}.text`))} style={{ "--ec-crew": i } as CSSProperties}
                    className="ec-crew min-h-11 shrink-0 rounded-full border border-border bg-muted/40 px-4 text-sm text-foreground transition-[background-color,border-color,scale] duration-100 hover:border-cyan-400/50 hover:bg-cyan-400/[0.08] active:scale-[0.97]">{t(`${id}.label`)}</button>
            ))}
        </div>
    );
}

/** An empty chat: the agent itself greets you, says what it is here for, and offers a first line. */
export function ChatHello({ agentId, agentName, newChat, deactivated = false, onSuggest }: { agentId: string; agentName: string; newChat: boolean; /** Read-only chat: the bar below says so, so no invitation to write. */ deactivated?: boolean; /** Null when the person cannot write here. */ onSuggest: ((text: string) => void) | null }) {
    const t = useTranslations("directChat.hello");
    const tChats = useTranslations("directChat.chats");
    const [face, setFace] = useState<{ avatarUrl: string | null; avatarAppearance: unknown; role: string | null; online: boolean } | null>(null);
    useEffect(() => {
        let cancelled = false;
        void fetch(`/api/agents/${encodeURIComponent(agentId)}`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((data: { agent?: { avatarUrl?: string | null; avatarAppearance?: unknown; role?: string | null; status?: string } } | null) => {
            if (!cancelled && data?.agent) setFace({ avatarUrl: data.agent.avatarUrl ?? null, avatarAppearance: data.agent.avatarAppearance, role: data.agent.role ?? null, online: data.agent.status !== "offline" });
        }).catch(() => undefined);
        return () => { cancelled = true; };
    }, [agentId]);
    return (
        <div className="flex min-h-full flex-col items-center justify-center px-2 py-6 text-center">
            <span className="ec-wake"><CharacterAvatar agentId={agentId} avatarUrl={face?.avatarUrl} avatarAppearance={face?.avatarAppearance} name="" decorative status={face && !face.online ? "offline" : "idle"} size={96} /></span>
            <h2 className="mt-5 text-balance text-xl font-semibold tracking-tight text-foreground">{newChat ? tChats("newChatEmptyTitle", { name: agentName }) : t("title", { name: agentName })}</h2>
            {face?.role && <p className="mt-0.5 text-sm text-muted-foreground">{shortRole(face.role)}</p>}
            {!deactivated && <p className="mt-3 max-w-sm text-pretty text-sm leading-6 text-muted-foreground">{newChat ? tChats("newChatEmptyBody", { name: agentName }) : face && !face.online ? t("offline", { name: agentName }) : t("body")}</p>}
            {onSuggest && <ChatOpeners className="mt-5 max-w-full justify-start sm:justify-center" onSuggest={onSuggest} />}
        </div>
    );
}
