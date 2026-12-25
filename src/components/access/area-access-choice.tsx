"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Choice = { id: string; name: string };
type Names = { people: string[]; agents: string[] };
type Change = { gain: Names; lose: Names; exposed: { agent: string; people: string[] }[] };
export type AreaAccessData = { access: "everyone" | "only"; agents: string[]; groups: string[]; choices: { agents: Choice[]; groups: Choice[] } };

/**
 * Everyone in the company, or only chosen people, teams and agents. Saving
 * first shows who would gain or lose it, because everything filed under the
 * area (projects, notes, files, list rows) follows.
 */
export function AreaAccessChoice({ url, data, onSaved }: { url: string; data: AreaAccessData; onSaved: () => Promise<void> }) {
    const t = useTranslations("access.resource");
    const [access, setAccess] = useState(data.access);
    const [agents, setAgents] = useState(() => new Set(data.agents));
    const [groups, setGroups] = useState(() => new Set(data.groups));
    const [change, setChange] = useState<Change | null>(null);
    const [busy, setBusy] = useState(false);
    const same = (set: Set<string>, list: string[]) => set.size === list.length && list.every((id) => set.has(id));
    const dirty = access !== data.access || (access === "only" && (!same(agents, data.agents) || !same(groups, data.groups)));

    const send = async (preview: boolean) => {
        setBusy(true);
        try {
            const res = await fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ access, agents: access === "only" ? [...agents] : [], groups: access === "only" ? [...groups] : [], preview }) });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) { toast.error(out.error ?? t("changeFailed")); return; }
            if (preview) { setChange(out.change); return; }
            setChange(null);
            toast.success(t("updated"));
            await onSaved();
        } finally {
            setBusy(false);
        }
    };
    const pick = (set: Set<string>, apply: (next: Set<string>) => void, id: string) => {
        const next = new Set(set);
        if (!next.delete(id)) next.add(id);
        setChange(null);
        apply(next);
    };
    const line = (names: Names) => [...names.people, ...names.agents].join(", ");

    return (
        <div className="space-y-2">
            <div role="radiogroup" aria-label={t("whoLabel")} className="grid gap-2 sm:grid-cols-2">
                {(["everyone", "only"] as const).map((value) => (
                    <button key={value} type="button" role="radio" aria-checked={access === value} onClick={() => { setAccess(value); setChange(null); }}
                        className={cn("rounded-xl border px-3 py-2 text-left", access === value ? "border-primary bg-primary/5" : "border-border hover:border-zinc-500")}>
                        <span className="block text-sm font-medium">{t(value === "everyone" ? "accessEveryone" : "accessOnly")}</span>
                        <span className="block text-xs text-muted-foreground">{t(value === "everyone" ? "accessEveryoneHint" : "accessOnlyHint")}</span>
                    </button>
                ))}
            </div>
            {access === "only" && (
                <div className="grid max-h-52 gap-3 overflow-y-auto rounded-xl border border-border p-3 sm:grid-cols-[1fr_2fr]">
                    <Picks label={t("teams")} empty={t("noTeams")} items={data.choices.groups} picked={groups} onPick={(id) => pick(groups, setGroups, id)} />
                    <Picks label={t("agents")} empty={t("noAgents")} items={data.choices.agents} picked={agents} onPick={(id) => pick(agents, setAgents, id)} />
                </div>
            )}
            {change && (
                <div role="status" className="space-y-1 rounded-xl border border-amber-500/30 bg-amber-500/[0.06] p-3 text-sm">
                    {line(change.lose) && <p>{t("willLose", { names: line(change.lose) })}</p>}
                    {line(change.gain) && <p>{t("willGain", { names: line(change.gain) })}</p>}
                    {!line(change.lose) && !line(change.gain) && <p>{t("nobodyChanges")}</p>}
                    {change.exposed.map((row) => <p key={row.agent} className="text-xs text-muted-foreground">{t("exposed", { agent: row.agent, people: row.people.join(", ") })}</p>)}
                </div>
            )}
            {dirty && (
                <div className="flex justify-end gap-2">
                    <Button size="sm" disabled={busy} onClick={() => void send(change === null)}>{change ? t("confirmAccess") : t("reviewAccess")}</Button>
                </div>
            )}
        </div>
    );
}

function Picks({ label, empty, items, picked, onPick }: { label: string; empty: string; items: Choice[]; picked: Set<string>; onPick: (id: string) => void }) {
    return (
        <fieldset className="min-w-0 space-y-1">
            <legend className="text-xs font-medium text-muted-foreground">{label}</legend>
            {items.length === 0 ? <p className="text-xs text-muted-foreground">{empty}</p> : <div className={items.length > 6 ? "grid sm:grid-cols-2" : "grid"}>{items.map((item) => (
                <label key={item.id} className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-sm hover:bg-accent">
                    <input type="checkbox" checked={picked.has(item.id)} onChange={() => onPick(item.id)} className="size-4 accent-primary" />
                    <span className="truncate">{item.name}</span>
                </label>
            ))}</div>}
        </fieldset>
    );
}
