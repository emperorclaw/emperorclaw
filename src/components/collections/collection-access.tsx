"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { IconLock, IconUsers } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export type CollectionAccessValue = { users: string[]; agents: string[]; groups: string[] } | null;
type Choice = { id: string; name: string };

/**
 * Who sees a collection (owners and admins only). Everyone (the default), or
 * owners/admins plus the people, agents and groups ticked here. The rule is
 * enforced in lib/collection-access.ts for web, iPhone, search, views and MCP.
 */
export function CollectionAccessButton({ collectionKey, collectionName, access, people, agents, groups }: {
    collectionKey: string;
    collectionName: string;
    access: CollectionAccessValue;
    people: Choice[];
    agents: Choice[];
    groups: Choice[];
}) {
    const t = useTranslations("collections.access");
    const [open, setOpen] = useState(false);
    const restricted = access !== null;
    const count = access ? access.users.length + access.agents.length + access.groups.length : 0;
    return (
        <>
            <Button variant="outline" size="sm" onClick={() => setOpen(true)} aria-label={t("button")}>
                {restricted ? <IconLock /> : <IconUsers />}
                {restricted ? t("restrictedShort", { count }) : t("everyoneShort")}
            </Button>
            {open && <AccessDialog collectionKey={collectionKey} collectionName={collectionName} access={access} people={people} agents={agents} groups={groups} onClose={() => setOpen(false)} />}
        </>
    );
}

function AccessDialog({ collectionKey, collectionName, access, people, agents, groups, onClose }: {
    collectionKey: string; collectionName: string; access: CollectionAccessValue; people: Choice[]; agents: Choice[]; groups: Choice[]; onClose: () => void;
}) {
    const t = useTranslations("collections.access");
    const router = useRouter();
    const [restricted, setRestricted] = useState(access !== null);
    const [picked, setPicked] = useState(() => new Set([...(access?.users ?? []), ...(access?.agents ?? []), ...(access?.groups ?? [])]));
    const [busy, setBusy] = useState(false);
    const toggle = (id: string) => setPicked((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
    });
    const body = useMemo(() => restricted ? {
        users: people.filter((p) => picked.has(p.id)).map((p) => p.id),
        agents: agents.filter((a) => picked.has(a.id)).map((a) => a.id),
        groups: groups.filter((g) => picked.has(g.id)).map((g) => g.id),
    } : "everyone", [restricted, picked, people, agents, groups]);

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
            <DialogContent className="sm:max-w-lg">
                <DialogHeader>
                    <DialogTitle>{t("title", { name: collectionName })}</DialogTitle>
                    <DialogDescription>{t("description")}</DialogDescription>
                </DialogHeader>
                <div className="space-y-2" role="radiogroup" aria-label={t("button")}>
                    <Option checked={!restricted} onSelect={() => setRestricted(false)} title={t("everyone")} hint={t("everyoneHint")} />
                    <Option checked={restricted} onSelect={() => setRestricted(true)} title={t("restricted")} hint={t("restrictedHint")} />
                </div>
                {restricted && (
                    <div className="max-h-72 space-y-4 overflow-y-auto rounded-xl border border-border p-3">
                        <PickList label={t("people")} items={people} picked={picked} onToggle={toggle} empty={t("none")} />
                        <PickList label={t("groups")} items={groups} picked={picked} onToggle={toggle} empty={t("none")} />
                        <PickList label={t("agents")} items={agents} picked={picked} onToggle={toggle} empty={t("none")} />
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
            {items.length === 0 ? <p className="text-xs text-muted-foreground">{empty}</p> : items.map((item) => (
                <label key={item.id} className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-sm hover:bg-accent">
                    <input type="checkbox" checked={picked.has(item.id)} onChange={() => onToggle(item.id)} className="size-4 accent-primary" />
                    <span className="truncate">{item.name}</span>
                </label>
            ))}
        </fieldset>
    );
}
