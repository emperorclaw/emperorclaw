"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, WIDE_DIALOG } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export type CollectionAccessValue = { users: string[]; agents: string[]; groups: string[]; own?: boolean } | null;
type Choice = { id: string; name: string };

/**
 * Who sees a collection (owners and admins only). Everyone (the default), or
 * owners/admins plus the people, agents and groups ticked here. The rule is
 * enforced in lib/collection-access.ts for web, iPhone, search, views and MCP.
 */
/** The dialog alone, for opening from a menu. */
export function CollectionAccessDialog(props: { collectionKey: string; collectionName: string; access: CollectionAccessValue; people: Choice[]; agents: Choice[]; groups: Choice[]; onClose: () => void }) {
    return <AccessDialog {...props} />;
}

function AccessDialog({ collectionKey, collectionName, access, people, agents, groups, onClose }: {
    collectionKey: string; collectionName: string; access: CollectionAccessValue; people: Choice[]; agents: Choice[]; groups: Choice[]; onClose: () => void;
}) {
    const t = useTranslations("collections.access");
    const router = useRouter();
    const [mode, setMode] = useState<"everyone" | "own" | "restricted">(access === null ? "everyone" : access.own ? "own" : "restricted");
    const restricted = mode !== "everyone";
    const [picked, setPicked] = useState(() => new Set([...(access?.users ?? []), ...(access?.agents ?? []), ...(access?.groups ?? [])]));
    const [busy, setBusy] = useState(false);
    const toggle = (id: string) => setPicked((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
    });
    const body = useMemo(() => restricted ? {
        users: people.filter((p) => picked.has(p.id)).map((p) => p.id),
        agents: agents.filter((a) => mode === "restricted" && picked.has(a.id)).map((a) => a.id),
        groups: groups.filter((g) => picked.has(g.id)).map((g) => g.id),
        ...(mode === "own" ? { own: true } : {}),
    } : "everyone", [mode, restricted, picked, people, agents, groups]);

    async function save() {
        setBusy(true);
        try {
            const res = await fetch(`/api/collections/${encodeURIComponent(collectionKey)}`, {
                method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ access: body }),
            });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) return void toast.error(out.error ?? t("failed"));
            toast.success(t("saved"));
            onClose();
            router.refresh();
        } finally {
            setBusy(false);
        }
    }

    return (
        <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
            <DialogContent className={WIDE_DIALOG}>
                <DialogHeader>
                    <DialogTitle>{t("title", { name: collectionName })}</DialogTitle>
                    <DialogDescription>{t("description")}</DialogDescription>
                </DialogHeader>
                <div className="grid gap-2 md:grid-cols-3" role="radiogroup" aria-label={t("button")}>
                    <Option checked={mode === "everyone"} onSelect={() => setMode("everyone")} title={t("everyone")} hint={t("everyoneHint")} />
                    <Option checked={mode === "own"} onSelect={() => setMode("own")} title={t("own")} hint={t("ownHint")} />
                    <Option checked={mode === "restricted"} onSelect={() => setMode("restricted")} title={t("restricted")} hint={t("restrictedHint")} />
                </div>
                {mode === "own" && <p className="text-xs text-muted-foreground">{t("ownPick")}</p>}
                {restricted && (
                    <div className="grid max-h-72 gap-4 overflow-y-auto rounded-xl border border-border p-3 md:grid-cols-[1fr_1fr_2fr]">
                        <PickList label={t("people")} items={people} picked={picked} onToggle={toggle} empty={t("none")} />
                        <PickList label={t("groups")} items={groups} picked={picked} onToggle={toggle} empty={t("none")} />
                        {mode === "restricted" && <PickList label={t("agents")} items={agents} picked={picked} onToggle={toggle} empty={t("none")} />}
                    </div>
                )}
                <DialogFooter>
                    <Button type="button" variant="ghost" onClick={onClose}>{t("cancel")}</Button>
                    <Button type="button" disabled={busy} onClick={save}>{busy ? t("saving") : t("save")}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

function Option({ checked, onSelect, title, hint }: { checked: boolean; onSelect: () => void; title: string; hint: string }) {
    return (
        <button type="button" role="radio" aria-checked={checked} onClick={onSelect}
            className={cn("flex w-full flex-col items-start rounded-xl border px-3 py-2 text-left", checked ? "border-primary bg-primary/5" : "border-border hover:border-zinc-500")}>
            <span className="text-sm font-medium">{title}</span>
            <span className="text-xs text-muted-foreground">{hint}</span>
        </button>
    );
}

function PickList({ label, items, picked, onToggle, empty }: { label: string; items: Choice[]; picked: Set<string>; onToggle: (id: string) => void; empty: string }) {
    return (
        <fieldset className="space-y-1">
            <legend className="text-xs font-medium text-muted-foreground">{label}</legend>
            {items.length === 0 ? <p className="text-xs text-muted-foreground">{empty}</p> : <div className={items.length > 6 ? "grid sm:grid-cols-2" : "grid"}>{items.map((item) => (
                <label key={item.id} className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-sm hover:bg-accent">
                    <input type="checkbox" checked={picked.has(item.id)} onChange={() => onToggle(item.id)} className="size-4 accent-primary" />
                    <span className="truncate">{item.name}</span>
                </label>
            ))}</div>}
        </fieldset>
    );
}
