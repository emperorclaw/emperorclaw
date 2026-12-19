"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select } from "@/components/ui/select";
import { Combobox, type ComboboxOption } from "@/components/ui/combobox";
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

/** Records of another collection to pick from (relation fields), searched on the server as you type. */
function RecordPicker({ field, value, onChange, names, disabled, id }: Props) {
    const t = useTranslations("collections.record");
    const [query, setQuery] = useState("");
    const [options, setOptions] = useState<{ id: string; title: string }[]>([]);
    const selected = (Array.isArray(value) ? value : value ? [value] : []) as string[];
    useEffect(() => {
        const ctrl = new AbortController();
        const timer = setTimeout(async () => {
            const res = await fetch(`/api/collections/${encodeURIComponent(field.target ?? "")}/records?limit=30&search=${encodeURIComponent(query)}`, { signal: ctrl.signal }).catch(() => null);
            if (!res?.ok) return;
            const body = await res.json() as { records: { id: string; title: string }[] };
            setOptions(body.records.map((r) => ({ id: r.id, title: r.title })));
        }, 200);
        return () => { clearTimeout(timer); ctrl.abort(); };
    }, [field.target, query]);
    const titleOf = (rid: string) => options.find((o) => o.id === rid)?.title ?? names.records[rid] ?? "…";
    const choices: ComboboxOption[] = options
        .filter((o) => !field.multiple || !selected.includes(o.id))
        .map((o) => ({ value: o.id, label: o.title || t("untitled") }));
    if (!field.multiple && selected[0] && !choices.some((c) => c.value === selected[0])) choices.unshift({ value: selected[0], label: titleOf(selected[0]) });
    if (!field.multiple && selected[0] && !field.required) choices.unshift({ value: "", label: t("none") });
    const pick = (rid: string) => {
        if (field.multiple) { if (rid && !selected.includes(rid)) onChange([...selected, rid]); }
        else onChange(rid || null);
    };
    return (
        <div className="space-y-2">
            {field.multiple && selected.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                    {selected.map((rid) => (
                        <button key={rid} type="button" disabled={disabled} onClick={() => onChange(selected.filter((x) => x !== rid))}
                            className="rounded-full border border-border bg-muted/40 px-2 py-0.5 text-xs hover:border-red-500/50" title={t("remove")}>
                            {titleOf(rid)} ×
                        </button>
                    ))}
                </div>
            )}
            <Combobox id={id} disabled={disabled} required={field.required}
                value={field.multiple ? "" : (selected[0] ?? "")}
                options={choices}
                placeholder={field.multiple ? t("addFrom", { name: field.target ?? "" }) : t("choose")}
                searchPlaceholder={t("searchIn", { name: field.target ?? "" })}
                onQueryChange={setQuery}
                onChange={pick} />
        </div>
    );
}

/** A searchable picker over a fixed list, with "None" first when something is chosen. */
function Pick({ id, disabled, required, value, options, onChange, placeholder, search }: {
    id?: string; disabled?: boolean; required?: boolean; value: string; options: ComboboxOption[];
    onChange: (value: string) => void; placeholder: string; search: string;
}) {
    const t = useTranslations("collections.record");
    const list = value && !required ? [{ value: "", label: t("none") }, ...options] : options;
    return <Combobox id={id} disabled={disabled} required={required} value={value} options={list} placeholder={placeholder} searchPlaceholder={search} onChange={onChange} />;
}

/**
 * Customers to pick from, plus "Add customer …" when the name is new, so a
 * deal or request for a new client is logged without leaving the form.
 */
function CustomerPick({ field, value, onChange, names, disabled, id }: Props) {
    const t = useTranslations("collections.record");
    const [added, setAdded] = useState<{ id: string; name: string }[]>([]);
    const list = [...names.customers, ...added.filter((a) => !names.customers.some((c) => c.id === a.id))];
    const current = (value as string) ?? "";
    const options = list.map((c) => ({ value: c.id, label: c.name }));
    async function create(name: string): Promise<string | null> {
        const res = await fetch("/api/customers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) { toast.error(out.error ?? t("customerFailed")); return null; }
        setAdded((a) => [...a, { id: out.customer.id, name: out.customer.name }]);
        toast.success(t("customerAdded", { name: out.customer.name }));
        return out.customer.id as string;
    }
    return <Combobox id={id} disabled={disabled} required={field.required} value={current}
        options={current && !field.required ? [{ value: "", label: t("none") }, ...options] : options}
        placeholder={t("choose")} searchPlaceholder={t("searchCustomers")}
        onCreate={create} createLabel={(name) => t("addCustomer", { name })}
        onChange={(v) => onChange(v || null)} />;
}

/** Short option lists stay a native select; longer ones get search. */
const SEARCH_FROM = 8;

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
            if ((field.options?.length ?? 0) >= SEARCH_FROM) {
                return <Pick id={id} disabled={disabled} required={field.required} value={(value as string) ?? ""} placeholder={t("choose")} search={t("searchOptions")}
                    options={field.options!.map((o) => ({ value: o.value, label: o.label }))} onChange={(v) => onChange(v || null)} />;
            }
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
            return <CustomerPick {...props} />;
        case "project":
            return <Pick id={id} disabled={disabled} required={field.required} value={(value as string) ?? ""} placeholder={t("choose")}
                search={t("searchProjects")}
                options={names.projects.map((c) => ({ value: c.id, label: c.name }))} onChange={(v) => onChange(v || null)} />;
        case "person": {
            const current = (field.multiple ? null : value) as PersonValue | null;
            return <Pick id={id} disabled={disabled} required={field.required} value={current ? `${current.type}:${current.id}` : ""} placeholder={t("choose")} search={t("searchPeople")}
                options={names.people.map((p) => ({ value: `${p.type}:${p.id}`, label: p.name, description: p.type === "agent" ? t("agent") : null }))}
                onChange={(v) => { const [type, pid] = v.split(":"); onChange(pid ? { type, id: pid } : null); }} />;
        }
        case "record":
            return <RecordPicker {...props} />;
        default:
            return <Input id={id} type={field.type === "email" ? "email" : field.type === "url" ? "url" : field.type === "phone" ? "tel" : "text"} className={base} disabled={disabled} value={(value as string) ?? ""} onChange={(e) => onChange(e.target.value)} />;
    }
}
