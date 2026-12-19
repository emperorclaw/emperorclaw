"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { IconCheck, IconCopy } from "@tabler/icons-react";

/** Example requests for an agent, each copyable, so people see what the pack is for. */
export function TryAsking({ prompts, compact }: { prompts: string[]; compact?: boolean }) {
    const t = useTranslations("collections.packs");
    const [copied, setCopied] = useState<number | null>(null);
    return (
        <div className={compact ? "space-y-1" : "space-y-2"}>
            <span className="text-xs font-medium text-muted-foreground">{t("tryAsking")}</span>
            <ul className="space-y-1">
                {prompts.map((prompt, i) => (
                    <li key={i}>
                        <button type="button" title={t("copy")}
                            onClick={() => { void navigator.clipboard?.writeText(prompt); setCopied(i); window.setTimeout(() => setCopied((c) => (c === i ? null : c)), 1500); }}
                            className="group flex w-full items-start gap-2 rounded-lg border border-border px-2.5 py-1.5 text-left text-xs text-foreground/90 hover:bg-muted">
                            <span className="flex-1">“{prompt}”</span>
                            {copied === i ? <IconCheck className="size-3.5 shrink-0 text-emerald-400" aria-hidden /> : <IconCopy className="size-3.5 shrink-0 text-muted-foreground opacity-60 group-hover:opacity-100" aria-hidden />}
                        </button>
                    </li>
                ))}
            </ul>
        </div>
    );
}
