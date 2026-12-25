"use client";

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { IconAlertTriangle, IconClock, IconPackage, IconReceipt } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, WIDE_DIALOG } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type Money = { amount: number; currency: string };
type Item = {
    recordId: string; kind: "deliverable" | "hours" | "expense"; label: string; date: string | null;
    quantity: number; unit: "item" | "hour"; unitPrice: Money | null; amount: Money | null; problem: string | null;
};
type Preview = { customer: { id: string; name: string }; currency: string; items: Item[]; total: Money; notInstalled: string[] };

const KIND_ICON = { deliverable: IconPackage, hours: IconClock, expense: IconReceipt } as const;

function formatMoney(m: Money, locale?: string) {
    try { return new Intl.NumberFormat(locale, { style: "currency", currency: m.currency }).format(m.amount); } catch { return `${m.currency} ${m.amount.toFixed(2)}`; }
}

/**
 * Bill a client: pick a customer, see everything Emperor knows is billable
 * and not invoiced yet (accepted deliverables, approved billable hours,
 * rebillable expenses), untick what should wait, and create one draft
 * invoice. The draft then needs a person's approval before an agent issues it.
 */
export function BillClientDialog({ customers, onClose, onCreated }: {
    customers: { id: string; name: string }[];
    onClose: () => void;
    onCreated: (invoiceId: string) => void;
}) {
    const t = useTranslations("collections.billing");
    const [customerId, setCustomerId] = useState("");
    const [preview, setPreview] = useState<Preview | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [chosen, setChosen] = useState<Set<string>>(new Set());
    const [dueDays, setDueDays] = useState(30);
    const [note, setNote] = useState("");
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        if (!customerId) return;
        const ctrl = new AbortController();
        setLoading(true); setError(null); setPreview(null);
        fetch(`/api/client-billing?customer=${encodeURIComponent(customerId)}`, { signal: ctrl.signal })
            .then(async (res) => {
                const body = await res.json().catch(() => ({}));
                if (!res.ok) { setError(body.error ?? t("loadFailed")); return; }
                setPreview(body as Preview);
                setChosen(new Set((body as Preview).items.filter((i) => !i.problem).map((i) => i.recordId)));
            })
            .catch(() => { if (!ctrl.signal.aborted) setError(t("loadFailed")); })
            .finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
        return () => ctrl.abort();
    }, [customerId, t]);

    const total = useMemo(() => {
        if (!preview) return null;
        const amount = preview.items.filter((i) => chosen.has(i.recordId) && i.amount).reduce((n, i) => n + i.amount!.amount, 0);
        return { amount: Math.round(amount * 100) / 100, currency: preview.currency };
    }, [preview, chosen]);

    async function create() {
        if (!preview || !chosen.size) return;
        setBusy(true);
        try {
            const res = await fetch("/api/client-billing", {
                method: "POST", headers: { "content-type": "application/json" },
                body: JSON.stringify({ customerId: preview.customer.id, recordIds: [...chosen], dueDays, note: note.trim() || undefined }),
            });
            const body = await res.json().catch(() => ({}));
            if (!res.ok) { toast.error(body.error ?? t("failed")); return; }
            toast.success(t("created"));
            onCreated(body.invoiceId as string);
        } finally {
            setBusy(false);
        }
    }

    const toggle = (id: string) => setChosen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
            <DialogContent className={WIDE_DIALOG}>
                <DialogHeader>
                    <DialogTitle>{t("title")}</DialogTitle>
                    <DialogDescription>{t("description")}</DialogDescription>
                </DialogHeader>
                <div className="space-y-4">
                    <label className="block space-y-1.5 text-sm">
                        <span className="font-medium">{t("customer")}</span>
                        <Combobox value={customerId} onChange={setCustomerId} placeholder={t("chooseCustomer")} searchPlaceholder={t("searchCustomers")}
                            options={customers.map((c) => ({ value: c.id, label: c.name }))} />
                    </label>

                    {loading && <p className="text-sm text-muted-foreground">{t("loading")}</p>}
                    {error && <p className="text-sm text-red-400">{error}</p>}

                    {preview && (
                        preview.items.length === 0 ? (
                            <div className="rounded-xl border border-border p-4 text-sm text-muted-foreground">
                                <p className="font-medium text-foreground">{t("nothing", { name: preview.customer.name })}</p>
                                <p className="mt-1">{t("nothingHint")}</p>
                            </div>
                        ) : (
                            <ul className="max-h-[45vh] divide-y divide-border overflow-y-auto rounded-xl border border-border">
                                {preview.items.map((i) => {
                                    const Icon = KIND_ICON[i.kind];
                                    return (
                                        <li key={i.recordId}>
                                            <label className={cn("flex items-start gap-3 px-3 py-2.5 text-sm", i.problem ? "opacity-70" : "cursor-pointer hover:bg-muted/50")}>
                                                <input type="checkbox" className="mt-0.5 size-4" disabled={Boolean(i.problem)} checked={chosen.has(i.recordId)} onChange={() => toggle(i.recordId)} />
                                                <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                                                <span className="min-w-0 flex-1">
                                                    <span className="block truncate">{i.label}</span>
                                                    <span className="block text-xs text-muted-foreground">
                                                        {t(`kind.${i.kind}`)}{i.date ? ` · ${i.date}` : ""}
                                                        {i.kind === "hours" && i.unitPrice ? ` · ${i.quantity} h × ${formatMoney(i.unitPrice)}` : ""}
                                                    </span>
                                                    {i.problem && <span className="mt-0.5 flex items-center gap-1 text-xs text-amber-300"><IconAlertTriangle className="size-3.5" aria-hidden />{i.problem}</span>}
                                                </span>
                                                <span className="shrink-0 tabular-nums">{i.amount ? formatMoney(i.amount) : "—"}</span>
                                            </label>
                                        </li>
                                    );
                                })}
                            </ul>
                        )
                    )}

                    {preview && preview.notInstalled.length > 0 && (
                        <p className="text-xs text-muted-foreground">{t("notInstalled", { list: preview.notInstalled.join(", ") })}</p>
                    )}

                    {preview && preview.items.length > 0 && (
                        <div className="grid gap-3 sm:grid-cols-[8rem_1fr]">
                            <label className="space-y-1.5 text-sm">
                                <span className="font-medium">{t("dueDays")}</span>
                                <Input type="number" min={0} max={365} value={dueDays} onChange={(e) => setDueDays(Math.max(0, Math.min(365, Number(e.target.value) || 0)))} />
                            </label>
                            <label className="space-y-1.5 text-sm">
                                <span className="font-medium">{t("note")}</span>
                                <Input value={note} maxLength={2000} placeholder={t("notePlaceholder")} onChange={(e) => setNote(e.target.value)} />
                            </label>
                        </div>
                    )}
                </div>
                <DialogFooter className="items-center gap-3 sm:justify-between">
                    <span className="text-sm text-muted-foreground">
                        {total && chosen.size > 0 ? t("total", { count: chosen.size, total: formatMoney(total) }) : t("nextStep")}
                    </span>
                    <span className="flex gap-2">
                        <Button variant="outline" onClick={onClose}>{t("cancel")}</Button>
                        <Button disabled={!preview || chosen.size === 0 || busy} onClick={create}>{busy ? t("creating") : t("create")}</Button>
                    </span>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
