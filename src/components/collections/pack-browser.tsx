"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { IconArrowRight, IconCheck, IconPackage, IconSearch, IconShieldCheck, IconChevronLeft } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { TryAsking } from "@/components/collections/try-asking";

export type PackStage = { label: string; approval: boolean; terminal: boolean };
export type PackCollection = { name: string; stages: PackStage[] };
export type PackCard = {
    key: string; name: string; tagline: string; description: string; keywords: string[]; area: string;
    tryAsking: string[]; approvals: string[]; firstCollection: string | null; version: number; installedVersion: number | null;
    collectionNames: string[]; collections: PackCollection[]; views: string[]; alsoInstalls: string[]; requiredBy: string[];
};

/** Gallery order, and the order of the category chips. */
export const PACK_AREAS = ["sales", "product", "marketing", "finance", "people", "operations"] as const;
/** What most service companies start with: win work, do it, bill it, track the hours. */
export const STARTER_PACKS = ["crm", "delivery", "invoices", "time"] as const;

export type PackState = "available" | "installed" | "update";
export function packState(p: PackCard): PackState {
    if (p.installedVersion === null) return "available";
    return p.installedVersion >= p.version ? "installed" : "update";
}

/** Every word must appear somewhere: name, tagline, description, keywords or collection names. Name hits rank first. */
export function searchPacks(packs: PackCard[], query: string): PackCard[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return packs;
    const scored = packs.map((p) => {
        const name = p.name.toLowerCase();
        const hay = [p.name, p.tagline, p.description, ...p.keywords, ...p.collectionNames].join(" ").toLowerCase();
        if (!words.every((w) => hay.includes(w))) return null;
        const score = words.reduce((s, w) => s + (name.includes(w) ? 3 : 0) + (p.keywords.some((k) => k.includes(w)) ? 2 : 0) + (p.tagline.toLowerCase().includes(w) ? 1 : 0), 0);
        return { p, score };
    }).filter((x): x is { p: PackCard; score: number } => x !== null);
    return scored.sort((a, b) => b.score - a.score).map((x) => x.p);
}

/** Install, upgrade and uninstall, shared by the starter list and the browser. */
export function usePackActions() {
    const t = useTranslations("collections.packs");
    const router = useRouter();
    const [busy, setBusy] = useState<string | null>(null);
    async function install(p: PackCard) {
        setBusy(p.key);
        try {
            const res = await fetch(`/api/packs/${encodeURIComponent(p.key)}`, { method: "POST" });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) return void toast.error(out.error ?? t("failed"));
            toast.success(packState(p) === "update" ? t("upgraded", { name: p.name }) : t("installedNamed", { name: p.name }));
            router.refresh();
        } finally {
            setBusy(null);
        }
    }
    async function uninstall(p: PackCard) {
        setBusy(p.key);
        try {
            const res = await fetch(`/api/packs/${encodeURIComponent(p.key)}`, { method: "DELETE" });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) return void toast.error(out.error ?? t("uninstallFailed"));
            toast.success(t("uninstalled", { name: p.name }));
            router.refresh();
        } finally {
            setBusy(null);
        }
    }
    return { busy, install, uninstall };
}

function StateBadge({ state }: { state: PackState }) {
    const t = useTranslations("collections.packs");
    if (state === "available") return null;
    return state === "installed"
        ? <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-emerald-500/30 px-2 py-0.5 text-[11px] text-emerald-300"><IconCheck className="size-3" aria-hidden />{t("upToDate")}</span>
        : <span className="shrink-0 rounded-full border border-amber-500/40 px-2 py-0.5 text-[11px] text-amber-300">{t("updateBadge")}</span>;
}

/**
 * The pack browser: search and categories on the left, the chosen pack on
 * the right (what it adds, where a person decides, what to ask an agent).
 * Like a template gallery, but every pack is small enough to read in full.
 */
export function PackBrowser({ packs, isAdmin, open, onOpenChange, initialPack, initialQuery }: {
    packs: PackCard[]; isAdmin: boolean; open: boolean; onOpenChange: (open: boolean) => void; initialPack?: string | null; initialQuery?: string;
}) {
    const t = useTranslations("collections.packs");
    const [query, setQuery] = useState(initialQuery ?? "");
    const [area, setArea] = useState<string>("all");
    const [selected, setSelected] = useState<string | null>(initialPack ?? null);
    // Phones show the list or one pack, never both.
    const [reading, setReading] = useState(Boolean(initialPack));
    const tc = useTranslations("common");

    const filtered = useMemo(() => {
        const hits = searchPacks(packs, query);
        if (area === "all") return hits;
        if (area === "installed") return hits.filter((p) => p.installedVersion !== null);
        return hits.filter((p) => p.area === area);
    }, [packs, query, area]);
    const current = packs.find((p) => p.key === selected && filtered.includes(p)) ?? filtered[0] ?? null;
    const installedCount = packs.filter((p) => p.installedVersion !== null).length;
    const chips = [
        { key: "all", label: t("all"), count: packs.length },
        ...PACK_AREAS.filter((a) => packs.some((p) => p.area === a)).map((a) => ({ key: a, label: t(`area.${a}`), count: packs.filter((p) => p.area === a).length })),
        ...(installedCount ? [{ key: "installed", label: t("installedTab"), count: installedCount }] : []),
    ];

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="flex h-[min(760px,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl">
                <div className="border-b border-border p-4 pr-12">
                    <DialogTitle className="text-base">{t("browserTitle")}</DialogTitle>
                    <DialogDescription className="text-xs">{t("description")}</DialogDescription>
                    <label className="mt-3 flex items-center gap-2 rounded-lg border border-border bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
                        <IconSearch className="size-4 text-muted-foreground" aria-hidden />
                        <input autoFocus value={query} onChange={(e) => { setQuery(e.target.value); setReading(false); }} placeholder={t("searchPlaceholder")} aria-label={t("searchPlaceholder")}
                            className="h-9 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground" />
                    </label>
                    <div className="mt-3 flex gap-1.5 overflow-x-auto [scrollbar-width:none] md:flex-wrap [&>*]:shrink-0" role="tablist">
                        {chips.map((c) => (
                            <button key={c.key} type="button" role="tab" aria-selected={area === c.key} onClick={() => { setArea(c.key); setReading(false); }}
                                className={cn("min-h-9 rounded-full border px-3 py-1 text-xs md:min-h-7", area === c.key ? "border-cyan-500/60 bg-cyan-500/10 text-foreground" : "border-border text-muted-foreground hover:text-foreground")}>
                                {c.label} <span className="tabular-nums opacity-60">{c.count}</span>
                            </button>
                        ))}
                    </div>
                </div>
                <div className="grid min-h-0 flex-1 md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
                    <ul className={cn("min-h-0 overflow-y-auto border-border p-2 md:block md:border-r", reading && current && "hidden")} aria-label={t("browserTitle")}>
                        {filtered.length === 0 && <li className="p-4 text-sm text-muted-foreground">{t("noResults", { q: query })}</li>}
                        {filtered.map((p) => (
                            <li key={p.key}>
                                <button type="button" onClick={() => { setSelected(p.key); setReading(true); }} aria-current={current?.key === p.key}
                                    className={cn("flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left", current?.key === p.key ? "md:bg-muted" : "hover:bg-muted/50")}>
                                    <IconPackage className="mt-0.5 size-4 shrink-0 text-cyan-400" aria-hidden />
                                    <span className="min-w-0 flex-1">
                                        <span className="flex items-center justify-between gap-2"><span className="truncate text-sm font-medium">{p.name}</span><StateBadge state={packState(p)} /></span>
                                        <span className="block truncate text-xs text-muted-foreground">{p.tagline}</span>
                                    </span>
                                </button>
                            </li>
                        ))}
                    </ul>
                    <div className="hidden min-h-0 overflow-y-auto p-5 md:block">
                        {current ? <PackDetail pack={current} isAdmin={isAdmin} /> : <p className="text-sm text-muted-foreground">{t("selectHint")}</p>}
                    </div>
                    {reading && current && <div className="ec-appear min-h-0 overflow-y-auto p-4 md:hidden">
                        <button type="button" onClick={() => setReading(false)} className="-ml-1 mb-2 inline-flex min-h-11 items-center gap-1 text-sm font-medium text-primary"><IconChevronLeft className="size-4" aria-hidden />{tc("back")}</button>
                        <PackDetail pack={current} isAdmin={isAdmin} /></div>}
                </div>
            </DialogContent>
        </Dialog>
    );
}

/** One pack in full: what it adds, the stages each list moves through, where a person decides. */
export function PackDetail({ pack: p, isAdmin }: { pack: PackCard; isAdmin: boolean }) {
    const t = useTranslations("collections.packs");
    const { busy, install, uninstall } = usePackActions();
    const [removing, setRemoving] = useState(false);
    const state = packState(p);
    return (
        <div className="space-y-5">
            <div className="space-y-2">
                <div className="flex items-start justify-between gap-3">
                    <h3 className="text-lg font-semibold">{p.name}</h3>
                    <PackAction pack={p} isAdmin={isAdmin} busy={busy} onInstall={() => install(p)} />
                </div>
                <p className="text-sm text-muted-foreground">{p.description}</p>
                {state === "available" && p.alsoInstalls.length > 0 && <p className="text-xs text-muted-foreground">{t("alsoInstalls", { list: p.alsoInstalls.join(", ") })}</p>}
            </div>
            <div className="space-y-2">
                <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t("whatYouGet")}</h4>
                <ul className="space-y-2">
                    {p.collections.map((c) => (
                        <li key={c.name} className="rounded-xl border border-border p-3">
                            <span className="text-sm font-medium">{c.name}</span>
                            {c.stages.length > 0 && (
                                <span className="mt-2 flex flex-wrap items-center gap-1">
                                    {c.stages.map((s, i) => (
                                        <span key={s.label} className="flex items-center gap-1">
                                            <span className={cn("inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px]", s.approval ? "border-cyan-500/40 text-cyan-200" : "border-border text-muted-foreground")}>
                                                {s.approval && <IconShieldCheck className="size-3" aria-label={t("approvalStage")} />}{s.label}
                                            </span>
                                            {i < c.stages.length - 1 && !c.stages[i + 1].terminal && <IconArrowRight className="size-3 text-muted-foreground/50" aria-hidden />}
                                        </span>
                                    ))}
                                </span>
                            )}
                        </li>
                    ))}
                    {p.views.map((v) => <li key={v} className="px-1 text-xs text-muted-foreground">{t("dashboard", { name: v })}</li>)}
                </ul>
                {p.approvals.length > 0 && (
                    <p className="flex items-start gap-1.5 text-xs text-muted-foreground"><IconShieldCheck className="mt-px size-3.5 shrink-0 text-cyan-400" aria-hidden />{t("approvalLegend")}</p>
                )}
            </div>
            {p.tryAsking.length > 0 && <TryAsking prompts={p.tryAsking} />}
            {isAdmin && state !== "available" && (
                <div className="border-t border-border pt-3 text-xs text-muted-foreground">
                    {p.requiredBy.length
                        ? t("neededBy", { list: p.requiredBy.join(", ") })
                        : <Button size="sm" variant="ghost" className="-ml-2 text-muted-foreground" disabled={busy !== null} onClick={() => setRemoving(true)}>{busy === p.key ? t("uninstalling") : t("uninstall")}</Button>}
                </div>
            )}
            {removing && (
                <ConfirmDialog open title={t("uninstallTitle", { name: p.name })}
                    description={t("uninstallDescription", { list: p.collectionNames.join(", ") })}
                    confirmLabel={t("uninstall")} destructive onConfirm={() => { setRemoving(false); void uninstall(p); }} onCancel={() => setRemoving(false)} />
            )}
        </div>
    );
}

/** Install / Update / Open, or who may install for a member. */
export function PackAction({ pack: p, isAdmin, busy, onInstall, size = "sm" }: { pack: PackCard; isAdmin: boolean; busy: string | null; onInstall: () => void; size?: "sm" | "default" }) {
    const t = useTranslations("collections.packs");
    const state = packState(p);
    if (state === "installed") {
        return p.firstCollection
            ? <Link href={`/collections/${encodeURIComponent(p.firstCollection)}`} className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-border px-3 text-sm hover:bg-accent">{t("openPack")}<IconArrowRight className="size-3.5" aria-hidden /></Link>
            : <StateBadge state={state} />;
    }
    if (!isAdmin) return <span className="shrink-0 text-xs text-muted-foreground">{t("adminOnly")}</span>;
    return (
        <Button size={size} variant="outline" className="shrink-0" disabled={busy !== null} onClick={onInstall}>
            {busy === p.key ? t("installing") : state === "update" ? t("upgrade") : t("install")}
        </Button>
    );
}
