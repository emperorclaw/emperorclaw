"use client";

import { useTranslations } from "next-intl";
import { IconMessageCircle } from "@tabler/icons-react";
import { AskAgentButton } from "@/components/ask-agent-button";

/** Example requests for an agent. Pick one and who to ask: their chat opens with it written, ready to send. */
export function TryAsking({ prompts, compact }: { prompts: string[]; compact?: boolean }) {
    const t = useTranslations("collections.packs");
    return (
        <div className={compact ? "space-y-1" : "space-y-2"}>
            <span className="text-xs font-medium text-muted-foreground">{t("tryAsking")}</span>
            <ul className="space-y-1.5">
                {prompts.map((prompt) => (
                    <li key={prompt}>
                        <AskAgentButton prompt={prompt} className="group flex min-h-11 w-full items-center gap-2.5 rounded-lg border border-border px-3 py-2 text-left text-sm text-foreground/90 transition-colors hover:bg-muted">
                            <span className="flex-1">“{prompt}”</span>
                            <IconMessageCircle className="size-4 shrink-0 text-muted-foreground group-hover:text-primary" aria-hidden />
                        </AskAgentButton>
                    </li>
                ))}
            </ul>
        </div>
    );
}
