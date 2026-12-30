"use client";

import { useState } from "react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { ModelSearchSelect, type ModelOption, type ModelSelection } from "@/components/model-search-select";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { isPaused } from "@/lib/agent-operating-state";

type AgentRow = {
    id: string; name: string; role: string | null;
    llmProvider: string | null; llmModel: string | null;
    status: string | null; monthlyBudgetCents: number | null;
    monthlyTokenUsage: number | null; monthlyCostCents: number | null;
    budgetStatus: string | null;
    operatingState?: string | null;
};
type PricingRow = {
    id: string; provider: string; model: string; label: string;
    inputPricePer1k: number; outputPricePer1k: number; active: boolean;
};

/* ============ INLINE CELLS ============ */

async function patchAgent(agentId: string, patch: Record<string, unknown>, failed: string) {
    const response = await fetch(`/api/agents/${agentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || failed);
    return body.agent as AgentRow;
}

function BudgetCell({ agentId, value, updateAgent, canEdit }: { agentId: string; value: number; updateAgent: (id: string, p: Partial<AgentRow>) => void; canEdit: boolean }) {
    const t = useTranslations("budget");
    const [editing, setEditing] = useState(false);
    const [input, setInput] = useState(value > 0 ? String(value / 100) : "");
    const [saving, setSaving] = useState(false);
    const save = async () => {
        setSaving(true);
        try {
            const parsed = Number.parseFloat(input);
            const cents = input && Number.isFinite(parsed) ? Math.round(parsed * 100) : 0;
            const updated = await patchAgent(agentId, { monthlyBudgetCents: cents, budgetStatus: "active" }, t("agentSaveFailed"));
            updateAgent(agentId, updated);
            setEditing(false);
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t("budgetSaveFailed"));
        } finally {
            setSaving(false);
        }
    };
    if (!canEdit) return <span className="text-foreground/70 font-mono text-xs">{value > 0 ? `$${(value / 100).toFixed(2)}` : <span className="text-muted-foreground">∞</span>}</span>;
    if (!editing) return <button onClick={() => setEditing(true)} className="text-foreground/70 font-mono text-xs hover:text-primary">{value > 0 ? `$${(value / 100).toFixed(2)}` : <span className="text-muted-foreground">∞</span>}</button>;
    return (
        <span className="inline-flex items-center gap-1">
            <span className="text-muted-foreground text-xs">$</span>
            <input type="number" min="0" step="0.01" autoFocus className="w-16 bg-muted border border-border rounded px-1.5 py-0.5 text-xs text-foreground outline-none focus:border-primary"
                value={input} onChange={e => setInput(e.target.value)} onKeyDown={e => { if (e.key === "Enter") save(); if (e.key === "Escape") setEditing(false); }} />
            <button onClick={() => void save()} disabled={saving} className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50">{saving ? "…" : "✓"}</button>
            <button onClick={() => setEditing(false)} className="text-[10px] px-1.5 py-0.5 rounded bg-muted hover:bg-accent text-foreground">✕</button>
        </span>
    );
}

function ModelCell({ agent, options, updateAgent, canEdit }: { agent: AgentRow; options: ModelOption[]; updateAgent: (id: string, p: Partial<AgentRow>) => void; canEdit: boolean }) {
    const t = useTranslations("budget");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const select = async (selection: ModelSelection) => {
        setSaving(true);
        setError(null);
        try {
            const updated = await patchAgent(agent.id, {
                llmProvider: selection.provider,
                llmModel: selection.model,
            }, t("agentSaveFailed"));
            updateAgent(agent.id, updated);
        } catch (saveError) {
            const message = saveError instanceof Error ? saveError.message : t("modelSaveFailed");
            setError(message);
            toast.error(message);
        } finally {
            setSaving(false);
        }
    };

    return (
        <DisabledReason reason={canEdit ? null : t("modelOwnersOnly")} className="block">
            <ModelSearchSelect
                options={options}
                value={agent.llmModel || ""}
                provider={agent.llmProvider || ""}
                onChange={select}
                saving={saving}
                disabled={saving || !canEdit}
                error={error}
                compact
            />
        </DisabledReason>
    );
}

/* ============ MAIN ============ */

/** Per-agent budgets and models. Model prices are edited in Settings → Model prices. */
export function BudgetClient({ initialAgents, initialPricing, initialWeeklyCost, canEdit = true }: {
    initialAgents: AgentRow[]; initialPricing: PricingRow[]; initialWeeklyCost: number;
    /** member and up: budgets, models, reactivation (viewers only read). */
    canEdit?: boolean;
}) {
    const t = useTranslations("budget");
    const [agents, setAgents] = useState(initialAgents);
    const pricing = initialPricing;

    // Single source of truth for ALL inline edits
    const updateAgent = (id: string, patch: Partial<AgentRow>) => {
        setAgents(prev => prev.map(a => a.id === id ? { ...a, ...patch } : a));
    };

    // Live totals from current state
    const totalCostCents = agents.reduce((s, a) => s + (a.monthlyCostCents ?? 0), 0);
    const totalTokens = agents.reduce((s, a) => s + (a.monthlyTokenUsage ?? 0), 0);
    const totalBudgetCents = agents.reduce((s, a) => s + (a.monthlyBudgetCents ?? 0), 0);
    const capped = agents.filter(a => (a.monthlyBudgetCents ?? 0) > 0).length;
    const paused = agents.filter(a => a.budgetStatus === "paused").length;
    const warned = agents.filter(a => a.budgetStatus === "warning").length;

    const models: ModelOption[] = pricing.map(p => ({
        model: p.model, label: p.label, provider: p.provider,
        inputPricePer1k: p.inputPricePer1k, outputPricePer1k: p.outputPricePer1k,
        active: p.active,
    }));

    const reactivateAgent = async (agent: AgentRow) => {
        try {
            const updated = await patchAgent(agent.id, { budgetStatus: "active" }, t("agentSaveFailed"));
            updateAgent(agent.id, updated);
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t("reactivateFailed"));
        }
    };

    return (
        <div className="space-y-5">
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <div className="emperor-panel rounded-2xl p-4 sm:p-5"><div className="text-xs text-zinc-500 uppercase tracking-wider mb-1">{t("stats.monthlySpend")}</div><div className="text-xl font-bold text-zinc-100 sm:text-2xl">${(totalCostCents / 100).toFixed(2)}</div><div className="text-xs text-zinc-500 mt-1">{t("stats.kTokens", { count: (totalTokens / 1000).toFixed(0) })}</div></div>
                <div className="emperor-panel rounded-2xl p-4 sm:p-5"><div className="text-xs text-zinc-500 uppercase tracking-wider mb-1">{t("stats.budget")}</div><div className="text-xl font-bold text-zinc-100 sm:text-2xl">{totalBudgetCents > 0 ? `$${(totalBudgetCents / 100).toFixed(0)}` : t("stats.unlimited")}</div><div className="text-xs text-zinc-500 mt-1">{t("stats.capped", { count: capped })}</div></div>
                <div className="emperor-panel rounded-2xl p-4 sm:p-5"><div className="text-xs text-zinc-500 uppercase tracking-wider mb-1">{t("stats.weeklySpend")}</div><div className="text-xl font-bold text-zinc-100 sm:text-2xl">${(initialWeeklyCost / 100).toFixed(2)}</div><div className="text-xs text-zinc-500 mt-1">{t("stats.last7Days")}</div></div>
                <div className="emperor-panel rounded-2xl p-4 sm:p-5"><div className="text-xs text-zinc-500 uppercase tracking-wider mb-1">{t("stats.alerts")}</div><div className={cn("text-xl font-bold sm:text-2xl", paused > 0 ? "text-rose-400" : "text-zinc-100")}>{t("stats.paused", { count: paused })}</div><div className="text-xs text-zinc-500 mt-1">{t("stats.warning", { count: warned })}</div></div>
            </div>

            <div className="emperor-panel rounded-2xl overflow-hidden">
                <div className="px-5 py-3 border-b border-zinc-800/80 flex items-center justify-between"><h2 className="text-sm font-semibold text-zinc-200">{t("agentBudgets")}</h2><span className="text-xs text-zinc-500">{t("agentCount", { count: agents.length })}</span></div>
                <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b border-zinc-800 text-xs text-zinc-500 uppercase tracking-wider"><th className="sticky left-0 z-10 bg-zinc-950 text-left px-5 py-3 font-medium">{t("columns.agent")}</th><th className="text-left px-5 py-3 font-medium">{t("columns.model")}</th><th className="text-right px-5 py-3 font-medium">{t("columns.tokens")}</th><th className="text-right px-5 py-3 font-medium">{t("columns.cost")}</th><th className="text-right px-5 py-3 font-medium">{t("columns.limit")}</th><th className="text-right px-5 py-3 font-medium">{t("columns.status")}</th></tr></thead>
                    <tbody className="divide-y divide-zinc-800/50">
                        {agents.map(a => {
                            const b = a.monthlyBudgetCents ?? 0, c = a.monthlyCostCents ?? 0, tokens = a.monthlyTokenUsage ?? 0;
                            const pct = b > 0 ? Math.min(100, (c / b) * 100) : 0;
                            return (<tr key={a.id} className="hover:bg-zinc-900/50 transition-colors">
                                <td className="sticky left-0 bg-zinc-950 px-5 py-3"><Link href={`/agents?agent=${a.id}`} className="text-zinc-200 hover:text-cyan-300 font-medium">{a.name}</Link><div className="text-xs text-zinc-500">{a.role}</div></td>
                                <td className="px-5 py-3"><ModelCell agent={a} options={models} updateAgent={updateAgent} canEdit={canEdit} /></td>
                                <td className="px-5 py-3 text-right font-mono text-xs text-zinc-400">{tokens > 0 ? `${(tokens / 1000).toFixed(1)}K` : "—"}</td>
                                <td className="px-5 py-3 text-right"><span className="flex items-center justify-end gap-2">{b > 0 && <div className="w-16 h-1.5 rounded-full bg-zinc-800 overflow-hidden"><div className={cn("h-full rounded-full", a.budgetStatus === "paused" ? "bg-rose-500" : a.budgetStatus === "warning" ? "bg-amber-500" : "bg-emerald-500")} style={{ width: `${pct}%` }} /></div>}<span className="text-zinc-200 font-mono text-xs">${(c / 100).toFixed(2)}</span></span></td>
                                <td className="px-5 py-3 text-right"><BudgetCell agentId={a.id} value={b} updateAgent={updateAgent} canEdit={canEdit} /></td>
                                <td className="px-5 py-3 text-right">{isPaused(a) ? <span className="text-zinc-200 text-xs font-medium bg-zinc-700/40 px-2 py-0.5 rounded" title={t("pausedByPersonTitle")}>⏸ {t("pausedBadge")}</span> : b <= 0 ? <span className="text-zinc-500 text-xs">—</span> : a.budgetStatus === "paused" ? !canEdit ? <span className="text-rose-400 text-xs font-medium bg-rose-500/10 px-2 py-0.5 rounded">⏸ {t("pausedBadge")}</span> : <button onClick={() => void reactivateAgent(a)} className="text-rose-400 text-xs font-medium bg-rose-500/10 px-2 py-0.5 rounded hover:bg-rose-500/20 cursor-pointer" title={t("exhaustedTitle")}>⏸ {t("pausedBadge")}</button> : a.budgetStatus === "warning" ? !canEdit ? <span className="text-amber-400 text-xs font-medium bg-amber-500/10 px-2 py-0.5 rounded">⚠ {Math.round(pct)}%</span> : <button onClick={() => void reactivateAgent(a)} className="text-amber-400 text-xs font-medium bg-amber-500/10 px-2 py-0.5 rounded hover:bg-amber-500/20 cursor-pointer" title={t("nearingTitle")}>⚠ {Math.round(pct)}%</button> : <span className="text-emerald-400 text-xs font-medium bg-emerald-500/10 px-2 py-0.5 rounded">{Math.round(pct)}%</span>}</td>
                            </tr>);
                        })}
                    </tbody></table></div>
                {agents.length === 0 && <div className="p-8 text-center text-sm text-zinc-500">{t("noAgents")}</div>}
            </div>
        </div>
    );
}
