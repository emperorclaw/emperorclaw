"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

export type DeactivationImpactView = {
    openTasks: { count: number; names: string[] };
    automations: { count: number; names: string[] };
    objectives: { count: number; names: string[] };
    isChosenApprover: boolean;
};

export type AgentRuntimeOutcomeView =
    | { action: "none" }
    | { action: "stopped" | "started" }
    | { action: "queued"; command: "stop_agent" | "start_agent"; jobId: string; hostId: string; hostName: string; hostOnline: boolean; needsUpdate: boolean }
    | { action: "failed"; message: string };

/** The impact list: count, up to ten names, and "and N more". */
function ImpactGroup({ title, count, names }: { title: string; count: number; names: string[] }) {
    const t = useTranslations("agents.deactivate");
    if (count <= 0) return null;
    const more = count - names.length;
    return (
        <div className="space-y-1">
            <p className="text-xs font-medium text-zinc-200">{title}</p>
            {names.length > 0 && (
                <ul className="space-y-0.5 pl-4 text-xs text-zinc-400">
                    {names.map((name, index) => (
                        <li key={`${index}-${name}`} className="truncate" title={name}>{name}</li>
                    ))}
                    {more > 0 && <li className="text-zinc-500">{t("moreNames", { count: more })}</li>}
                </ul>
            )}
        </div>
    );
}

export function DeactivateAgentDialog({
    agentId,
    agentName,
    open,
    onOpenChange,
    onDeactivated,
}: {
    agentId: string;
    agentName: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onDeactivated?: (result: { agent?: Record<string, unknown>; runtime?: AgentRuntimeOutcomeView }) => void;
}) {
    const t = useTranslations("agents.deactivate");
    const tc = useTranslations("common");
    const [impact, setImpact] = useState<DeactivationImpactView | null>(null);
    const [loading, setLoading] = useState(false);
    const [impactError, setImpactError] = useState(false);
    const [reason, setReason] = useState("");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        setLoading(true);
        setImpactError(false);
        setImpact(null);
        setError(null);
        fetch(`/api/agents/${agentId}/deactivate`, { cache: "no-store" })
            .then(async (res) => {
                const body = await res.json().catch(() => ({}));
                if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : t("impactFailed"));
                if (!cancelled) setImpact(body.impact ?? null);
            })
            .catch(() => { if (!cancelled) setImpactError(true); })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [agentId, open, t]);

    const submit = async () => {
        setSaving(true);
        setError(null);
        try {
            const res = await fetch(`/api/agents/${agentId}/deactivate`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ reason: reason.trim() || undefined }),
            });
            const body = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : t("failed"));
            onDeactivated?.({ agent: body.agent, runtime: body.runtime });
            setReason("");
            onOpenChange(false);
        } catch (err) {
            setError(err instanceof Error ? err.message : t("failed"));
        } finally {
            setSaving(false);
        }
    };

    const nothing = impact
        && impact.openTasks.count === 0 && impact.automations.count === 0 && impact.objectives.count === 0 && !impact.isChosenApprover;

    return (
        <Dialog open={open} onOpenChange={(next) => { if (!saving) onOpenChange(next); }}>
            <DialogContent className="sm:max-w-lg">
                <DialogHeader>
                    <DialogTitle>{t("title", { name: agentName })}</DialogTitle>
                    <DialogDescription>{t("description")}</DialogDescription>
                </DialogHeader>
                <div className="space-y-3">
                    <div className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
                        <p className="text-xs font-semibold text-zinc-200">{t("impactTitle")}</p>
                        {loading ? (
                            <p className="mt-2 text-xs text-zinc-400">{t("loading")}</p>
                        ) : impactError ? (
                            <p className="mt-2 text-xs text-rose-300">{t("impactFailed")}</p>
                        ) : impact ? (
                            <div className="mt-2 space-y-2">
                                <ImpactGroup title={t("openTasks", { count: impact.openTasks.count })} count={impact.openTasks.count} names={impact.openTasks.names} />
                                <ImpactGroup title={t("automations", { count: impact.automations.count })} count={impact.automations.count} names={impact.automations.names} />
                                <ImpactGroup title={t("objectives", { count: impact.objectives.count })} count={impact.objectives.count} names={impact.objectives.names} />
                                {impact.isChosenApprover && <p className="text-xs text-amber-200">{t("approver")}</p>}
                                {nothing && <p className="text-xs text-zinc-400">{t("nothing")}</p>}
                            </div>
                        ) : null}
                    </div>
                    <p className="text-xs text-zinc-400">{t("kept")}</p>
                    <p className="text-xs text-zinc-400">{t("noResume")}</p>
                    <label className="block space-y-1">
                        <span className="text-xs text-zinc-400">{t("reasonLabel")}</span>
                        <textarea
                            value={reason}
                            onChange={(event) => setReason(event.target.value)}
                            maxLength={500}
                            rows={3}
                            placeholder={t("reasonPlaceholder")}
                            className="w-full rounded-lg border border-zinc-800 bg-zinc-950/80 px-3 py-2 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus-visible:ring-2 focus-visible:ring-ring"
                        />
                    </label>
                    {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
                    {saving && <p role="status" className="text-xs text-zinc-300">{t("stopping")}</p>}
                </div>
                <DialogFooter>
                    <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>{tc("cancel")}</Button>
                    <Button type="button" variant="destructive" onClick={() => void submit()} disabled={saving}>
                        {saving ? t("deactivating") : t("confirm")}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
