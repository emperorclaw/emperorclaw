"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SettingsSwitch } from "@/components/ui/settings-switch";
import type { ModuleState } from "@/lib/modules";

type Type = { key: string; name: string; pluralName: string; defaultAccess: "everyone" | "only"; builtIn: boolean; named: boolean };
type Form = { key?: string; name: string; pluralName: string; defaultAccess: "everyone" | "only" };
const EMPTY: Form = { name: "", pluralName: "", defaultAccess: "everyone" };

/** What the company organizes its work by: clients, products, or types it names itself. There is no right answer, so any mix works. */
export function AreaTypesCard({ modules, isAdmin, busy, onToggle }: { modules: ModuleState; isAdmin: boolean; busy: boolean; onToggle: (key: "customers" | "products", on: boolean) => void }) {
    const t = useTranslations("settings.areas");
    const tc = useTranslations("common");
    const router = useRouter();
    const [types, setTypes] = useState<Type[]>([]);
    const [form, setForm] = useState<Form | null>(null);
    const [saving, setSaving] = useState(false);

    const load = useCallback(async () => {
        const res = await fetch("/api/area-types", { cache: "no-store" }).catch(() => null);
        if (res?.ok) setTypes((await res.json()).types);
    }, []);
    // Switching a built-in on or off changes the list.
    useEffect(() => { void load(); }, [load, modules.customers, modules.products]);

    const post = async (body: Record<string, unknown>) => {
        setSaving(true);
        try {
            const res = await fetch("/api/area-types", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) { toast.error(out.error ?? t("saveFailed")); return; }
            setTypes(out.types);
            setForm(null);
            router.refresh();
        } finally {
            setSaving(false);
        }
    };
    const label = (type: Type | undefined, key: "client" | "product") => type?.named ? type.pluralName : t(`builtIn.${key}.many`);
    const edit = (type: Type) => setForm({ key: type.key, name: type.named ? type.name : t(`builtIn.${type.key as "client"}.one`), pluralName: type.named ? type.pluralName : t(`builtIn.${type.key as "client"}.many`), defaultAccess: type.defaultAccess });
    const row = "flex items-center gap-2 rounded-xl border border-border px-4 py-2";

    return (
        <article id="work-areas" className="scroll-mt-6 emperor-panel rounded-2xl p-4 sm:p-6">
            <h2 className="text-base font-semibold text-foreground">{t("title")}</h2>
            <p className="text-xs text-muted-foreground">{t("intro")}</p>
            <ul className="mt-4 grid gap-2 @min-[760px]:grid-cols-2">
                {([["client", "customers"], ["product", "products"]] as const).map(([key, module]) => {
                    const type = types.find((candidate) => candidate.key === key);
                    return (
                        <li key={key} className={row}>
                            <div className="min-w-0 flex-1 py-1">
                                <p className="text-sm font-medium text-foreground">{label(type, key)}</p>
                                <p className="text-xs text-muted-foreground">{t(`builtIn.${key}.hint`)}</p>
                            </div>
                            {isAdmin && type && <Button size="icon" variant="ghost" aria-label={t("rename", { name: label(type, key) })} onClick={() => edit(type)}><IconPencil aria-hidden /></Button>}
                            <SettingsSwitch checked={modules[module]} label={t("use", { name: label(type, key) })} disabled={!isAdmin || busy} onChange={(next) => onToggle(module, next)} />
                        </li>
                    );
                })}
                {types.filter((type) => !type.builtIn).map((type) => (
                    <li key={type.key} className={row}>
                        <div className="min-w-0 flex-1 py-1">
                            <p className="truncate text-sm font-medium text-foreground">{type.pluralName}</p>
                            <p className="text-xs text-muted-foreground">{type.defaultAccess === "only" ? t("ownClosed") : t("own")}</p>
                        </div>
                        {isAdmin && <>
                            <Button size="icon" variant="ghost" aria-label={t("rename", { name: type.pluralName })} onClick={() => edit(type)}><IconPencil aria-hidden /></Button>
                            <Button size="icon" variant="ghost" disabled={saving} aria-label={t("remove", { name: type.pluralName })} onClick={() => void post({ key: type.key, archived: true })}><IconTrash aria-hidden /></Button>
                        </>}
                    </li>
                ))}
            </ul>
            {form ? (
                <form className="mt-3 grid gap-3 rounded-xl border border-border p-4 @min-[640px]:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void post(form); }}>
                    <div className="grid gap-1.5"><Label htmlFor="type-one">{t("one")}</Label><Input id="type-one" autoFocus maxLength={60} value={form.name} placeholder={t("onePlaceholder")} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
                    <div className="grid gap-1.5"><Label htmlFor="type-many">{t("many")}</Label><Input id="type-many" maxLength={60} value={form.pluralName} placeholder={t("manyPlaceholder")} onChange={(e) => setForm({ ...form, pluralName: e.target.value })} /></div>
                    <label className="flex items-start gap-2 text-sm @min-[640px]:col-span-2">
                        <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={form.defaultAccess === "only"} onChange={(e) => setForm({ ...form, defaultAccess: e.target.checked ? "only" : "everyone" })} />
                        <span>{t("startClosed")}<span className="block text-xs text-muted-foreground">{t("startClosedHint")}</span></span>
                    </label>
                    <div className="flex gap-2 @min-[640px]:col-span-2">
                        <Button size="sm" type="submit" disabled={saving || !form.name.trim() || !form.pluralName.trim()}>{t("save")}</Button>
                        <Button size="sm" type="button" variant="ghost" onClick={() => setForm(null)}>{tc("cancel")}</Button>
                    </div>
                </form>
            ) : isAdmin && <Button size="sm" variant="outline" className="mt-3" onClick={() => setForm(EMPTY)}><IconPlus aria-hidden />{t("add")}</Button>}
        </article>
    );
}
