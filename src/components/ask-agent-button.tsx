"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { IconMessageCircle } from "@tabler/icons-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { CharacterAvatar } from "@/components/character/character-avatar";
import { chatDraftKey } from "@/lib/chat-draft";
import { shortRole } from "@/lib/short-role";
import { cn } from "@/lib/utils";

type Agent = { id: string; name: string; role?: string | null; avatarUrl?: string | null; use?: string };

/**
 * "Ask an agent": pick who, and their chat opens with the request already
 * written. Nothing is sent until the person sends it.
 */
export function AskAgentButton({ prompt, className, children, label }: { prompt: string; className?: string; children?: React.ReactNode; label?: string }) {
    const t = useTranslations("askAgent");
    const router = useRouter();
    const [agents, setAgents] = useState<Agent[] | null>(null);
    const [failed, setFailed] = useState(false);

    const load = async () => {
        setFailed(false);
        try {
            const res = await fetch("/api/agents", { cache: "no-store" });
            if (!res.ok) throw new Error();
            const data = await res.json() as { agents?: Agent[] };
            setAgents((data.agents ?? []).filter((agent) => agent.use !== "metadata"));
        } catch { setFailed(true); }
    };
    const ask = (agent: Agent) => {
        try { window.sessionStorage.setItem(chatDraftKey(agent.id), prompt); } catch { /* storage blocked: the chat opens empty */ }
        router.push(`/messages?agent=${encodeURIComponent(agent.id)}`);
    };

    return (
        <DropdownMenu onOpenChange={(open) => { if (open) void load(); }}>
            <DropdownMenuTrigger asChild>
                <button type="button" aria-label={label} className={cn(!children && "inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-border px-3.5 text-sm font-medium text-foreground transition-colors hover:bg-accent md:min-h-9", className)}>
                    {children ?? <><IconMessageCircle className="h-4 w-4" aria-hidden />{t("button")}</>}
                </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-80 w-64 overflow-y-auto">
                <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">{t("who")}</DropdownMenuLabel>
                {agents?.map((agent) => (
                    <DropdownMenuItem key={agent.id} onSelect={() => ask(agent)} className="min-h-11 gap-2.5">
                        <CharacterAvatar agentId={agent.id} name={agent.name} avatarUrl={agent.avatarUrl} size={28} decorative />
                        <span className="min-w-0"><span className="block truncate text-sm font-medium">{agent.name}</span>{agent.role && <span className="block truncate text-xs text-muted-foreground">{shortRole(agent.role)}</span>}</span>
                    </DropdownMenuItem>
                ))}
                {!agents && !failed && <p className="px-2 py-3 text-sm text-muted-foreground">{t("loading")}</p>}
                {failed && <p role="alert" className="px-2 py-3 text-sm text-destructive">{t("failed")}</p>}
                {agents?.length === 0 && <DropdownMenuItem onSelect={() => router.push("/agents?hire=1")} className="min-h-11">{t("none")}</DropdownMenuItem>}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
