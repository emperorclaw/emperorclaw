"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { IconDatabase, IconMessageCircle, IconPackage, IconPlus } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { CollectionEditor } from "@/components/collections/collection-editor";

type CollectionCard = { key: string; name: string; pluralName: string; description: string; recordCount: number; packKey: string | null; packName?: string | null };
type PackCard = { key: string; name: string; description: string; version: number; installedVersion: number | null; collectionNames: string[]; alsoInstalls?: string[]; requiredBy?: string[] };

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
                    <EmptyState icon={IconDatabase} title={t("emptyTitle")} description={t("emptyDescription")}
                        action={
                            <Link href="/messages" className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-border px-3 text-sm text-foreground hover:bg-accent">
                                <IconMessageCircle className="h-4 w-4" aria-hidden />{t("askAgent")}
                            </Link>
                        } />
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
            <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {packs.map((p) => {
                    const upToDate = p.installedVersion !== null && p.installedVersion >= p.version;
                    return (
                        <li key={p.key} className="flex flex-col gap-2 rounded-2xl border border-border p-4">
                            <span className="flex items-center gap-2 font-medium"><IconPackage className="size-4" aria-hidden />{p.name}</span>
                            <span className="text-sm text-muted-foreground">{p.description}</span>
                            <span className="text-xs text-muted-foreground">{t("includes", { list: p.collectionNames.join(", ") })}</span>
                            {!upToDate && p.alsoInstalls?.length ? <span className="text-xs text-muted-foreground">{t("alsoInstalls", { list: p.alsoInstalls.join(", ") })}</span> : null}
                            <div className="mt-auto pt-1">
                                {upToDate ? (
                                    <span className="flex items-center justify-between gap-2">
                                        <span className="text-xs text-emerald-300">{t("upToDate")}</span>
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
            {removing && (
                <ConfirmDialog open title={t("uninstallTitle", { name: removing.name })}
                    description={t("uninstallDescription", { list: removing.collectionNames.join(", ") })}
                    confirmLabel={t("uninstall")} destructive onConfirm={() => uninstall(removing)} onCancel={() => setRemoving(null)} />
            )}
        </section>
    );
}
