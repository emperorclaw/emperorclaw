"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { IconArchive, IconCheck, IconRosetteDiscountCheck, IconSearch, IconX } from "@tabler/icons-react";
import { useTranslations } from "next-intl";
import { PageHeader } from "@/components/page-header";
import { InboxTabs } from "@/components/inbox-tabs";
import { EmptyState } from "@/components/ui/empty-state";
import { ACTION_CATALOG } from "@/lib/action-policy";
import { MotionItem, MotionList } from "@/components/ui/motion";
import { cn } from "@/lib/utils";
import type { WaitingOn } from "@/lib/approval-routing";

export type ApprovalItem = {
    key: string;
    approvalId: string | null;
    status: "pending" | "approved" | "rejected" | "dismissed" | "expired";
    actionType: string;
    rationale: string | null;
    resolutionNote: string | null;
    requestedAt: string;
    resolvedAt: string | null;
    resolverName: string | null;
    /** Decided by a boss agent (decide_approval). */
    resolverIsAgent?: boolean;
    /** A pending routed ask: who it waits on (lib/approval-routing.ts). */
    waitingOn?: WaitingOn | null;
    requester: { id: string; name: string; avatarUrl: string | null } | null;
    /** Null for an agent asking to run one action (an "ask first" permission), which has `action` instead. */
    task: { id: string; projectId: string; title: string; description: string | null; state: string; assignee: string | null } | null;
    /** The action and its key arguments (already redacted) for an "ask first" permission. */
    action: { key: string; label: string; args: { field: string; value: string }[] } | null;
    /** Every live task this approval covers (deciding it resolves them all); the card's task is the first. */
    linkedTasks: { id: string; projectId: string; title: string }[];
    projectName: string | null;
    customerName: string | null;
    /** False: a pending ask this person sees but may not decide (read-only; the API answers 403). */
    canDecide?: boolean;
    /** Why it is read-only (lib/approval-access.ts ApprovalBlockReason). */
    blockedReason?: "viewer" | "view_only" | "waiting_on_other" | "not_permitted" | null;
    /** Label only: this person may not read its details (lib/approval-routing.ts approvalView). */
    redacted?: boolean;
};

const ACTION_TYPES = new Set(["task_done", "send_email", "spend", "publish", "delete"]);
const CATALOG_KEYS = new Set(ACTION_CATALOG.map((entry) => entry.key));

function useAgo() {
    const t = useTranslations("time");
    return (iso: string): string => {
        const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
        if (minutes < 1) return t("justNow");
        if (minutes < 60) return t("minutesAgo", { count: minutes });
        if (minutes < 60 * 24) return t("hoursAgo", { count: Math.round(minutes / 60) });
        return t("daysAgo", { count: Math.round(minutes / 1440) });
    };
}

/** The action an approval is for: the catalog's label for an "ask first" action, else the approval type. */
function useActionLabel() {
    const t = useTranslations("approvals.actions");
    const tCatalog = useTranslations("agents.actions.catalog");
    return (item: ApprovalItem): string => {
        if (item.action) return CATALOG_KEYS.has(item.action.key) ? tCatalog(item.action.key as "send_email") : item.action.label;
        return ACTION_TYPES.has(item.actionType) ? t(item.actionType as "spend") : item.actionType.replace(/_/g, " ");
    };
}

function taskHref(task: NonNullable<ApprovalItem["task"]>) {
    return `/projects?project=${task.projectId}&task=${task.id}`;
}

function ResolvedRow({ ref, item }: { ref?: React.Ref<HTMLElement>; item: ApprovalItem }) {
    const t = useTranslations("approvals");
    const ago = useAgo();
    const actionLabel = useActionLabel();
    const approved = item.status === "approved";
    const dismissed = item.status === "dismissed";
    const label = approved ? t("status.approved") : dismissed ? t("status.dismissed") : item.status === "expired" ? t("status.expired") : t("status.rejected");
    const title = item.redacted ? t("redactedTitle", { action: actionLabel(item) }) : item.task?.title ?? t("resolvedTitle", { name: item.requester?.name ?? t("anAgent"), action: actionLabel(item) });
    const href = item.task ? taskHref(item.task) : item.requester ? `/agents?agent=${item.requester.id}` : "/approvals";
    return (
        <MotionItem ref={ref} as="li">
            <Link href={href} className="flex items-center gap-3 rounded-lg px-2 py-2.5 transition-colors hover:bg-zinc-900">
                <span className={cn("grid h-6 w-6 shrink-0 place-items-center rounded-full",
                    approved ? "bg-emerald-500/15 text-emerald-300" : dismissed || item.status === "expired" ? "bg-zinc-500/15 text-zinc-300" : "bg-rose-500/15 text-rose-300")}>
                    {approved ? <IconCheck className="h-3.5 w-3.5" /> : dismissed || item.status === "expired" ? <IconArchive className="h-3.5 w-3.5" /> : <IconX className="h-3.5 w-3.5" />}
                </span>
                <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-zinc-200">{title}</span>
                    <span className="block truncate text-xs text-zinc-500">
                        {item.resolverName ? t(item.resolverIsAgent ? "resolvedByAgent" : "resolvedBy", { label, name: item.resolverName }) : label}{item.resolutionNote ? ` — "${item.resolutionNote}"` : ""}
                    </span>
                </span>
                <span className="shrink-0 text-[11px] text-zinc-600">{item.resolvedAt ? ago(item.resolvedAt) : ""}</span>
            </Link>
        </MotionItem>
    );
}

/** Decided approvals: who approved, sent back or dismissed what, newest first. Pending ones live in the Inbox. */
export default function ApprovalsClient({ items }: { items: ApprovalItem[] }) {
    const t = useTranslations("approvals");
    const [query, setQuery] = useState("");

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return items;
        return items.filter((i) => [i.task?.title, ...i.linkedTasks.map((t) => t.title), i.task?.description, i.rationale, i.projectName, i.customerName, i.requester?.name, i.task?.assignee,
            i.action?.label, ...(i.action?.args.map((a) => `${a.field} ${a.value}`) ?? [])]
            .filter(Boolean).join(" ").toLowerCase().includes(q));
    }, [items, query]);
    const resolved = filtered.filter((i) => i.status !== "pending").sort((a, b) => (b.resolvedAt ?? "").localeCompare(a.resolvedAt ?? ""));
    const waiting = items.filter((i) => i.status === "pending" && i.canDecide !== false).length;

    return (
        <div className="mx-auto max-w-[1100px] space-y-5 pb-20">
            <PageHeader
                eyebrow={t("eyebrow")}
                title={t("title")}
                description={t("description")}
                actions={
                    <div className="relative">
                        <IconSearch className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
                        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("searchPlaceholder")} aria-label={t("searchLabel")} className="w-full rounded-xl border border-zinc-800 bg-zinc-950/80 py-2 pl-9 pr-4 text-sm text-zinc-100 outline-none placeholder:text-zinc-500 focus:border-cyan-400/60 sm:w-72" />
                    </div>
                }
            />

            <InboxTabs active="history" />

            {waiting > 0 && (
                <Link href="/inbox?filter=decide" className="flex items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] px-4 py-3 text-sm text-amber-100 transition-colors hover:bg-amber-500/10">
                    <span>{t("waitingInInbox", { count: waiting })}</span>
                    <span className="shrink-0 text-xs font-medium text-amber-200">{t("openInbox")}</span>
                </Link>
            )}

            <section className="emperor-panel rounded-2xl p-4">
                {resolved.length > 0
                    ? <ul className="divide-y divide-zinc-800/70"><MotionList>{resolved.map((item) => <ResolvedRow key={item.key} item={item} />)}</MotionList></ul>
                    : query.trim()
                        ? <EmptyState icon={IconSearch} title={t("noDecidedMatches")} description={<button type="button" onClick={() => setQuery("")} className="text-primary hover:underline">{t("clearSearch")}</button>} />
                        : <EmptyState icon={IconRosetteDiscountCheck} title={t("noDecisionsTitle")} description={t("noDecisions")} />}
            </section>
        </div>
    );
}
