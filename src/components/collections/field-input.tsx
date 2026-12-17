"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select } from "@/components/ui/select";
import type { FieldDef, PersonValue } from "@/lib/record-schema";
import type { RefNames } from "./field-value";
import { cn } from "@/lib/utils";

type Props = {
    field: FieldDef;
    value: unknown;
    onChange: (value: unknown) => void;
    names: RefNames;
    disabled?: boolean;
    id?: string;
};

/** Records of another collection to pick from (relation fields), searched as you type. */
function RecordPicker({ field, value, onChange, names, disabled, id }: Props) {
    const t = useTranslations("collections.record");
    const [query, setQuery] = useState("");
    const [options, setOptions] = useState<{ id: string; title: string }[]>([]);
    const selected = (Array.isArray(value) ? value : value ? [value] : []) as string[];
    useEffect(() => {
        const ctrl = new AbortController();
        const timer = setTimeout(async () => {
            const res = await fetch(`/api/collections/${encodeURIComponent(field.target ?? "")}/records?limit=20&search=${encodeURIComponent(query)}`, { signal: ctrl.signal }).catch(() => null);
            if (!res?.ok) return;
            const body = await res.json() as { records: { id: string; title: string }[] };
            setOptions(body.records.map((r) => ({ id: r.id, title: r.title })));
        }, 200);
        return () => { clearTimeout(timer); ctrl.abort(); };
    }, [field.target, query]);
    const titleOf = (rid: string) => options.find((o) => o.id === rid)?.title ?? names.records[rid] ?? "…";
    const toggle = (rid: string) => {
        if (field.multiple) onChange(selected.includes(rid) ? selected.filter((x) => x !== rid) : [...selected, rid]);
        else onChange(selected[0] === rid ? null : rid);
    };
    return (
        <div className="space-y-2">
            {selected.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                    {selected.map((rid) => (
                        <button key={rid} type="button" disabled={disabled} onClick={() => toggle(rid)}
                            className="rounded-full border border-border bg-muted/40 px-2 py-0.5 text-xs hover:border-red-500/50" title={t("remove")}>
                            {titleOf(rid)} ×
                        </button>
                    ))}
                </div>
            )}
            <Input id={id} value={query} disabled={disabled} onChange={(e) => setQuery(e.target.value)} placeholder={t("searchIn", { name: field.target ?? "" })} />
            {options.length > 0 && (
                <div className="max-h-36 overflow-auto rounded-lg border border-border">
                    {options.filter((o) => !selected.includes(o.id)).slice(0, 8).map((o) => (
                        <button key={o.id} type="button" disabled={disabled} onClick={() => toggle(o.id)} className="block w-full truncate px-3 py-1.5 text-left text-sm hover:bg-muted">
                            {o.title || t("untitled")}
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}

/** The editor for one field, by type. Values are sent as the API expects them. */
export function FieldInput(props: Props) {
    const { field, value, onChange, names, disabled, id } = props;
    const t = useTranslations("collections.record");
    const base = "w-full";
    switch (field.type) {
        case "longtext":
            return <Textarea id={id} className={base} rows={4} disabled={disabled} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value)} />;
        case "number":
        case "percent":
            return <Input id={id} type="number" inputMode="decimal" className={base} disabled={disabled} value={value === null || value === undefined ? "" : String(value)} onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))} />;
        case "currency": {
            const c = (value ?? null) as { amount: number; currency: string } | null;
            return (
                <div className="flex items-center gap-2">
                    <Input id={id} type="number" inputMode="decimal" className="flex-1" disabled={disabled} value={c ? String(c.amount) : ""}
                        onChange={(e) => onChange(e.target.value === "" ? null : { amount: Number(e.target.value), currency: c?.currency ?? field.currency ?? "EUR" })} />
                    <span className="text-sm text-muted-foreground">{c?.currency ?? field.currency ?? "EUR"}</span>
                </div>
            );
        }
        case "date":
            return <Input id={id} type="date" className={base} disabled={disabled} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value || null)} />;
        case "datetime":
            return <Input id={id} type="datetime-local" className={base} disabled={disabled} value={value ? String(value).slice(0, 16) : ""} onChange={(e) => onChange(e.target.value ? new Date(e.target.value).toISOString() : null)} />;
        case "boolean":
            return (
                <label className="inline-flex items-center gap-2 text-sm">
                    <input id={id} type="checkbox" className="size-4" disabled={disabled} checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} />
                    {field.label}
                </label>
            );
        case "select":
        case "stage":
            return (
                <Select id={id} className={base} disabled={disabled} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value || null)}>
                    <option value="">{t("choose")}</option>
                    {field.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
            );
        case "multiselect": {
            const list = (value as string[] | null) ?? [];
            return (
                <div className="flex flex-wrap gap-1.5">
                    {field.options?.map((o) => {
                        const on = list.includes(o.value);
                        return (
                            <button key={o.value} type="button" disabled={disabled} onClick={() => onChange(on ? list.filter((v) => v !== o.value) : [...list, o.value])}
                                className={cn("rounded-full border px-2.5 py-1 text-xs", on ? "border-cyan-500/60 bg-cyan-500/15 text-cyan-200" : "border-border text-muted-foreground hover:text-foreground")}>
                                {o.label}
                            </button>
                        );
                    })}
                </div>
            );
        }
        case "customer":
        case "project": {
            const list = field.type === "customer" ? names.customers : names.projects;
            return (
                <Select id={id} className={base} disabled={disabled} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value || null)}>
                    <option value="">{t("choose")}</option>
                    {list.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </Select>
            );
        }
        case "person": {
            const current = (field.multiple ? null : value) as PersonValue | null;
            return (
                <Select id={id} className={base} disabled={disabled} value={current ? `${current.type}:${current.id}` : ""}
                    onChange={(e) => {
                        const [type, pid] = e.target.value.split(":");
                        onChange(pid ? { type, id: pid } : null);
                    }}>
                    <option value="">{t("choose")}</option>
                    {names.people.map((p) => <option key={`${p.type}:${p.id}`} value={`${p.type}:${p.id}`}>{p.name}{p.type === "agent" ? " (agent)" : ""}</option>)}
                </Select>
            );
        }
        case "record":
            return <RecordPicker {...props} />;
        default:
            return <Input id={id} type={field.type === "email" ? "email" : field.type === "url" ? "url" : field.type === "phone" ? "tel" : "text"} className={base} disabled={disabled} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value)} />;
    }
}
