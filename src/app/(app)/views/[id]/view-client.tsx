"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { useApiError } from "@/lib/i18n/use-api-error";
import {
    IconArchive, IconArrowBackUp, IconChevronLeft, IconDots, IconHistory, IconLock, IconPencil, IconPin, IconPinnedOff, IconRefresh, IconRobot, IconTrash, IconUserShare,
} from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { ViewGrid, useFormatAgo, useNowMs, type ViewPanelView } from "@/components/views/view-panels";
import { PersonChip, StaleNote, VisibilityBadge, useAudienceText, useRefreshCadenceText, useScopeText } from "@/components/views/view-meta";
import { VisibilityMenu } from "@/components/views/visibility-menu";
import { VIEW_DESCRIPTION_MAX, VIEW_TITLE_MAX, viewRefreshDirective } from "@/lib/view-spec";
import { chatDraftKey } from "@/lib/chat-draft";
import type { ViewDetail } from "@/lib/views";
import { Select } from "@/components/ui/select";

type Person = { type: string; id: string | null; name: string | null };
type Named = { id: string; name: string | null };
type VersionRow = { version: number; title: string; panelCount: number; author: Person; createdAt: string; current: boolean };

async function errorOf(res: Response, fallback: string): Promise<string> {
    const data = await res.json().catch(() => ({})) as { error?: string };
    return data.error || fallback;
}

/** Refresh intervals offered in Edit, labelled by views.detail.refreshChoices.<key>. */
const REFRESH_CHOICES = [
    { value: null, key: "none" },
    { value: 15, key: "every15Minutes" },
    { value: 60, key: "hourly" },
    { value: 360, key: "every6Hours" },
    { value: 1440, key: "daily" },
    { value: 10080, key: "weekly" },
] as const;

export function ViewDetailClient({ view, canEdit, canManage, canChangeVisibility, canChooseMaintainer, agents, ownerAgentId, askAgentId, transferTo }: {
    view: ViewDetail;
    /** Member or above: rename, archive, revert, refresh. */
    canEdit: boolean;
    /** Owner/admin or the view's owner: transfer and delete. */
    canManage: boolean;
    /** The view's owner, or an owner/admin when it has no owner: decides who sees it (the visibility badge is a menu). */
    canChangeVisibility: boolean;
    /** The view's owner, or an owner/admin who can open it: picks the agent that keeps it up to date. */
    canChooseMaintainer: boolean;
    /** Agents this person may message (Refresh picker). */
    agents: { id: string; name: string }[];
    /** The maintaining agent, when this person may message it. */
    ownerAgentId: string | null;
    /** Where "Ask about this panel" goes: the maintainer, when that chat is private to this person (null hides the button). */
    askAgentId: string | null;
    transferTo: Named[];
}) {
    const t = useTranslations("views.detail");
    const apiError = useApiError();
    const tc = useTranslations("common");
    const formatAgo = useFormatAgo();
    const scopeText = useScopeText();
    const cadence = useRefreshCadenceText();
    const audienceText = useAudienceText();
    const router = useRouter();
    const now = useNowMs();
    const [busy, setBusy] = useState<string | null>(null);
    const [editing, setEditing] = useState(false);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [confirmArchive, setConfirmArchive] = useState(false);
    const [refreshAgent, setRefreshAgent] = useState(ownerAgentId ?? agents[0]?.id ?? "");
    const [choosingMaintainer, setChoosingMaintainer] = useState(false);
    // "Choose a maintainer" from a list row's visibility dialog lands here with #maintainer.
    useEffect(() => {
        if (canChooseMaintainer && window.location.hash === "#maintainer") setChoosingMaintainer(true);
    }, [canChooseMaintainer]);

    const send = async (url: string, init: RequestInit, done: string, key: string, fallback = t("updateFailed")) => {
        setBusy(key);
        try {
            const res = await fetch(url, { ...init, headers: { "Content-Type": "application/json" } });
            if (!res.ok) throw new Error(await errorOf(res, fallback));
            toast.success(done);
            router.refresh();
            return true;
        } catch (error) {
            toast.error(apiError(error instanceof Error ? error.message : null, fallback));
            return false;
        } finally {
            setBusy(null);
        }
    };
    const viewUrl = `/api/views/${encodeURIComponent(view.id)}`;
    const patch = (body: Record<string, unknown>, done: string, key: string) => send(viewUrl, { method: "PATCH", body: JSON.stringify(body) }, done, key);

    // The same path as a task Nudge: a chat directive to the agent.
    const refresh = async () => {
        if (!refreshAgent) return;
        setBusy("refresh");
        try {
            const res = await fetch("/api/chat", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ targetAgentId: refreshAgent, text: viewRefreshDirective(view) }),
            });
            if (!res.ok) throw new Error(await errorOf(res, t("reachFailed")));
            const name = agents.find((a) => a.id === refreshAgent)?.name ?? t("theAgent");
            toast.success(t("refreshAsked", { name }));
        } catch (error) {
            toast.error(apiError(error instanceof Error ? error.message : null, t("reachFailed")));
        } finally {
            setBusy(null);
        }
    };

    // "Ask about this panel": the person's own chat with the maintaining agent,
    // with a draft quoting the view and panel (never sent for them).
    const ask = (panel: ViewPanelView) => {
        if (!askAgentId) return;
        const draft = `About the view "${view.title}" (/views/${view.id}), panel "${panel.title}": `;
        try { window.sessionStorage.setItem(chatDraftKey(askAgentId), draft); } catch { /* storage blocked: open the chat without a draft */ }
        router.push(`/messages?agent=${encodeURIComponent(askAgentId)}`);
    };

    const maintainer = view.maintainer ? view.maintainer.name ?? t("theMaintainingAgent") : null;
    // Who sees it now, at the top of the visibility menu.
    const visibilitySentence = view.visibility === "private" ? t("visibilityPrivate")
        : view.visibility === "shared" ? t("visibilityShared", { people: view.sharedWith && view.sharedWith.length > 0 ? view.sharedWith.map((p) => p.name ?? t("someoneLower")).join(", ") : t("thePeopleYouPicked") })
        : t("nowVisibleTo", { audience: audienceText(view) });
    const lastData = view.panels.reduce<string | null>((max, p) => (p.updatedAt && (!max || p.updatedAt > max) ? p.updatedAt : max), null);

    return (
        <>
            <div className="space-y-3">
                <Link href="/views" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
                    <IconChevronLeft className="h-4 w-4" aria-hidden />{t("back")}
                </Link>
                <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0 max-w-3xl space-y-1.5">
                        <p className="text-xs font-medium text-muted-foreground">{scopeText(view)}</p>
                        <h1 className="break-words text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">{view.title}</h1>
                        {view.description && <p className="whitespace-pre-line text-sm leading-6 text-muted-foreground">{view.description}</p>}
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                            <VisibilityMenu view={view} canChange={canChangeVisibility} description={visibilitySentence}
                                onChooseMaintainer={canChooseMaintainer ? () => setChoosingMaintainer(true) : undefined} />
                            {view.owner && <PersonChip name={view.owner.name} label={t("ownerLabel")} />}
                            <MaintainerChip name={maintainer} canChoose={canChooseMaintainer} onChoose={() => setChoosingMaintainer(true)} />
                        </div>
                        <p className="text-xs text-muted-foreground" suppressHydrationWarning>
                            {view.createdBy.name ? t("createdBy", { name: view.createdBy.name }) : t("createdByAgent")}
                            {view.refreshEveryMinutes ? ` ${cadence(view.refreshEveryMinutes)}` : ""}
                            {" · "}{lastData ? t("valuesUpdated", { ago: formatAgo(lastData, now) }) : t("noValuesYet")}
                            {" · "}{t("version", { version: view.version })}
                        </p>
                        <StaleNote lastAt={lastData} since={view.createdAt} refreshEveryMinutes={view.refreshEveryMinutes} now={now} />
                    </div>
                    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                        {canEdit && !view.archived && (
                            <div className="flex items-center gap-1.5">
                                {!ownerAgentId && agents.length > 0 && (
                                    <Select aria-label={t("refreshAgent")} value={refreshAgent} onChange={(e) => setRefreshAgent(e.target.value)}
                                        className="h-8 max-w-[11rem] rounded-lg border border-border bg-card px-2 text-sm text-foreground">
                                        {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                                    </Select>
                                )}
                                <Button size="sm" onClick={refresh} disabled={!refreshAgent || busy === "refresh"}
                                    title={ownerAgentId ? t("refreshTitle", { name: maintainer ?? t("theMaintainingAgent") }) : t("refreshTitleAny")}>
                                    <IconRefresh className={busy === "refresh" ? "animate-spin" : undefined} aria-hidden />{t("refresh")}
                                </Button>
                            </div>
                        )}
                        {!view.archived && (
                            <Button size="sm" variant="outline" disabled={busy === "pin"}
                                onClick={() => send(`${viewUrl}/pin`, { method: view.pinned ? "DELETE" : "PUT" }, view.pinned ? t("unpinned") : t("pinned"), "pin")}>
                                {view.pinned ? <IconPinnedOff aria-hidden /> : <IconPin aria-hidden />}
                                {view.pinned ? t("unpin") : t("pin")}
                            </Button>
                        )}
                        {canEdit && !view.archived && (
                            <Button size="sm" variant="outline" onClick={() => setEditing(true)}><IconPencil aria-hidden />{tc("edit")}</Button>
                        )}
                        {canEdit && view.archived && (
                            <Button size="sm" variant="outline" disabled={busy === "archive"} onClick={() => patch({ archived: false }, t("restored"), "archive")}>
                                <IconArrowBackUp aria-hidden />{t("restore")}
                            </Button>
                        )}
                        <ManageMenu view={view} transferTo={transferTo} canManage={canManage}
                            onHistory={() => setHistoryOpen(true)}
                            onArchive={canEdit && !view.archived ? () => setConfirmArchive(true) : undefined} />
                        <ConfirmDialog open={confirmArchive} title={t("archiveTitle")} description={t("archiveConfirm", { title: view.title })}
                            confirmLabel={t("archive")}
                            onConfirm={async () => {
                                setConfirmArchive(false);
                                if (await patch({ archived: true }, t("archived"), "archive")) router.push("/views");
                            }}
                            onCancel={() => setConfirmArchive(false)} />
                    </div>
                </div>
                {view.archived && (
                    <p className="rounded-xl border border-border bg-card px-3 py-2 text-sm text-muted-foreground">{t("archivedNote")}</p>
                )}
            </div>

            <ViewGrid
                panels={view.panels}
                refreshEveryMinutes={view.refreshEveryMinutes}
                since={view.createdAt}
                onAsk={askAgentId && !view.archived ? ask : undefined}
                emptyHint={t("emptyPanels", { title: view.title })}
            />

            {editing && <EditDialog view={view} onClose={() => setEditing(false)} onSave={(body) => patch(body, t("updated"), "edit")} />}
            {choosingMaintainer && <MaintainerDialog view={view} onClose={() => setChoosingMaintainer(false)} />}
            <HistoryDrawer viewId={view.id} open={historyOpen} onOpenChange={setHistoryOpen} canRevert={canEdit && !view.archived} onReverted={() => router.refresh()} />
        </>
    );
}

/**
 * An owner/admin outside a private or shared view: who owns it, who keeps it
 * up to date, where it lives and when it changed. Nothing of its content.
 */
export function ViewMetadataClient({ view, transferTo }: { view: ViewDetail; transferTo: Named[] }) {
    const t = useTranslations("views.detail");
    const formatAgo = useFormatAgo();
    const scopeText = useScopeText();
    const now = useNowMs();
    const maintainer = view.maintainer ? view.maintainer.name ?? t("theMaintainingAgent") : null;
    return (
        <div className="space-y-4">
            <Link href="/views" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
                <IconChevronLeft className="h-4 w-4" aria-hidden />{t("back")}
            </Link>
            <div className="space-y-1.5">
                <p className="text-xs font-medium text-muted-foreground">{scopeText(view)}</p>
                <h1 className="break-words text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">{view.title}</h1>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <VisibilityBadge view={view} />
                    {view.owner ? <PersonChip name={view.owner.name} label={t("ownerLabel")} /> : <span className="text-xs text-muted-foreground">{t("noOwner")}</span>}
                </div>
            </div>
            <section className="rounded-2xl border border-border bg-card p-4 sm:p-5">
                <div className="flex items-start gap-3">
                    <IconLock className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" aria-hidden />
                    <div className="min-w-0 space-y-1">
                        <p className="text-sm font-medium text-foreground">
                            {view.visibility === "shared" ? t("metadataOwnerShared") : t("metadataOwnerOnly")}
                        </p>
                        <p className="text-sm text-muted-foreground">
                            {t("metadataAdminNote")}
                        </p>
                    </div>
                </div>
                <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-3">
                    <div><dt className="text-xs text-muted-foreground">{t("keptUpByLabel")}</dt><dd className="text-foreground">{maintainer ?? t("noAgent")}</dd></div>
                    <div><dt className="text-xs text-muted-foreground">{t("whereItLives")}</dt><dd className="text-foreground">{scopeText(view)}</dd></div>
                    <div><dt className="text-xs text-muted-foreground">{t("lastChanged")}</dt><dd className="text-foreground" suppressHydrationWarning>{formatAgo(view.updatedAt, now)}</dd></div>
                </dl>
                <div className="mt-4 flex flex-wrap gap-2">
                    <ManageButtons view={view} transferTo={transferTo} afterDelete="/views" />
                </div>
            </section>
        </div>
    );
}

/**
 * "Maintained by <agent>" next to the owner. For whoever may choose it (the
 * view's owner, or an owner/admin who can open it) it is a button that opens
 * the picker.
 */
function MaintainerChip({ name, canChoose, onChoose }: { name: string | null; canChoose: boolean; onChoose: () => void }) {
    const t = useTranslations("views.detail");
    const text = name ? t("maintainedBy", { name }) : t("noMaintainer");
    if (!canChoose) return <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><IconRobot className="h-3.5 w-3.5" aria-hidden />{text}</span>;
    return (
        <button type="button" onClick={onChoose} aria-label={t("changeMaintainer", { current: text })}
            className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <IconRobot className="h-3.5 w-3.5" aria-hidden />{text}
        </button>
    );
}

/** Pick, change or clear the agent that keeps the view up to date (PUT /api/views/:id/maintainer). */
function MaintainerDialog({ view, onClose }: { view: ViewDetail; onClose: () => void }) {
    const t = useTranslations("views.detail");
    const tc = useTranslations("common");
    const apiError = useApiError();
    const router = useRouter();
    const [agents, setAgents] = useState<Named[] | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [chosen, setChosen] = useState(view.maintainer?.id ?? "");
    const [saving, setSaving] = useState(false);
    useEffect(() => {
        let alive = true;
        fetch(`/api/views/${encodeURIComponent(view.id)}/maintainer`).then(async (res) => {
            if (!res.ok) throw new Error(await errorOf(res, t("maintainerAgentsFailed")));
            const data = await res.json() as { agents: Named[] };
            if (alive) setAgents(data.agents);
        }).catch((error) => {
            if (alive) setLoadError(apiError(error instanceof Error ? error.message : null, t("maintainerAgentsFailed")));
        });
        return () => { alive = false; };
    }, [view.id, t, apiError, attempt]);
    // The current maintainer stays in the list even when it no longer qualifies, so the select can show it.
    const current = view.maintainer;
    const options = agents && current && !agents.some((a) => a.id === current.id) ? [current, ...agents] : agents ?? [];
    const unchanged = chosen === (current?.id ?? "");
    const save = async () => {
        setSaving(true);
        try {
            const res = await fetch(`/api/views/${encodeURIComponent(view.id)}/maintainer`, {
                method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentId: chosen || null }),
            });
            if (!res.ok) throw new Error(await errorOf(res, t("maintainerFailed")));
            toast.success(chosen ? t("maintainerSaved") : t("maintainerCleared"));
            if (window.location.hash === "#maintainer") window.history.replaceState(null, "", window.location.pathname + window.location.search);
            onClose();
            router.refresh();
        } catch (error) {
            toast.error(apiError(error instanceof Error ? error.message : null, t("maintainerFailed")));
        } finally {
            setSaving(false);
        }
    };
    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
            <DialogContent>
                <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
                    <DialogHeader>
                        <DialogTitle>{t("maintainerTitle")}</DialogTitle>
                        <DialogDescription>{t("maintainerDescription")}</DialogDescription>
                    </DialogHeader>
                    {loadError !== null ? (
                        <div role="alert" className="flex items-center justify-between gap-3 rounded-xl border border-border p-3 text-sm">
                            <span className="text-destructive">{loadError}</span>
                            <Button type="button" variant="outline" size="sm" onClick={() => { setLoadError(null); setAgents(null); setAttempt((n) => n + 1); }}>{tc("retry")}</Button>
                        </div>
                    ) : (
                        <div className="grid gap-1.5">
                            <Label htmlFor="view-maintainer">{t("maintainerAgent")}</Label>
                            <Select id="view-maintainer" value={chosen} onChange={(e) => setChosen(e.target.value)} disabled={agents === null}
                                className="h-10 rounded-xl border border-border bg-card px-3 text-sm text-foreground">
                                <option value="">{t("noAgent")}</option>
                                {options.map((a) => <option key={a.id} value={a.id}>{a.name ?? t("theAgent")}</option>)}
                            </Select>
                            {agents === null && <p className="text-xs text-muted-foreground">{t("loading")}</p>}
                            {agents !== null && agents.length === 0 && <p className="text-xs text-muted-foreground">{t("noAgentsCoverScope")}</p>}
                        </div>
                    )}
                    <DialogFooter>
                        <Button type="button" variant="ghost" onClick={onClose}>{tc("cancel")}</Button>
                        <Button type="submit" disabled={saving || unchanged || loadError !== null}>{saving ? tc("saving") : tc("save")}</Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

/** Transfer ownership and delete: owners/admins (with or without access to the content) and the view's owner. */
/** Transfer and delete, with their dialogs: shared by the toolbar menu and the admin card. */
function useManageView(view: ViewDetail, transferTo: Named[], afterDelete = "/views") {
    const t = useTranslations("views.detail");
    const apiError = useApiError();
    const tc = useTranslations("common");
    const router = useRouter();
    const [transferOpen, setTransferOpen] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const remove = async () => {
        setConfirmDelete(false);
        setDeleting(true);
        try {
            const res = await fetch(`/api/views/${encodeURIComponent(view.id)}`, { method: "DELETE" });
            if (!res.ok) throw new Error(await errorOf(res, t("deleteFailed")));
            toast.success(t("deleted"));
            router.push(afterDelete);
        } catch (error) {
            toast.error(apiError(error instanceof Error ? error.message : null, t("deleteFailed")));
            setDeleting(false);
        }
    };
    const dialogs = (
        <>
            <ConfirmDialog open={confirmDelete} title={t("deleteTitle")} description={t("deleteConfirm", { title: view.title })}
                confirmLabel={tc("delete")} destructive onConfirm={() => void remove()} onCancel={() => setConfirmDelete(false)} />
            {transferOpen && <TransferDialog view={view} people={transferTo} onClose={() => setTransferOpen(false)} />}
        </>
    );
    return { deleting, dialogs, askTransfer: () => setTransferOpen(true), askDelete: () => setConfirmDelete(true) };
}

/** The quieter actions on a view, behind one "More" button. */
function ManageMenu({ view, transferTo, canManage, onHistory, onArchive }: { view: ViewDetail; transferTo: Named[]; canManage: boolean; onHistory: () => void; onArchive?: () => void }) {
    const t = useTranslations("views.detail");
    const tc = useTranslations("common");
    const manage = useManageView(view, transferTo);
    return (
        <>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button size="icon-sm" variant="outline" aria-label={t("more")} title={t("more")} disabled={manage.deleting}><IconDots aria-hidden /></Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                    <DropdownMenuItem onSelect={onHistory}><IconHistory aria-hidden />{t("history")}</DropdownMenuItem>
                    {canManage && <DropdownMenuItem onSelect={manage.askTransfer}><IconUserShare aria-hidden />{t("transfer")}</DropdownMenuItem>}
                    {(onArchive || canManage) && <DropdownMenuSeparator />}
                    {onArchive && <DropdownMenuItem onSelect={onArchive}><IconArchive aria-hidden />{t("archive")}</DropdownMenuItem>}
                    {canManage && <DropdownMenuItem variant="destructive" onSelect={manage.askDelete}><IconTrash aria-hidden />{tc("delete")}</DropdownMenuItem>}
                </DropdownMenuContent>
            </DropdownMenu>
            {manage.dialogs}
        </>
    );
}

function ManageButtons({ view, transferTo, afterDelete = "/views" }: { view: ViewDetail; transferTo: Named[]; afterDelete?: string }) {
    const t = useTranslations("views.detail");
    const tc = useTranslations("common");
    const manage = useManageView(view, transferTo, afterDelete);
    return (
        <>
            <Button size="sm" variant="outline" onClick={manage.askTransfer}><IconUserShare aria-hidden />{t("transfer")}</Button>
            <Button size="sm" variant="ghost" disabled={manage.deleting} onClick={manage.askDelete} className="text-destructive hover:text-destructive"><IconTrash aria-hidden />{tc("delete")}</Button>
            {manage.dialogs}
        </>
    );
}

function TransferDialog({ view, people, onClose }: { view: ViewDetail; people: Named[]; onClose: () => void }) {
    const t = useTranslations("views.detail");
    const apiError = useApiError();
    const tc = useTranslations("common");
    const router = useRouter();
    // The server already leaves out the owner and, when it cannot be opened, the caller.
    const candidates = people.filter((p) => p.id !== view.owner?.id);
    const [to, setTo] = useState(candidates[0]?.id ?? "");
    const [saving, setSaving] = useState(false);
    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
            <DialogContent>
                <form className="grid gap-4" onSubmit={async (event) => {
                    event.preventDefault();
                    setSaving(true);
                    try {
                        const res = await fetch(`/api/views/${encodeURIComponent(view.id)}/owner`, {
                            method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ownerUserId: to }),
                        });
                        if (!res.ok) throw new Error(await errorOf(res, t("transferFailed")));
                        toast.success(t("transferred"));
                        onClose();
                        router.refresh();
                    } catch (error) {
                        toast.error(apiError(error instanceof Error ? error.message : null, t("transferFailed")));
                    } finally {
                        setSaving(false);
                    }
                }}>
                    <DialogHeader>
                        <DialogTitle>{t("transferTitle")}</DialogTitle>
                        <DialogDescription>{t("transferDescription", { title: view.title })}</DialogDescription>
                    </DialogHeader>
                    <div className="grid gap-1.5">
                        <Label htmlFor="transfer-to">{t("newOwner")}</Label>
                        <Select id="transfer-to" value={to} onChange={(e) => setTo(e.target.value)} required
                            className="h-10 rounded-xl border border-border bg-card px-3 text-sm text-foreground">
                            {candidates.map((p) => <option key={p.id} value={p.id}>{p.name ?? t("someone")}</option>)}
                        </Select>
                    </div>
                    {candidates.length === 0 && <p className="text-sm text-muted-foreground">{t("nobodyCanSeeScope")}</p>}
                    <DialogFooter>
                        <Button type="button" variant="ghost" onClick={onClose}>{tc("cancel")}</Button>
                        <Button type="submit" disabled={saving || !to}>{saving ? t("transferring") : t("transfer")}</Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

function EditDialog({ view, onClose, onSave }: {
    view: ViewDetail;
    onClose: () => void;
    onSave: (body: { title: string; description: string; refreshEveryMinutes: number | null }) => Promise<boolean>;
}) {
    const t = useTranslations("views.detail");
    const tc = useTranslations("common");
    const cadence = useRefreshCadenceText();
    const [title, setTitle] = useState(view.title);
    const [description, setDescription] = useState(view.description ?? "");
    const [refresh, setRefresh] = useState<number | null>(view.refreshEveryMinutes);
    const [saving, setSaving] = useState(false);
    const known: { value: number | null; label: string }[] = REFRESH_CHOICES.map((c) => ({ value: c.value, label: t(`refreshChoices.${c.key}`) }));
    const choices = known.some((c) => c.value === refresh) ? known : [...known, { value: refresh, label: cadence(refresh ?? 0) }];
    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
            <DialogContent>
                <form className="grid gap-4" onSubmit={async (event) => {
                    event.preventDefault();
                    setSaving(true);
                    const ok = await onSave({ title, description, refreshEveryMinutes: refresh });
                    setSaving(false);
                    if (ok) onClose();
                }}>
                    <DialogHeader>
                        <DialogTitle>{t("editTitle")}</DialogTitle>
                        <DialogDescription>{t("editDescription")}</DialogDescription>
                    </DialogHeader>
                    <div className="grid gap-1.5">
                        <Label htmlFor="edit-view-title">{t("titleLabel")}</Label>
                        <Input id="edit-view-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={VIEW_TITLE_MAX} required />
                    </div>
                    <div className="grid gap-1.5">
                        <Label htmlFor="edit-view-description">{t("descriptionLabel")}</Label>
                        <Textarea id="edit-view-description" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={VIEW_DESCRIPTION_MAX} rows={4} />
                    </div>
                    <div className="grid gap-1.5">
                        <Label htmlFor="edit-view-refresh">{t("expectedRefresh")}</Label>
                        <Select id="edit-view-refresh" value={refresh ?? ""} onChange={(e) => setRefresh(e.target.value ? Number(e.target.value) : null)}
                            className="h-10 rounded-xl border border-border bg-card px-3 text-sm text-foreground">
                            {choices.map((c) => <option key={c.value ?? "none"} value={c.value ?? ""}>{c.label}</option>)}
                        </Select>
                        <p className="text-xs text-muted-foreground">{t("expectedRefreshHint")}</p>
                    </div>
                    <DialogFooter>
                        <Button type="button" variant="ghost" onClick={onClose}>{tc("cancel")}</Button>
                        <Button type="submit" disabled={saving || !title.trim()}>{saving ? tc("saving") : tc("save")}</Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

/** Layout history, newest first, with revert (members and up). Loaded when opened. */
function HistoryDrawer({ viewId, open, onOpenChange, canRevert, onReverted }: {
    viewId: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    canRevert: boolean;
    onReverted: () => void;
}) {
    const t = useTranslations("views.detail");
    const apiError = useApiError();
    const formatAgo = useFormatAgo();
    const now = useNowMs();
    const [versions, setVersions] = useState<VersionRow[] | null>(null);
    const [loading, setLoading] = useState(false);
    const [reverting, setReverting] = useState<number | null>(null);

    const load = async () => {
        setLoading(true);
        try {
            const res = await fetch(`/api/views/${encodeURIComponent(viewId)}/versions`);
            if (!res.ok) throw new Error(await errorOf(res, t("historyFailed")));
            setVersions(((await res.json()) as { versions: VersionRow[] }).versions);
        } catch (error) {
            toast.error(apiError(error instanceof Error ? error.message : null, t("historyFailed")));
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        if (open) void load();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, viewId]);

    const revert = async (version: number) => {
        setReverting(version);
        try {
            const res = await fetch(`/api/views/${encodeURIComponent(viewId)}/revert`, {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version }),
            });
            if (!res.ok) throw new Error(await errorOf(res, t("revertFailed")));
            toast.success(t("reverted", { version }));
            onReverted();
            await load();
        } catch (error) {
            toast.error(apiError(error instanceof Error ? error.message : null, t("revertFailed")));
        } finally {
            setReverting(null);
        }
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="top-0 right-0 left-auto h-dvh max-h-dvh w-full max-w-md translate-x-0 translate-y-0 content-start overflow-y-auto rounded-none border-y-0 border-r-0 sm:max-w-md data-[state=closed]:zoom-out-100 data-[state=open]:zoom-in-100">
                <DialogHeader>
                    <DialogTitle>{t("historyTitle")}</DialogTitle>
                    <DialogDescription>{t("historyDescription")}</DialogDescription>
                </DialogHeader>
                {loading && !versions && <p className="text-sm text-muted-foreground">{t("loading")}</p>}
                {versions && versions.length === 0 && <p className="text-sm text-muted-foreground">{t("noVersions")}</p>}
                {versions && versions.length > 0 && (
                    <ol className="divide-y divide-border rounded-xl border border-border">
                        {versions.map((v) => (
                            <li key={v.version} className="flex items-center justify-between gap-3 px-3 py-2.5">
                                <div className="min-w-0">
                                    <p className="truncate text-sm font-medium text-foreground">
                                        {t("versionTitle", { version: v.version })}{v.current && <span className="ml-2 rounded-full border border-border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">{t("current")}</span>}
                                    </p>
                                    <p className="truncate text-xs text-muted-foreground">
                                        {v.title} · {t("panels", { count: v.panelCount })} · {v.author.name ?? (v.author.type === "agent" ? t("anAgent") : t("someoneLower"))} · {formatAgo(v.createdAt, now)}
                                    </p>
                                </div>
                                {canRevert && !v.current && (
                                    <Button size="xs" variant="outline" disabled={reverting !== null} onClick={() => revert(v.version)}>
                                        {reverting === v.version ? t("reverting") : t("revert")}
                                    </Button>
                                )}
                            </li>
                        ))}
                    </ol>
                )}
            </DialogContent>
        </Dialog>
    );
}
