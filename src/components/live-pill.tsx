"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/utils";
import { livePillCopy } from "@/lib/agent-visibility";
import { useRealtimeStatus } from "@/lib/use-realtime";

/**
 * A small "● Live" pill that replaces the polling countdown now that the UI is
 * live over WebSockets. While the socket is open it shows a steady "Live"; once
 * it is connecting or closed it shows the reconnecting fallback ("refreshing
 * every N s", the real fallback interval of the surface).
 */
const CONNECT_GRACE_MS = 4000;

export function LivePill({ fallbackSeconds = 15, className }: { fallbackSeconds?: number; className?: string }) {
    const t = useTranslations("shell.livePill");
    const { status } = useRealtimeStatus();
    // livePillCopy decides the state; the words come from the messages.
    const copy = livePillCopy(status, fallbackSeconds);
    // The first seconds after the page opens are the normal connect, not an outage:
    // show a quiet "Connecting…" then, and the amber fallback only if it lasts.
    const [justOpened, setJustOpened] = useState(true);
    useEffect(() => {
        const timer = window.setTimeout(() => setJustOpened(false), CONNECT_GRACE_MS);
        return () => window.clearTimeout(timer);
    }, []);
    const pending = !copy.live && justOpened;
    const label = copy.live ? t("live") : pending ? t("connecting") : t("reconnecting", { seconds: fallbackSeconds });
    return (
        <span className={cn(
            "inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium tabular-nums ring-1 ring-inset",
            copy.live ? "bg-emerald-500/10 text-emerald-700 ring-emerald-500/25 dark:text-emerald-300" : pending ? "bg-muted text-muted-foreground ring-border" : "bg-amber-500/10 text-amber-700 ring-amber-500/25 dark:text-amber-300",
            className,
        )}>
            <span className={cn("h-1.5 w-1.5 rounded-full", copy.live ? "bg-emerald-500" : pending ? "bg-muted-foreground/60" : "bg-amber-500")} aria-hidden="true" />
            <span aria-hidden="true">{label}</span>
            <span role="status" className="sr-only">{copy.live ? t("live") : pending ? t("connecting") : t("reconnectingStatus")}</span>
        </span>
    );
}
