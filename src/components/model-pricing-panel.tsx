"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/utils";
import { Select } from "@/components/ui/select";
import { providerName } from "@/lib/provider-name";

/** Providers offered when adding a price (brand names: never translated). */
const PRICING_PROVIDERS = [["openai", "OpenAI"], ["anthropic", "Anthropic"], ["google", "Google"], ["deepseek", "DeepSeek"], ["grok", "Grok"], ["openrouter", "OpenRouter"], ["copilot", "GitHub Copilot"]] as const;
/** Input hints for a model id and a price (technical, never translated). */
const MODEL_ID_HINT = "model-id";
const PRICE_HINT = "0.00";

type PricingRow = {
    id: string; provider: string; model: string; label: string;
    inputPricePer1k: number; outputPricePer1k: number; active: boolean;
};

async function savePricing(patch: {
    provider: string;
    model: string;
    label: string;
    inputPricePer1k: number;
    outputPricePer1k: number;
    active?: boolean;
}, failed: string) {
    const response = await fetch("/api/ui/pricing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || failed);
}

function PricingRow({ p, onSaved, canEdit }: { p: PricingRow; onSaved: () => void; canEdit: boolean }) {
    const t = useTranslations("budget");
    const [editing, setEditing] = useState(false);
    const [inP, setInP] = useState(String(p.inputPricePer1k / 100));
    const [outP, setOutP] = useState(String(p.outputPricePer1k / 100));
    const [saving, setSaving] = useState(false);
    const save = async () => {
        setSaving(true);
        try {
            await savePricing({ provider: p.provider, model: p.model, label: p.label, inputPricePer1k: Math.round(parseFloat(inP) * 100), outputPricePer1k: Math.round(parseFloat(outP) * 100) }, t("pricingSaveFailed"));
            setEditing(false);
            onSaved();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t("pricingSaveFailed"));
        } finally {
            setSaving(false);
        }
    };
    const toggle = async () => {
        try {
            await savePricing({ provider: p.provider, model: p.model, label: p.label, inputPricePer1k: p.inputPricePer1k, outputPricePer1k: p.outputPricePer1k, active: !p.active }, t("pricingSaveFailed"));
            onSaved();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t("availabilityFailed"));
        }
    };
    if (!canEdit) return (
        <tr className={cn("text-xs", !p.active && "opacity-40")}>
            <td className="sticky left-0 bg-zinc-950 px-5 py-1.5 text-muted-foreground">{providerName(p.provider)}</td>
            <td className="px-5 py-1.5 text-foreground font-mono">{p.model}</td>
            <td className="px-5 py-1.5 text-right text-muted-foreground font-mono">${(p.inputPricePer1k / 100).toFixed(2)}</td>
            <td className="px-5 py-1.5 text-right text-muted-foreground font-mono">${(p.outputPricePer1k / 100).toFixed(2)}</td>
            <td className="px-3 py-1.5 text-center text-[10px] text-muted-foreground">{p.active ? "✓" : "—"}</td>
        </tr>
    );
    if (!editing) return (
        <tr className={cn("text-xs group hover:bg-accent/50", !p.active && "opacity-40")}>
            <td className="sticky left-0 bg-zinc-950 px-5 py-1.5 text-muted-foreground">{providerName(p.provider)}</td>
            <td className="px-5 py-1.5 text-foreground font-mono">{p.model}</td>
            <td className="px-5 py-1.5 text-right text-muted-foreground font-mono"><button onClick={() => setEditing(true)} className="hover:text-primary">${(p.inputPricePer1k / 100).toFixed(2)}</button></td>
            <td className="px-5 py-1.5 text-right text-muted-foreground font-mono"><button onClick={() => setEditing(true)} className="hover:text-primary">${(p.outputPricePer1k / 100).toFixed(2)}</button></td>
            <td className="px-3 py-1.5 text-center"><button onClick={toggle} className="text-[10px] text-muted-foreground hover:text-emerald-400" title={p.active ? t("disable") : t("enable")}>{p.active ? "✓" : "—"}</button></td>
        </tr>
    );
    return (
        <tr className="text-xs bg-primary/5">
            <td className="sticky left-0 bg-zinc-950 px-5 py-1.5 text-muted-foreground">{providerName(p.provider)}</td>
            <td className="px-5 py-1.5 text-foreground font-mono">{p.model}</td>
            <td className="px-5 py-1.5 text-right"><input type="number" step="0.01" min="0" autoFocus className="w-16 bg-muted border border-border rounded px-1 py-0.5 text-[10px] text-foreground text-right outline-none focus:border-primary" value={inP} onChange={e => setInP(e.target.value)} onKeyDown={e => { if (e.key === "Enter") save(); if (e.key === "Escape") setEditing(false); }} /></td>
            <td className="px-5 py-1.5 text-right"><span className="inline-flex items-center gap-1"><input type="number" step="0.01" min="0" className="w-16 bg-muted border border-border rounded px-1 py-0.5 text-[10px] text-foreground text-right outline-none focus:border-primary" value={outP} onChange={e => setOutP(e.target.value)} onKeyDown={e => { if (e.key === "Enter") save(); if (e.key === "Escape") setEditing(false); }} /><button onClick={save} disabled={saving} className="text-[10px] px-1 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white">✓</button><button onClick={() => setEditing(false)} className="text-[10px] px-1 py-0.5 rounded bg-muted hover:bg-accent text-foreground">✕</button></span></td>
            <td className="px-3" />
        </tr>
    );
}

function AddModelRow({ onSaved }: { onSaved: () => void }) {
    const t = useTranslations("budget");
    const [open, setOpen] = useState(false);
    const [prov, setProv] = useState("openai");
    const [model, setModel] = useState("");
    const [label, setLabel] = useState("");
    const [inP, setInP] = useState("");
    const [outP, setOutP] = useState("");
    const [saving, setSaving] = useState(false);
    const save = async () => {
        if (!model || !label) return;
        setSaving(true);
        try {
            await savePricing({ provider: prov, model, label, inputPricePer1k: Math.round(parseFloat(inP || "0") * 100), outputPricePer1k: Math.round(parseFloat(outP || "0") * 100) }, t("pricingSaveFailed"));
            setOpen(false);
            setModel("");
            setLabel("");
            setInP("");
            setOutP("");
            onSaved();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t("pricingAddFailed"));
        } finally {
            setSaving(false);
        }
    };
    if (!open) return (<tr className="text-xs"><td colSpan={5} className="px-5 py-2"><button onClick={() => setOpen(true)} className="text-zinc-500 hover:text-cyan-300 text-xs">{t("addPricing")}</button></td></tr>);
    return (
        <tr className="text-xs bg-emerald-500/5">
            <td className="px-3 py-1.5"><Select value={prov} onChange={e => setProv(e.target.value)} className="bg-zinc-800 border border-zinc-700 rounded px-1.5 py-1 text-[10px] text-zinc-100 outline-none focus:border-cyan-400">{PRICING_PROVIDERS.map(([value, name]) => <option key={value} value={value}>{name}</option>)}</Select></td>
            <td className="px-3 py-1.5"><input type="text" placeholder={MODEL_ID_HINT} value={model} onChange={e => setModel(e.target.value)} className="w-28 bg-zinc-800 border border-zinc-700 rounded px-1.5 py-1 text-[10px] text-zinc-100 outline-none focus:border-cyan-400 placeholder:text-zinc-600" /></td>
            <td className="px-3 py-1.5"><input type="text" placeholder={t("labelPlaceholder")} value={label} onChange={e => setLabel(e.target.value)} className="w-16 bg-zinc-800 border border-zinc-700 rounded px-1.5 py-1 text-[10px] text-zinc-100 outline-none focus:border-cyan-400 placeholder:text-zinc-600" /></td>
            <td className="px-3 py-1.5"><input type="number" step="0.01" min="0" placeholder={PRICE_HINT} value={inP} onChange={e => setInP(e.target.value)} className="w-16 bg-zinc-800 border border-zinc-700 rounded px-1.5 py-1 text-[10px] text-zinc-100 text-right outline-none focus:border-cyan-400 placeholder:text-zinc-600" /></td>
            <td className="px-3 py-1.5"><span className="inline-flex items-center gap-1"><input type="number" step="0.01" min="0" placeholder={PRICE_HINT} value={outP} onChange={e => setOutP(e.target.value)} className="w-16 bg-zinc-800 border border-zinc-700 rounded px-1.5 py-1 text-[10px] text-zinc-100 text-right outline-none focus:border-cyan-400 placeholder:text-zinc-600" /><button onClick={save} disabled={saving} className="text-[10px] px-1.5 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white">✓</button><button onClick={() => setOpen(false)} className="text-[10px] px-1.5 py-1 rounded bg-zinc-700 hover:bg-zinc-600 text-white">✕</button></span></td>
        </tr>
    );
}

/** What each model costs per 1K tokens: agents' spend and budgets are computed from it. Owners and admins edit it. */
export function ModelPricingPanel({ canEdit }: { canEdit: boolean }) {
    const t = useTranslations("budget");
    const [pricing, setPricing] = useState<PricingRow[] | null>(null);
    const [key, setKey] = useState(0);
    const refreshPricing = () => setKey(k => k + 1);
    useEffect(() => {
        fetch("/api/ui/pricing").then(r => r.json()).then(d => { if (d.pricing) setPricing(d.pricing); }).catch(() => {});
    }, [key]);
    const canEditPricing = canEdit;
    return (
            <div className="emperor-panel rounded-2xl overflow-hidden">
                <div className="px-5 py-3 border-b border-zinc-800/80"><h2 className="text-sm font-semibold text-zinc-200">{t("pricingTitle")}</h2><p className="text-xs text-zinc-500 mt-0.5">{canEditPricing ? t("pricingEditHint") : t("pricingReadHint")}</p></div>
                <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b border-zinc-800 text-xs text-zinc-500 uppercase tracking-wider"><th className="sticky left-0 z-10 bg-zinc-950 text-left px-5 py-2 font-medium">{t("pricingColumns.provider")}</th><th className="text-left px-5 py-2 font-medium">{t("pricingColumns.modelId")}</th><th className="text-right px-5 py-2 font-medium">{t("pricingColumns.input")}</th><th className="text-right px-5 py-2 font-medium">{t("pricingColumns.output")}</th><th className="text-center px-3 py-2 font-medium w-8">{t("pricingColumns.on")}</th></tr></thead>
                    <tbody className="divide-y divide-zinc-800/50">
                        {(pricing ?? []).filter(p => p.active).map(p => <PricingRow key={p.id} p={p} onSaved={refreshPricing} canEdit={canEditPricing} />)}
                        {(pricing ?? []).filter(p => !p.active).map(p => <PricingRow key={p.id} p={p} onSaved={refreshPricing} canEdit={canEditPricing} />)}
                        {canEditPricing && <AddModelRow onSaved={refreshPricing} />}
                    </tbody></table></div>
            </div>
    );
}
