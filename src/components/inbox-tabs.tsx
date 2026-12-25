"use client";

import { useViewerPermissions } from "@/lib/use-viewer-permissions";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useModuleEnabled } from "@/components/modules-provider";
import { cn } from "@/lib/utils";

/** Inbox and its decided-approvals history: one page, two tabs. */
export function InboxTabs({ active }: { active: "inbox" | "history" }) {
    const t = useTranslations("inbox.tabs");
    const history = useModuleEnabled("approvals");
    const { canAdmin } = useViewerPermissions();
    if (!history) return null;
    const tab = (id: "inbox" | "history", href: string) => (
        <Link
            href={href}
            aria-current={active === id ? "page" : undefined}
            className={cn(
                "-mb-px border-b-2 px-1 pb-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400",
                active === id ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
        >
            {t(id)}
        </Link>
    );
    return (
        <nav aria-label={t("label")} className="flex gap-5 border-b border-border">
            {tab("inbox", "/inbox")}
            {tab("history", "/approvals")}
            {canAdmin && <Link href="/settings?tab=approvals" className="-mb-px ml-auto pb-2 text-sm text-muted-foreground hover:text-foreground hover:underline">{t("rules")}</Link>}
        </nav>
    );
}
