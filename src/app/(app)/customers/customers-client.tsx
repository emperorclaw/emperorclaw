"use client";
/* eslint-disable @typescript-eslint/no-explicit-any */

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { IconArchiveOff, IconBox, IconBuilding, IconDeviceFloppy, IconLock, IconPlus, IconSearch, IconSettings, IconStack2 } from "@tabler/icons-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/ui/empty-state";
import { cn } from "@/lib/utils";
import { areaPageHref } from "@/lib/area-links";
import { AreaSettingsDialog } from "./area-settings-dialog";
import { EntityContextMenu, MENU_ICONS, ProjectContextMenu } from "@/components/entity-context-menu";
import { splitProjectTitle } from "@/lib/project-title";
import { ScopeViewsSection } from "@/components/views/scope-views-section";
import { CustomerRecordsSection } from "@/components/collections/customer-records-section";
import { ResourceAccessButton } from "@/components/access/resource-access-dialog";

type CustomerSummary = any;

const ATTENTION_KINDS = ["approval", "blocked", "incident", "review"] as const;
const PROJECT_STATUSES = ["active", "paused", "completed", "killed"] as const;
const ATTENTION_STYLE: Record<string, string> = {
    approval: "bg-amber-500/15 text-amber-200",
    blocked: "bg-rose-500/15 text-rose-200",
    incident: "bg-rose-500/15 text-rose-200",
    review: "bg-cyan-500/15 text-cyan-200",
};

type TypeOption = { key: string; name: string; named: boolean };

export default function CustomersClient({ kind, initialData: customerData, showArchived, canAdmin, canAdd, canEdit, types }: {
    kind: string; initialData: CustomerSummary[]; showArchived: boolean; canAdmin: boolean; canAdd: boolean; canEdit: boolean; types: TypeOption[];
}) {
    const t = useTranslations(kind === "product" ? "products" : "customers");
    const linked = useSearchParams().get("open");
    const tStatus = useTranslations("projects.statuses");
    const attentionLabel = (kind: string) => {
        const known = ATTENTION_KINDS.find((k) => k === kind);
        return known ? t(`attention.kinds.${known}`) : kind;
    };
    const statusLabel = (status: string) => {
        const known = PROJECT_STATUSES.find((s) => s === status);
        return known ? tStatus(known) : status;
    };
    const router = useRouter();
    const [isAddClientOpen, setIsAddClientOpen] = useState(false);
    const [newClientName, setNewClientName] = useState("");
    const [newClientNotes, setNewClientNotes] = useState("");
    const [sending, setSending] = useState(false);
    const [editing, setEditing] = useState(false);
    const [localNotes, setLocalNotes] = useState<Record<string, string>>({});
    const [query, setQuery] = useState("");
    const [selectedId, setSelectedId] = useState(linked ?? customerData[0]?.id ?? "");
    // Search and links open one by its id, also while this page is already on screen.
    const [seenLink, setSeenLink] = useState(linked);
    if (linked !== seenLink) { setSeenLink(linked); if (linked) setSelectedId(linked); }
    const tMenu = useTranslations("contextMenu");

    const filteredCustomers = useMemo(() => {
        const normalized = query.trim().toLowerCase();
        if (!normalized) return customerData;
        return customerData.filter((customer) => `${customer.name} ${customer.about || ""}`.toLowerCase().includes(normalized));
    }, [customerData, query]);
    const selectedCustomer = customerData.find((customer) => customer.id === selectedId) || filteredCustomers[0] || customerData[0] || null;

    const handleCreateCustomer = async () => {
        if (!newClientName.trim() || sending) return;
        setSending(true);
        try {
            const res = await fetch("/api/customers", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ kind, name: newClientName, about: newClientNotes }),
            });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) { toast.error(out.error || t("createFailed")); return; }
            if (out.customer?.id) setSelectedId(out.customer.id);
            setNewClientName("");
            setNewClientNotes("");
            setIsAddClientOpen(false);
            toast.success(t("created"));
            router.refresh();
        } catch (error) {
            console.error("Failed to create customer", error);
            toast.error(t("createFailed"));
        } finally {
            setSending(false);
        }
    };

    const handleSaveNotes = async (customerId: string) => {
        const notes = localNotes[customerId];
        if (notes === undefined || sending) return;
        setSending(true);
        try {
            const res = await fetch(`/api/customers/${customerId}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ about: notes }),
            });
            if (!res.ok) throw new Error("Failed to save the About text");
            setLocalNotes((prev) => { const next = { ...prev }; delete next[customerId]; return next; });
            toast.success(t("notesSaved"));
            router.refresh();
        } catch (error) {
            console.error("Failed to save customer notes", error);
            toast.error(t("notesFailed"));
        } finally {
            setSending(false);
        }
    };

    const restore = async (customerId: string) => {
        setSending(true);
        try {
            const res = await fetch(`/api/customers/${customerId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ archived: false }) });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) { toast.error(out.error || t("changeFailed")); return; }
            toast.success(t("restored"));
            router.push(`${areaPageHref(kind)}?open=${customerId}`);
            router.refresh();
        } finally {
            setSending(false);
        }
    };

    const totals = customerData.reduce(
        (acc, customer) => {
            acc.projects += customer.projectCount || 0;
            acc.tasks += customer.taskCount || 0;
            acc.blocked += customer.blockedCount || 0;
            acc.approvals += customer.pendingApprovalCount || 0;
            acc.incidents += customer.incidentCount || 0;
            return acc;
        },
        { projects: 0, tasks: 0, blocked: 0, approvals: 0, incidents: 0 },
    );

    return (
        <div className="mx-auto max-w-[1800px] space-y-6">
            <PageHeader
                eyebrow={t("eyebrow")}
                title={showArchived ? t("archivedTitle") : t("title")}
                description={t("description")}
                actions={showArchived || !canAdd ? undefined :
                    <Dialog open={isAddClientOpen} onOpenChange={setIsAddClientOpen}>
                        <DialogTrigger asChild>
                            <Button><IconPlus className="h-4 w-4" aria-hidden="true" />{t("add")}</Button>
                        </DialogTrigger>
                        <DialogContent className="border-zinc-800 bg-zinc-950 text-zinc-200 sm:max-w-[500px]">
                            <DialogHeader>
                                <DialogTitle>{t("createTitle")}</DialogTitle>
                                <DialogDescription>{t("createIntro")}</DialogDescription>
                            </DialogHeader>
                            <div className="grid gap-4">
                                <input
                                    value={newClientName}
                                    onChange={(event) => setNewClientName(event.target.value)}
                                    className="w-full rounded-xl border border-zinc-800 bg-zinc-950/80 p-3 text-sm text-zinc-100 outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400/60"
                                    placeholder={t("namePlaceholder")}
                                />
                                <textarea
                                    value={newClientNotes}
                                    onChange={(event) => setNewClientNotes(event.target.value)}
                                    className="h-32 w-full resize-none rounded-xl border border-zinc-800 bg-zinc-950/80 p-3 text-sm text-zinc-100 outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400/60"
                                    placeholder={t("notesPlaceholder")}
                                />
                            </div>
                            <div className="flex justify-end border-t border-zinc-900 pt-2">
                                <button title={!newClientName.trim() ? t("nameFirst") : undefined} onClick={() => void handleCreateCustomer()} disabled={!newClientName.trim() || sending} className="flex cursor-pointer items-center rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed">
                                    {sending ? t("creating") : t("createTitle")}
                                </button>
                            </div>
                        </DialogContent>
                    </Dialog>
                }
            />

            <div className="grid gap-2 sm:gap-3 grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 max-sm:[&>*:last-child]:col-span-2">
                <SummaryCard label={t("summary.customers")} value={customerData.length} hint={t("summary.customersHint")} />
                <SummaryCard label={t("summary.projects")} value={totals.projects} hint={t("summary.projectsHint")} accent="cyan" />
                <SummaryCard label={t("summary.tasks")} value={totals.tasks} hint={t("summary.tasksHint")} accent="emerald" />
                <SummaryCard label={t("summary.blocked")} value={totals.blocked} hint={t("summary.blockedHint")} accent="rose" />
                <SummaryCard label={t("summary.approvals")} value={totals.approvals} hint={t("summary.approvalsHint")} accent="amber" />
            </div>

            {customerData.length === 0 ? (
                <EmptyState
                    icon={kind === "product" ? IconBox : kind === "client" ? IconBuilding : IconStack2}
                    title={showArchived ? t("archivedEmpty") : t("emptyTitle")}
                    description={showArchived ? undefined : t("emptyDescription")}
                    action={showArchived ? <Link href={areaPageHref(kind)} className="text-sm text-primary hover:underline">{t("backToActive")}</Link> : !canAdd ? undefined : <button type="button" onClick={() => setIsAddClientOpen(true)} className="cursor-pointer rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90">{t("add")}</button>}
                />
            ) : (
                <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
                    <aside className="emperor-panel rounded-2xl p-4 sm:p-5">
                        <label className="flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-950/80 px-3 py-2 text-sm text-zinc-400">
                            <IconSearch className="h-4 w-4" />
                            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("searchPlaceholder")} className="w-full bg-transparent text-zinc-100 outline-none placeholder:text-zinc-500" />
                        </label>
                        <div className="mt-4 space-y-2">
                            {filteredCustomers.map((customer) => (
                                <EntityContextMenu key={customer.id} label={customer.name} entries={[
                                    { key: "open", label: tMenu("open"), icon: MENU_ICONS.open, onSelect: () => setSelectedId(customer.id) },
                                    // "Projects": each of the customer's projects, straight to its board.
                                    ...((customer.projects ?? []) as { id: string; goal: string }[]).slice(0, 6).map((project, index) => ({
                                        key: `project-${project.id}`, label: splitProjectTitle(project.goal).name, icon: MENU_ICONS.board,
                                        href: `/projects?project=${encodeURIComponent(project.id)}`, separated: index === 0,
                                    })),
                                ]}>
                                <button type="button" onClick={() => setSelectedId(customer.id)} className={cn("w-full cursor-pointer rounded-xl border p-3 text-left transition-colors", selectedCustomer?.id === customer.id ? "border-cyan-400/40 bg-cyan-400/10" : "border-zinc-800 bg-zinc-950/60 hover:border-zinc-700")}>
                                    <div className="flex items-start justify-between gap-3">
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-1.5 font-medium text-zinc-100"><span className="truncate">{customer.name}</span>{customer.access === "only" && <IconLock className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("closed")} />}</div>
                                            <div className="mt-1 text-xs text-zinc-500">{t("rowCounts", { projects: customer.projectCount || 0, tasks: customer.taskCount || 0 })}</div>
                                        </div>
                                        {customer.attention?.length ? (
                                            <span title={t("toCheckTitle")} className="shrink-0 rounded-full border border-amber-400/30 bg-amber-400/10 px-2 py-0.5 text-[10px] font-bold text-amber-200">
                                                {t("toCheck", { count: customer.attention.length })}
                                            </span>
                                        ) : null}
                                    </div>
                                </button>
                                </EntityContextMenu>
                            ))}
                            {canAdmin && <Link href={showArchived ? areaPageHref(kind) : `${areaPageHref(kind)}?archived=1`} className="block px-1 pt-1 text-xs text-muted-foreground hover:text-foreground hover:underline">{showArchived ? t("backToActive") : t("showArchived")}</Link>}
                            {filteredCustomers.length === 0 ? <EmptyState compact icon={IconSearch} title={t("noMatches")} description={<button type="button" onClick={() => setQuery("")} className="text-primary hover:underline">{t("clearSearch")}</button>} /> : null}
                        </div>
                    </aside>

                    {selectedCustomer ? (
                        <main className="emperor-panel rounded-2xl p-4 sm:p-5">
                            <div className="flex flex-wrap items-start justify-between gap-3 sm:gap-4 border-b border-zinc-800/80 pb-4 sm:pb-5">
                                <div>
                                    <h2 className="text-xl font-semibold text-foreground sm:text-2xl">{selectedCustomer.name}</h2>
                                    {/* Counts that are zero say nothing; only projects and tasks always show. */}
                                    <div className="mt-2 flex flex-wrap gap-1.5 text-xs font-medium sm:mt-3">
                                        <Tag label={t("tags.projects", { count: selectedCustomer.projectCount || 0 })} />
                                        <Tag label={t("tags.tasks", { count: selectedCustomer.taskCount || 0 })} />
                                        {selectedCustomer.reviewCount > 0 && <Tag label={t("tags.inReview", { count: selectedCustomer.reviewCount })} />}
                                        {selectedCustomer.blockedCount > 0 && <Tag label={t("tags.blocked", { count: selectedCustomer.blockedCount })} tone="rose" />}
                                        {selectedCustomer.pendingApprovalCount > 0 && <Tag label={t("tags.approvals", { count: selectedCustomer.pendingApprovalCount })} tone="amber" />}
                                        {selectedCustomer.incidentCount > 0 && <Tag label={t("tags.incidents", { count: selectedCustomer.incidentCount })} tone="slate" />}
                                        {selectedCustomer.pipelineCount > 0 && <Tag label={t("tags.pipelines", { count: selectedCustomer.pipelineCount })} tone="cyan" />}
                                    </div>
                                </div>
                                <div className="flex flex-wrap gap-2">
                                    {showArchived ? <Button size="sm" disabled={sending} onClick={() => void restore(selectedCustomer.id)}><IconArchiveOff aria-hidden />{t("restore")}</Button> : <>
                                        {canEdit && <Button size="sm" variant="outline" onClick={() => setEditing(true)}><IconSettings aria-hidden />{t("edit")}</Button>}
                                        <ResourceAccessButton type="customer" id={selectedCustomer.id} />
                                    </>}
                                </div>
                            </div>
                            <div className="pt-4 sm:pt-5">
                                <div className="mb-2 flex items-center justify-between">
                                    <label htmlFor="area-about" className="text-sm font-medium text-zinc-300">{t("descriptionLabel")}</label>
                                    {canEdit && !showArchived && <button onClick={() => void handleSaveNotes(selectedCustomer.id)} disabled={sending || localNotes[selectedCustomer.id] === undefined} className="flex cursor-pointer items-center text-xs font-semibold text-cyan-300 transition-colors hover:text-cyan-200 disabled:opacity-50 disabled:cursor-not-allowed">
                                        <IconDeviceFloppy className="mr-1 h-3 w-3" />
                                        {t("save")}
                                    </button>}
                                </div>
                                <textarea
                                    id="area-about"
                                    readOnly={!canEdit || showArchived}
                                    maxLength={8000}
                                    className="field-sizing-content min-h-24 max-h-[60vh] w-full resize-y rounded-xl border border-zinc-800 bg-zinc-950/80 p-3 sm:p-4 text-sm leading-6 text-zinc-100 outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400/60"
                                    placeholder={t("descriptionPlaceholder")}
                                    value={localNotes[selectedCustomer.id] ?? selectedCustomer.about ?? ""}
                                    onChange={(event) => setLocalNotes((prev) => ({ ...prev, [selectedCustomer.id]: event.target.value }))}
                                />
                                <p className="mt-2 text-xs text-zinc-500">{t("descriptionHint")}</p>
                            </div>
                            {selectedCustomer.attention?.length > 0 && (
                                <section className="mt-4 rounded-xl border border-amber-400/20 bg-amber-400/[0.04] p-3 sm:p-4" aria-label={t("attention.title")}>
                                    <h3 className="text-sm font-medium text-amber-100">{t("attention.title")}</h3>
                                    <p className="mt-0.5 text-xs text-zinc-500">{t("attention.hint")}</p>
                                    <ul className="mt-3 space-y-1.5">
                                        {selectedCustomer.attention.map((item: { kind: string; label: string; href: string }, index: number) => (
                                            <li key={`${item.kind}-${index}`}>
                                                <Link href={item.href} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-zinc-200 hover:bg-black/[0.04] dark:hover:bg-white/[0.04]">
                                                    <span className={cn("shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider", ATTENTION_STYLE[item.kind] ?? ATTENTION_STYLE.review)}>{attentionLabel(item.kind)}</span>
                                                    <span className="line-clamp-2 min-w-0">{item.label}</span>
                                                </Link>
                                            </li>
                                        ))}
                                    </ul>
                                </section>
                            )}
                            {selectedCustomer.projects?.length > 0 && (
                                <section className="mt-4" aria-label={t("projects")}>
                                    <h3 className="mb-2 text-sm font-medium text-zinc-300">{t("projects")}</h3>
                                    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-2">
                                        {selectedCustomer.projects.map((project: { id: string; goal: string; status: string; openTasks: number; home: boolean }) => (
                                            <ProjectContextMenu key={project.id} project={{ id: project.id, name: splitProjectTitle(project.goal).name }}>
                                            <Link href={`/projects?project=${project.id}`} className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3 hover:border-cyan-400/30">
                                                <span className="block truncate text-sm text-zinc-100" title={project.goal}>{splitProjectTitle(project.goal).name}</span>
                                                <span className="text-xs text-zinc-500">{t("projectRow", { status: statusLabel(project.status), count: project.openTasks })}{project.home ? null : ` · ${t("alsoAbout")}`}</span>
                                            </Link>
                                            </ProjectContextMenu>
                                        ))}
                                    </div>
                                </section>
                            )}
                            <CustomerRecordsSection key={`records-${selectedCustomer.id}`} customerId={selectedCustomer.id} className="mt-4" />
                            <ScopeViewsSection key={selectedCustomer.id} customerId={selectedCustomer.id} className="mt-4" />
                        </main>
                    ) : null}
                </div>
            )}
            {editing && selectedCustomer && <AreaSettingsDialog area={selectedCustomer} types={types} canArchive={canAdmin} onClose={() => setEditing(false)} />}
        </div>
    );
}

function SummaryCard({ label, value, hint, accent = "slate" }: { label: string; value: number; hint: string; accent?: "slate" | "cyan" | "amber" | "emerald" | "rose" }) {
    // Colour only means something when there is something to act on: a zero stays neutral.
    const alert = value > 0 && (accent === "rose" || accent === "amber");
    const tone = alert ? (accent === "rose" ? "border-rose-500/30 bg-rose-500/[0.06]" : "border-amber-500/30 bg-amber-500/[0.06]") : "border-border bg-card";
    const valueTone = alert ? (accent === "rose" ? "text-rose-600 dark:text-rose-300" : "text-amber-600 dark:text-amber-300") : "text-foreground";

    return (
        <div className={cn("rounded-xl border p-3 sm:p-4", tone)}>
            <div className="text-xs font-medium text-muted-foreground">{label}</div>
            <div className={cn("mt-1.5 text-2xl font-semibold tabular-nums", valueTone)}>{value}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">{hint}</div>
        </div>
    );
}

function Tag({ label, tone = "zinc" }: { label: string; tone?: "zinc" | "rose" | "amber" | "emerald" | "cyan" | "slate" }) {
    const toneClass = {
        zinc: "border-border bg-muted/40 text-muted-foreground",
        slate: "border-border bg-muted/40 text-muted-foreground",
        rose: "border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300",
        amber: "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300",
        emerald: "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
        cyan: "border-cyan-500/25 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300",
    }[tone];

    return <span className={cn("rounded-md border px-2 py-0.5", toneClass)}>{label}</span>;
}
