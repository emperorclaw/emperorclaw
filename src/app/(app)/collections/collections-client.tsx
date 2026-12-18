"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { IconCheck, IconCopy, IconDatabase, IconMessageCircle, IconPackage, IconPlus, IconShieldCheck } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { CollectionEditor } from "@/components/collections/collection-editor";

type CollectionCard = { key: string; name: string; pluralName: string; description: string; recordCount: number; packKey: string | null; packName?: string | null };
type PackCard = { key: string; name: string; description: string; area: string; tryAsking: string[]; approvals: string[]; firstCollection: string | null; version: number; installedVersion: number | null; collectionNames: string[]; alsoInstalls?: string[]; requiredBy?: string[] };

export function CollectionsHome({ collections, packs, isAdmin }: { collections: CollectionCard[]; packs: PackCard[]; isAdmin: boolean }) {
    const t = useTranslations("collections.list");
    const [creating, setCreating] = useState(false);
    return (
        <div className="space-y-8">
            <section className="space-y-3">
                <div className="flex items-center justify-between">
                    <h2 className="text-sm font-medium text-muted-foreground">{t("yours")}</h2>
                    {isAdmin && <Button size="sm" variant="outline" onClick={() => setCreating(true)}><IconPlus />{t("new")}</Button>}
                </div>
                {collections.length === 0 ? (
                    <HowItWorks />
                ) : (
                    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {collections.map((c) => (
                            <li key={c.key}>
                                <Link href={`/collections/${encodeURIComponent(c.key)}`} className="block h-full space-y-1 rounded-2xl border border-border p-4 hover:border-zinc-500">
                                    <span className="flex items-center justify-between gap-2">
                                        <span className="truncate font-medium">{c.pluralName}</span>
                                        <span className="text-xs tabular-nums text-muted-foreground">{t("count", { count: c.recordCount })}</span>
                                    </span>
                                    {c.description && <span className="line-clamp-2 text-sm text-muted-foreground">{c.description}</span>}
                                    {c.packKey && <span className="inline-block rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">{c.packName ?? t("fromPack", { pack: c.packKey })}</span>}
                                </Link>
                            </li>
                        ))}
                    </ul>
                )}
            </section>
            {packs.length > 0 && <PacksGallery packs={packs} isAdmin={isAdmin} />}
            {isAdmin && creating && (
                <CollectionEditor open={creating} onOpenChange={setCreating} collection={null} collectionKeys={collections.map((c) => ({ key: c.key, name: c.name }))} />
            )}
        </div>
    );
}

/**
 * Packs: curated, versioned sets (collections + a view + the rules agents
 * follow) that ship with Emperor. Installing again is safe and an upgrade
 * only adds.
 */
export function PacksGallery({ packs, isAdmin }: { packs: PackCard[]; isAdmin: boolean }) {
    const t = useTranslations("collections.packs");
    const router = useRouter();
    const [busy, setBusy] = useState<string | null>(null);
    const [removing, setRemoving] = useState<PackCard | null>(null);

    async function uninstall(pack: PackCard) {
        setRemoving(null);
        setBusy(pack.key);
        try {
            const res = await fetch(`/api/packs/${encodeURIComponent(pack.key)}`, { method: "DELETE" });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) return void toast.error(out.error ?? t("uninstallFailed"));
            toast.success(t("uninstalled", { name: pack.name }));
            router.refresh();
        } finally {
            setBusy(null);
        }
    }

    async function install(key: string) {
        setBusy(key);
        try {
            const res = await fetch(`/api/packs/${encodeURIComponent(key)}`, { method: "POST" });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) return void toast.error(out.error ?? t("failed"));
            toast.success(t("installed"));
            router.refresh();
        } finally {
            setBusy(null);
        }
    }

    return (
        <section className="space-y-3">
            <div>
                <h2 className="text-sm font-medium text-muted-foreground">{t("title")}</h2>
                <p className="text-xs text-muted-foreground">{t("description")}</p>
            </div>
            {AREAS.filter((area) => packs.some((p) => p.area === area)).map((area) => (
                <div key={area} className="space-y-2">
                    <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t(`area.${area}`)}</h3>
                    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                        {packs.filter((p) => p.area === area).map((p) => {
                            const upToDate = p.installedVersion !== null && p.installedVersion >= p.version;
                            return (
                                <li key={p.key} className="flex flex-col gap-2 rounded-2xl border border-border p-4">
                                    <span className="flex items-center gap-2 font-medium"><IconPackage className="size-4" aria-hidden />{p.name}</span>
                                    <span className="text-sm text-muted-foreground">{p.description}</span>
                                    <span className="text-xs text-muted-foreground">{t("includes", { list: p.collectionNames.join(", ") })}</span>
                                    {p.approvals.length > 0 && (
                                        <span className="flex items-start gap-1.5 text-xs text-muted-foreground">
                                            <IconShieldCheck className="mt-px size-3.5 shrink-0 text-cyan-400" aria-hidden />
                                            <span>{t("approvals", { list: p.approvals.join(", ") })}</span>
                                        </span>
                                    )}
                                    {!upToDate && p.alsoInstalls?.length ? <span className="text-xs text-muted-foreground">{t("alsoInstalls", { list: p.alsoInstalls.join(", ") })}</span> : null}
                                    {p.installedVersion !== null && p.tryAsking.length > 0 && <TryAsking prompts={p.tryAsking} compact />}
                                    <div className="mt-auto pt-1">
                                        {upToDate ? (
                                            <span className="flex items-center justify-between gap-2">
                                                {p.firstCollection
                                                    ? <Link href={`/collections/${encodeURIComponent(p.firstCollection)}`} className="text-xs text-emerald-300 hover:underline">{t("open")}</Link>
                                                    : <span className="text-xs text-emerald-300">{t("upToDate")}</span>}
                                                {isAdmin && (p.requiredBy?.length
                                                    ? <span className="text-xs text-muted-foreground">{t("neededBy", { list: p.requiredBy.join(", ") })}</span>
                                                    : <Button size="sm" variant="ghost" className="text-muted-foreground" disabled={busy !== null} onClick={() => setRemoving(p)}>{busy === p.key ? t("uninstalling") : t("uninstall")}</Button>)}
                                            </span>
                                        ) : isAdmin ? (
                                            <Button size="sm" disabled={busy !== null} onClick={() => install(p.key)}>
                                                {busy === p.key ? t("installing") : p.installedVersion !== null ? t("upgrade") : t("install")}
                                            </Button>
                                        ) : (
                                            <span className="text-xs text-muted-foreground">{t("adminOnly")}</span>
                                        )}
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                </div>
            ))}
            {removing && (
                <ConfirmDialog open title={t("uninstallTitle", { name: removing.name })}
                    description={t("uninstallDescription", { list: removing.collectionNames.join(", ") })}
                    confirmLabel={t("uninstall")} destructive onConfirm={() => uninstall(removing)} onCancel={() => setRemoving(null)} />
            )}
        </section>
    );
}

const AREAS = ["sales", "finance", "people", "operations"] as const;

/** First visit, nothing yet: what a collection is and how work flows through it. */
function HowItWorks() {
    const t = useTranslations("collections.list");
    const steps = [t("step1"), t("step2"), t("step3")];
    return (
        <div className="rounded-2xl border border-border p-5">
            <div className="flex items-center gap-2 font-medium"><IconDatabase className="size-4 text-cyan-400" aria-hidden />{t("emptyTitle")}</div>
            <p className="mt-1 text-sm text-muted-foreground">{t("emptyDescription")}</p>
            <ol className="mt-4 grid gap-3 sm:grid-cols-3">
                {steps.map((step, i) => (
                    <li key={i} className="flex gap-3 rounded-xl bg-muted/40 p-3 text-sm">
                        <span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border text-xs tabular-nums">{i + 1}</span>
                        <span>{step}</span>
                    </li>
                ))}
            </ol>
            <Link href="/messages" className="mt-4 inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-sm text-foreground hover:bg-accent">
                <IconMessageCircle className="h-4 w-4" aria-hidden />{t("askAgent")}
            </Link>
        </div>
    );
}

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
