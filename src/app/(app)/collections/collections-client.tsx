"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { IconArrowBackUp, IconChevronRight, IconPackage, IconPlus, IconSearch } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { groupCollections } from "@/lib/collection-groups";
import { useGroupLabel } from "@/components/collections/use-group-label";
import { CollectionEditor } from "@/components/collections/collection-editor";
import { PackAction, PackBrowser, packState, STARTER_PACKS, usePackActions, type PackCard } from "@/components/collections/pack-browser";

type CollectionCard = { key: string; name: string; pluralName: string; description: string; recordCount: number; group: string };
type RemovedCollection = { id: string; name: string; recordCount: number };

/** With more than this many, the page gets a box to find one by name. */
const FILTER_FROM = 9;

/**
 * Collections home. Nothing yet: a short "start with a pack" list (the four
 * most companies need) and a search over all packs. Once there are
 * collections, they own the page, in groups, and packs move behind "Browse
 * packs". Removed ones wait at the bottom for an owner or admin to bring back.
 */
export function CollectionsHome({ collections, removed, packs, isAdmin, initialBrowse }: { collections: CollectionCard[]; removed: RemovedCollection[]; packs: PackCard[]; isAdmin: boolean; initialBrowse?: string | null }) {
    const t = useTranslations("collections.list");
    const tp = useTranslations("collections.packs");
    const [creating, setCreating] = useState(false);
    const [browser, setBrowser] = useState<{ pack: string | null; q: string } | null>(initialBrowse !== undefined && initialBrowse !== null ? { pack: initialBrowse || null, q: "" } : null);
    const updates = packs.filter((p) => packState(p) === "update");
    const openBrowser = (pack: string | null = null, q = "") => setBrowser({ pack, q });

    return (
        <div className="space-y-6">
            {collections.length === 0 ? (
                <StartWithPack packs={packs} isAdmin={isAdmin} onBrowse={openBrowser} onBuild={isAdmin ? () => setCreating(true) : undefined} />
            ) : (
                <section className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h2 className="text-sm font-medium text-muted-foreground">{t("yours")}</h2>
                        <div className="flex gap-2">
                            <Button size="sm" variant="outline" onClick={() => openBrowser()}><IconPackage />{tp("browse")}</Button>
                            {isAdmin && <Button size="sm" variant="outline" onClick={() => setCreating(true)}><IconPlus />{t("new")}</Button>}
                        </div>
                    </div>
                    {isAdmin && updates.length > 0 && (
                        <button type="button" onClick={() => openBrowser(updates[0].key)}
                            className="flex w-full items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/5 px-4 py-2.5 text-left text-sm">
                            <span>{tp("updatesAvailable", { count: updates.length, list: updates.map((p) => p.name).join(", ") })}</span>
                            <span className="shrink-0 text-amber-300">{tp("review")}</span>
                        </button>
                    )}
                    <CollectionIndex collections={collections} />
                </section>
            )}
            {isAdmin && removed.length > 0 && <RemovedCollections removed={removed} />}
            {browser && (
                <PackBrowser key={`${browser.pack}:${browser.q}`} packs={packs} isAdmin={isAdmin} open initialPack={browser.pack} initialQuery={browser.q}
                    onOpenChange={(o) => { if (!o) setBrowser(null); }} />
            )}
            {isAdmin && creating && (
                <CollectionEditor open={creating} onOpenChange={setCreating} collection={null} collectionKeys={collections.map((c) => ({ key: c.key, name: c.name }))} groups={collections.map((c) => c.group)} />
            )}
        </div>
    );
}

/** Every collection as a row in its group's box; boxes fill two or three columns. */
function CollectionIndex({ collections }: { collections: CollectionCard[] }) {
    const t = useTranslations("collections.list");
    const groupLabel = useGroupLabel();
    const [q, setQ] = useState("");
    const query = q.trim().toLowerCase();
    const shown = query ? collections.filter((c) => `${c.pluralName} ${c.name} ${c.description} ${groupLabel(c.group)}`.toLowerCase().includes(query)) : collections;
    return (
        <>
            {collections.length >= FILTER_FROM && (
                <div className="flex max-w-md items-center gap-2 rounded-lg border border-border bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
                    <IconSearch className="size-4 text-muted-foreground" aria-hidden />
                    <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("find")} aria-label={t("find")}
                        className="h-9 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground" />
                </div>
            )}
            {shown.length === 0 && <p className="py-6 text-sm text-muted-foreground">{t("findNone", { query: q.trim() })}</p>}
            <div className="gap-4 md:columns-2 xl:columns-3">
                {groupCollections(shown).map(({ group, items }) => (
                    <section key={group} aria-label={groupLabel(group)} className="mb-4 break-inside-avoid">
                        <h3 className="px-1 pb-1.5 text-xs font-medium text-muted-foreground">{groupLabel(group)}</h3>
                        <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
                            {items.map((c) => (
                                <li key={c.key}>
                                    <Link href={`/collections/${encodeURIComponent(c.key)}`} title={c.description || undefined}
                                        className="flex min-h-11 items-center gap-3 px-4 py-2.5 transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                                        <span className="min-w-0 flex-1">
                                            <span className="block truncate text-sm font-medium">{c.pluralName}</span>
                                            {c.description && <span className="block truncate text-xs text-muted-foreground">{c.description}</span>}
                                        </span>
                                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{c.recordCount > 0 ? t("count", { count: c.recordCount }) : t("empty")}</span>
                                    </Link>
                                </li>
                            ))}
                        </ul>
                    </section>
                ))}
            </div>
        </>
    );
}

/** Owners and admins: what was removed, folded, each with a way back. */
function RemovedCollections({ removed }: { removed: RemovedCollection[] }) {
    const t = useTranslations("collections.list");
    const router = useRouter();
    const [busy, setBusy] = useState<string | null>(null);
    async function bringBack(c: RemovedCollection) {
        setBusy(c.id);
        try {
            const res = await fetch(`/api/collections/${encodeURIComponent(c.id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ archived: false }) });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) return void toast.error(out.error ?? t("bringBackFailed"));
            toast.success(t("broughtBack", { name: c.name }));
            router.refresh();
        } finally {
            setBusy(null);
        }
    }
    return (
        <details className="group max-w-xl">
            <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-md text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                <IconChevronRight className="size-4 transition-transform group-open:rotate-90 motion-reduce:transition-none" aria-hidden />{t("removed", { count: removed.length })}
            </summary>
            <ul className="mt-2 divide-y divide-border rounded-2xl border border-border">
                {removed.map((c) => (
                    <li key={c.id} className="flex items-center gap-3 px-4 py-2">
                        <span className="min-w-0 flex-1 truncate text-sm">{c.name}</span>
                        <span className="text-xs tabular-nums text-muted-foreground">{c.recordCount > 0 ? t("count", { count: c.recordCount }) : t("empty")}</span>
                        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => bringBack(c)}><IconArrowBackUp />{t("bringBack")}</Button>
                    </li>
                ))}
            </ul>
        </details>
    );
}

/** First visit: how it works in one line, four packs to start with, and search over the rest. */
function StartWithPack({ packs, isAdmin, onBrowse, onBuild }: { packs: PackCard[]; isAdmin: boolean; onBrowse: (pack?: string | null, q?: string) => void; onBuild?: () => void }) {
    const t = useTranslations("collections.list");
    const tp = useTranslations("collections.packs");
    const { busy, install } = usePackActions();
    const [q, setQ] = useState("");
    const starters = STARTER_PACKS.map((k) => packs.find((p) => p.key === k)).filter((p): p is PackCard => !!p);
    const steps = [t("step1"), t("step2"), t("step3")];
    return (
        <section className="space-y-5 rounded-2xl border border-border p-5">
            <div className="space-y-1">
                <h2 className="font-medium">{tp("startTitle")}</h2>
                <p className="text-sm text-muted-foreground">{tp("startDescription")}</p>
            </div>
            <form onSubmit={(e) => { e.preventDefault(); onBrowse(null, q); }}
                className="flex max-w-xl items-center gap-2 rounded-lg border border-border bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
                <IconSearch className="size-4 text-muted-foreground" aria-hidden />
                <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={tp("searchPlaceholder")} aria-label={tp("searchPlaceholder")}
                    className="h-10 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground" />
            </form>
            <div className="space-y-2">
                <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{tp("popular")}</h3>
                <ul className="divide-y divide-border rounded-xl border border-border">
                    {starters.map((p) => (
                        <li key={p.key} className="flex items-center gap-3 px-4 py-3">
                            <IconPackage className="size-4 shrink-0 text-cyan-400" aria-hidden />
                            <button type="button" onClick={() => onBrowse(p.key)} className="min-w-0 flex-1 text-left">
                                <span className="block text-sm font-medium hover:underline">{p.name}</span>
                                <span className="block truncate text-xs text-muted-foreground">{p.tagline}</span>
                            </button>
                            <PackAction pack={p} isAdmin={isAdmin} busy={busy} onInstall={() => install(p)} />
                        </li>
                    ))}
                </ul>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-1 text-sm">
                    <button type="button" onClick={() => onBrowse()} className="text-cyan-300 hover:underline">{tp("browseAll", { count: packs.length })}</button>
                    {onBuild && <button type="button" onClick={onBuild} className="text-muted-foreground hover:text-foreground">{tp("orBuild")}</button>}
                </div>
            </div>
            <ol className="grid gap-2 border-t border-border pt-4 text-xs text-muted-foreground sm:grid-cols-3">
                {steps.map((step, i) => (
                    <li key={i} className="flex gap-2">
                        <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-border tabular-nums">{i + 1}</span>
                        <span>{step}</span>
                    </li>
                ))}
            </ol>
        </section>
    );
}
