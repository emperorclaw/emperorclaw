"use client";

import React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { IconBook, IconFile, IconCalendarDue, IconChecklist, IconFolder, IconRobot, IconUser } from "@tabler/icons-react";
import { entityTone, humanizeState, type EntityRef, type EntitySummary } from "@/lib/emperor-entities";
import { formatBytes } from "@/components/chat-attachments";
import { agentAvatarSrc } from "@/lib/avatar";
import { quickLookAttrs } from "@/lib/file-preview";
import { cn } from "@/lib/utils";
import { useEmperorEntity } from "./use-emperor-entities";
import { copy } from "@/lib/coded-copy";
import { useCopy } from "@/lib/i18n/use-copy";
import { shortRole } from "@/lib/short-role";

const KIND_ICON = { task: IconChecklist, project: IconFolder, agent: IconRobot, knowledge: IconBook, artifact: IconFile } as const;

const TONE_DOT = {
    positive: "bg-emerald-400",
    active: "bg-cyan-400 animate-pulse",
    warning: "bg-amber-400",
    negative: "bg-rose-400",
    muted: "bg-zinc-500",
} as const;

const TONE_BADGE = {
    positive: "bg-emerald-500/12 text-emerald-400 ring-emerald-500/25",
    active: "bg-cyan-500/12 text-cyan-300 ring-cyan-500/25",
    warning: "bg-amber-500/12 text-amber-300 ring-amber-500/25",
    negative: "bg-rose-500/12 text-rose-300 ring-rose-500/25",
    muted: "bg-zinc-500/12 text-zinc-400 ring-zinc-500/25",
} as const;

function summaryState(summary: EntitySummary): string {
    return summary.kind === "task" ? summary.state : summary.status;
}

/** A state or status in the viewer's language: a task state's label when there is one, else the humanized value. */
function useStateLabel() {
    const render = useCopy();
    return (value: string) => render(copy(`tasks.states.${value}`), humanizeState(value));
}

/** "5m ago", "in 3h", "just now", in the viewer's language. */
function useRelativeTime() {
    const t = useTranslations("entities");
    const tTime = useTranslations("time");
    return (iso: string | null): string | null => {
        if (!iso) return null;
        const diff = Date.now() - new Date(iso).getTime();
        if (!Number.isFinite(diff)) return null;
        const future = diff < 0;
        const minutes = Math.round(Math.abs(diff) / 60_000);
        if (minutes < 1) return tTime("justNow");
        const text = minutes < 60 ? tTime("minutesShort", { count: minutes })
            : minutes < 60 * 24 ? tTime("hoursShort", { count: Math.round(minutes / 60) })
                : tTime("daysShort", { count: Math.round(minutes / 1440) });
        return future ? t("inTime", { time: text }) : t("timeAgo", { time: text });
    };
}

/** Inline record reference: icon, live title, and a status dot. */
export function EntityChip({ entityRef, label }: { entityRef: EntityRef; label: string }) {
    const t = useTranslations("entities");
    const stateLabel = useStateLabel();
    const { value, status } = useEmperorEntity(entityRef);
    const Icon = KIND_ICON[entityRef.kind];
    const title = value?.title || label || entityRef.kind;
    const unavailable = status !== "loading" && !value;
    const content = (
        <>
            <Icon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
            <span className="max-w-[16rem] truncate">{title}</span>
            {value && <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", TONE_DOT[entityTone(value)])} aria-hidden />}
        </>
    );
    const className = cn(
        "not-prose mx-0.5 inline-flex max-w-full items-center gap-1.5 rounded-md border px-1.5 py-0.5 align-[-0.2em] text-[0.9em] font-medium no-underline transition-colors",
        unavailable
            ? "border-dashed border-zinc-700 text-zinc-500"
            : "border-zinc-700/80 bg-zinc-800/50 text-zinc-100 hover:border-zinc-500 hover:bg-zinc-800",
    );
    const tooltip = value ? `${title} · ${stateLabel(summaryState(value))}` : unavailable ? t("notAvailableLabel", { label }) : label;
    if (!value) return <span className={className} title={tooltip}>{content}</span>;
    return <Link href={value.href} className={className} title={tooltip} {...fileLinkProps(value)}>{content}</Link>;
}

/** Files open in Quick Look, over the conversation (components/files/quick-look). */
function fileLinkProps(value: EntitySummary) {
    if (value.kind !== "artifact") return {};
    return quickLookAttrs({ id: value.id, name: value.title, contentType: value.contentType, sizeBytes: value.sizeBytes });
}

function CardShell({ href, children }: { href?: string; children: React.ReactNode }) {
    const className = "ec-rich-rise group/entity flex min-w-0 flex-col gap-2 rounded-xl border border-zinc-800 bg-zinc-900/60 px-3.5 py-3 no-underline transition-colors";
    return href
        ? <Link href={href} className={cn(className, "hover:border-zinc-600 hover:bg-zinc-900")}>{children}</Link>
        : <div className={className}>{children}</div>;
}

/** A full card for a record linked on a line of its own. */
export function EntityCard({ entityRef, label }: { entityRef: EntityRef; label: string }) {
    const t = useTranslations("entities");
    const relativeTime = useRelativeTime();
    const stateLabel = useStateLabel();
    const { value, status } = useEmperorEntity(entityRef);
    const Icon = KIND_ICON[entityRef.kind];

    if (!value) {
        return (
            <CardShell>
                <div className="flex items-center gap-2 text-sm text-zinc-500">
                    <Icon className="h-4 w-4" />
                    <span className="truncate">{label || entityRef.kind}</span>
                </div>
                {status === "loading"
                    ? <div className="h-3 w-24 animate-pulse rounded bg-zinc-800" />
                    : <div className="text-xs text-zinc-600">{t("notAvailable")}</div>}
            </CardShell>
        );
    }

    if (value.kind === "knowledge" || value.kind === "artifact") {
        return <div className="not-prose min-w-0 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/60">
            {value.kind === "artifact" && value.previewUrl && (
                <Link href={value.href} aria-label={t("openTitle", { title: value.title })} {...fileLinkProps(value)}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={value.previewUrl} alt={value.title} loading="lazy"
                        className="max-h-80 w-full object-contain bg-zinc-950"
                        onError={(event) => { event.currentTarget.hidden = true; }} />
                </Link>
            )}
            <div className="flex items-center gap-3 p-3">
                <Icon className="h-5 w-5 shrink-0 text-emerald-400" />
                <div className="min-w-0 flex-1">
                    <Link href={value.href} className="line-clamp-2 text-sm font-semibold text-zinc-100 hover:underline" {...fileLinkProps(value)}>{value.title}</Link>
                    <div className="mt-1 text-xs text-zinc-400">
                        {value.kind === "knowledge" ? t("knowledgeMeta", { scope: value.scope, status: stateLabel(value.status) })
                            : `${value.contentType} · ${formatBytes(value.sizeBytes)}`}
                    </div>
                </div>
                <Link href={value.href} className="text-xs text-emerald-400" {...fileLinkProps(value)}>{t("open")}</Link>
                {value.kind === "artifact" && value.downloadUrl && <a href={value.downloadUrl}
                    className="text-xs text-zinc-400" download>{t("download")}</a>}
            </div>
        </div>;
    }
    const tone = entityTone(value);
    return (
        <CardShell href={value.href}>
            <div className="flex min-w-0 items-start gap-2.5">
                {value.kind === "agent" ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={agentAvatarSrc({ id: value.id, avatarUrl: value.avatarUrl })} alt="" className="h-8 w-8 shrink-0 rounded-full border border-zinc-700 bg-zinc-800 object-cover" />
                ) : (
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-zinc-400">
                        <Icon className="h-4 w-4" />
                    </span>
                )}
                <div className="min-w-0 flex-1">
                    <div className="line-clamp-2 text-sm font-semibold leading-snug text-zinc-100 group-hover/entity:text-zinc-50">{value.title}</div>
                    <div className="mt-0.5 truncate text-xs text-zinc-500">
                        {value.kind === "task" && (value.project || t("task"))}
                        {value.kind === "project" && (value.lead ? t("lead", { name: value.lead }) : t("project"))}
                        {value.kind === "agent" && (shortRole(value.role) || t("agent"))}
                    </div>
                </div>
                <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset", TONE_BADGE[tone])}>
                    {stateLabel(summaryState(value))}
                </span>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-400">
                {value.kind === "task" && (
                    <>
                        <span className="inline-flex items-center gap-1"><IconUser className="h-3.5 w-3.5 text-zinc-500" />{value.assignee || t("unassigned")}</span>
                        {value.dueAt && <span className="inline-flex items-center gap-1"><IconCalendarDue className="h-3.5 w-3.5 text-zinc-500" />{t("due", { time: relativeTime(value.dueAt) ?? "" })}</span>}
                        <span className="text-zinc-600">{t("updated", { time: relativeTime(value.updatedAt) ?? "" })}</span>
                    </>
                )}
                {value.kind === "project" && (() => {
                    const total = value.openTasks + value.doneTasks;
                    const pct = total > 0 ? Math.round((value.doneTasks / total) * 100) : 0;
                    return (
                        <div className="flex w-full items-center gap-2.5">
                            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                                <div className="h-full rounded-full bg-[var(--chart-2)]" style={{ width: `${pct}%` }} />
                            </div>
                            <span className="shrink-0 tabular-nums">{t("doneOf", { done: value.doneTasks, total })}</span>
                        </div>
                    );
                })()}
                {value.kind === "agent" && (
                    <>
                        <span className="tabular-nums">{t("openTasks", { count: value.openTasks })}</span>
                        <span className="tabular-nums">{t("load", { load: value.load })}</span>
                        {value.lastSeenAt && <span className="text-zinc-600">{t("seen", { time: relativeTime(value.lastSeenAt) ?? "" })}</span>}
                    </>
                )}
            </div>
        </CardShell>
    );
}

export function EntityCardGrid({ items }: { items: { entityRef: EntityRef; label: string }[] }) {
    return (
        <div className={cn("not-prose my-3 grid w-full min-w-0 gap-2", items.length > 1 && "sm:grid-cols-2")}>
            {items.map((item, i) => <EntityCard key={`${item.entityRef.kind}:${item.entityRef.id}:${i}`} {...item} />)}
        </div>
    );
}
