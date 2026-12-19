"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { IconDatabase } from "@tabler/icons-react";
import type { CustomerRecordGroup } from "@/lib/records";
import { OptionBadge } from "./field-value";

/**
 * A customer's deals, invoices, requests, contracts… from Collections, so the
 * customer page shows the whole client. Renders nothing while the
 * Collections module is off or the customer has no records.
 */
export function CustomerRecordsSection({ customerId, className }: { customerId: string; className?: string }) {
    const t = useTranslations("customers.records");
    const [groups, setGroups] = useState<CustomerRecordGroup[] | null>(null);
    useEffect(() => {
        let alive = true;
        fetch(`/api/customers/${encodeURIComponent(customerId)}/records`).then(async (res) => {
            if (!alive) return;
            setGroups(res.ok ? ((await res.json()) as { groups: CustomerRecordGroup[] }).groups : []);
        }).catch(() => { if (alive) setGroups([]); });
        return () => { alive = false; };
    }, [customerId]);
    if (!groups || groups.length === 0) return null;
    return (
        <section aria-labelledby={`customer-records-${customerId}`} className={className}>
            <h3 id={`customer-records-${customerId}`} className="mb-2 flex items-center gap-1.5 text-sm font-medium text-foreground">
                <IconDatabase className="h-4 w-4 text-muted-foreground" aria-hidden />{t("title")}
            </h3>
            <div className="space-y-3">
                {groups.map((g) => (
                    <div key={g.key} className="overflow-hidden rounded-xl border border-border bg-card">
                        <div className="flex items-baseline justify-between gap-2 border-b border-border px-3 py-2">
                            <span className="text-xs font-medium text-muted-foreground">{g.name}</span>
                            <span className="text-xs tabular-nums text-muted-foreground">{t("count", { count: g.total })}</span>
                        </div>
                        <ul className="divide-y divide-border">
                            {g.records.map((r) => (
                                <li key={r.id}>
                                    <Link href={`/collections/${encodeURIComponent(g.key)}?record=${encodeURIComponent(r.id)}`} className="flex items-center justify-between gap-3 px-3 py-2 text-sm hover:bg-muted/50">
                                        <span className="truncate">{r.title || t("untitled")}</span>
                                        {r.stage && <OptionBadge option={{ value: r.stage.label, label: r.stage.label, color: r.stage.color ?? undefined }} value={r.stage.label} />}
                                    </Link>
                                </li>
                            ))}
                        </ul>
                    </div>
                ))}
            </div>
        </section>
    );
}
