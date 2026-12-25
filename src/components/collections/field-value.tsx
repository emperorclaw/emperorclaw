"use client";

import { useLocale, useTranslations } from "next-intl";
import { IconFile } from "@tabler/icons-react";
import { fileIdFromHref, quickLookAttrs } from "@/lib/file-preview";
import type { FieldDef, FieldOption, PersonValue } from "@/lib/record-schema";
import { cn } from "@/lib/utils";

/** People and ids a page can name: customers, projects, people/agents, linked records. */
export type RefNames = {
    customers: { id: string; name: string; kind?: string }[];
    projects: { id: string; name: string }[];
    people: { type: "user" | "agent"; id: string; name: string }[];
    /** Titles of records that relation fields on this page point to. */
    records: Record<string, string>;
};

const COLOR_CLASSES: Record<string, string> = {
    slate: "border-zinc-600/50 bg-zinc-500/10 text-zinc-300",
    gray: "border-zinc-600/50 bg-zinc-500/10 text-zinc-300",
    blue: "border-sky-500/40 bg-sky-500/10 text-sky-300",
    violet: "border-violet-500/40 bg-violet-500/10 text-violet-300",
    purple: "border-violet-500/40 bg-violet-500/10 text-violet-300",
    amber: "border-amber-500/40 bg-amber-500/10 text-amber-300",
    yellow: "border-amber-500/40 bg-amber-500/10 text-amber-300",
    green: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
    red: "border-red-500/40 bg-red-500/10 text-red-300",
    cyan: "border-cyan-500/40 bg-cyan-500/10 text-cyan-300",
};

export function optionClass(option: FieldOption | undefined): string {
    return COLOR_CLASSES[option?.color ?? ""] ?? "border-border bg-muted/40 text-foreground";
}

export function OptionBadge({ option, value }: { option?: FieldOption; value: string }) {
    return (
        <span className={cn("inline-flex max-w-full items-center truncate rounded-full border px-2 py-0.5 text-xs font-medium", optionClass(option))}>
            {option?.label ?? value}
        </span>
    );
}

export function refName(field: FieldDef, id: string, names: RefNames): string {
    if (field.type === "customer") return names.customers.find((c) => c.id === id)?.name ?? names.records[id] ?? "…";
    if (field.type === "project") return names.projects.find((p) => p.id === id)?.name ?? names.records[id] ?? "…";
    return names.records[id] ?? "…";
}

export function personName(p: PersonValue, names: RefNames): string {
    return names.people.find((x) => x.id === p.id)?.name ?? "…";
}

function formatMoney(locale: string, c: { amount: number; currency: string }): string {
    try {
        return new Intl.NumberFormat(locale, { style: "currency", currency: c.currency, maximumFractionDigits: 0 }).format(c.amount);
    } catch {
        return `${c.amount} ${c.currency}`;
    }
}

/** A value as people read it, in a table cell or a card. */
export function FieldValue({ field, value, names }: { field: FieldDef; value: unknown; names: RefNames }) {
    const locale = useLocale();
    const t = useTranslations("collections.record");
    if (value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) {
        return <span className="text-muted-foreground">—</span>;
    }
    switch (field.type) {
        case "select":
        case "stage":
            return <OptionBadge option={field.options?.find((o) => o.value === value)} value={String(value)} />;
        case "multiselect":
            return (
                <span className="flex flex-wrap gap-1">
                    {(value as string[]).map((v) => <OptionBadge key={v} option={field.options?.find((o) => o.value === v)} value={v} />)}
                </span>
            );
        case "currency": {
            const c = value as { amount: number; currency: string };
            return <span className="tabular-nums">{formatMoney(locale, c)}</span>;
        }
        case "number":
            return <span className="tabular-nums">{new Intl.NumberFormat(locale).format(value as number)}</span>;
        case "percent":
            return <span className="tabular-nums">{value as number}%</span>;
        case "boolean":
            return <span>{value ? "✓" : "—"}</span>;
        case "date":
            return <span className="tabular-nums">{new Date(`${value as string}T00:00:00Z`).toLocaleDateString(locale, { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" })}</span>;
        case "datetime":
            return <span className="tabular-nums">{new Date(value as string).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}</span>;
        case "url": {
            const fileId = fileIdFromHref(value as string);
            if (fileId) {
                return <a href={`/artifacts?artifact=${fileId}`} {...quickLookAttrs({ id: fileId })} className="inline-flex items-center gap-1 truncate text-cyan-300 hover:underline"><IconFile className="size-3.5 shrink-0" />{t("file")}</a>;
            }
            return <a href={value as string} target="_blank" rel="noopener noreferrer nofollow" className="truncate text-cyan-300 hover:underline">{(value as string).replace(/^https?:\/\/(www\.)?/, "")}</a>;
        }
        case "email":
            return <a href={`mailto:${value as string}`} className="truncate text-cyan-300 hover:underline">{value as string}</a>;
        case "person": {
            const list = (Array.isArray(value) ? value : [value]) as PersonValue[];
            return <span className="truncate">{list.map((p) => personName(p, names)).join(", ")}</span>;
        }
        case "record":
        case "customer":
        case "project": {
            const list = (Array.isArray(value) ? value : [value]) as string[];
            return <span className="truncate">{list.map((id) => refName(field, id, names)).join(", ")}</span>;
        }
        case "longtext":
            return <span className="line-clamp-2 whitespace-pre-wrap">{value as string}</span>;
        default:
            return <span className="truncate">{String(value)}</span>;
    }
}
