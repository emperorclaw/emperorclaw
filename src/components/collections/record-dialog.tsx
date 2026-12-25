"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/utils";
import { RecordTaskButton } from "./record-task-button";
import { areaIdHref } from "@/lib/area-links";
import { toast } from "sonner";
import { IconArchive, IconArchiveOff, IconCopy, IconLock } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, WIDE_DIALOG } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { fieldShown, type FieldDef, type RecordData } from "@/lib/record-schema";
import { useTimeAgo } from "@/lib/i18n/format";
import { useNowMs } from "@/components/views/view-panels";
import { FieldInput } from "./field-input";
import { FieldValue, type RefNames } from "./field-value";

type RecordView = {
    id: string; title: string; stage: string | null; data: RecordData; version: number; archived: boolean;
    owner: { type: string; id: string | null; name: string | null }; createdAt: string; updatedAt: string;
};
type EventView = { id: string; kind: string; actor: { type: string; name: string | null }; diff: unknown; note: string | null; createdAt: string };
type LinkView = { id: string; targetType: string; targetId: string; relation: string; label: string | null; state?: string | null };
type Detail = { record: RecordView; links: LinkView[]; backlinks: LinkView[]; events: EventView[] };

export type DialogCollection = { key: string; name: string; fields: FieldDef[]; stageField: string | null };

const LINK_HREF: Record<string, (id: string) => string> = {
    task: (id) => `/projects?task=${encodeURIComponent(id)}`,
    project: (id) => `/projects?project=${encodeURIComponent(id)}`,
    customer: areaIdHref,
    artifact: (id) => `/artifacts/${encodeURIComponent(id)}`,
    knowledge_note: (id) => `/resources?resource=${encodeURIComponent(id)}`,
    thread: () => "/messages",
};

/**
 * One record: every field editable in place (members and up), a note box,
 * the links and the last changes. Saving sends only the fields that changed,
 * with the version the form was opened at; a gated stage comes back as
 * "waiting for approval" while the other changes save.
 */
export function RecordDialog({ recordId, collection, names, canEdit, canAdmin = false, onClose }: {
    /** "new" opens an empty form. */
    recordId: string | null;
    collection: DialogCollection;
    names: RefNames;
    canEdit: boolean;
    /** Owner/admin: may reopen a record in a locked stage by moving its stage back. */
    canAdmin?: boolean;
    onClose: () => void;
}) {
    const t = useTranslations("collections.record");
    const tState = useTranslations("tasks.states");
    const tc = useTranslations("common");
    const ago = useTimeAgo();
    const now = useNowMs();
    const timeAgo = (iso: string) => ago(iso, new Date(now));
    const router = useRouter();
    const [detail, setDetail] = useState<Detail | null>(null);
    const [draft, setDraft] = useState<RecordData>({});
    const [note, setNote] = useState("");
    const [busy, setBusy] = useState(false);
    const isNew = recordId === "new";
    const stageDef = collection.stageField ? collection.fields.find((f) => f.key === collection.stageField) : undefined;
    // Fields tied to a stage (a lost reason, a refusal reason) appear once the record reaches it.
    const visible = collection.fields.filter((f) => !f.hidden && fieldShown(f, draft));
    const firstStage = isNew ? stageDef?.options?.find((o) => !o.terminal)?.value : undefined;
    const stageKey = stageDef?.key;

    const load = useCallback(async () => {
        if (!recordId || isNew) return;
        const res = await fetch(`/api/records/${encodeURIComponent(recordId)}`, { cache: "no-store" });
        if (!res.ok) {
            toast.error(t("notFound"));
            onClose();
            return;
        }
        const body = await res.json() as Detail;
        setDetail(body);
        setDraft(body.record.data);
    }, [recordId, isNew, onClose, t]);

    useEffect(() => {
        setDetail(null);
        setNote("");
        // A new record starts at the first stage, as it would on the board.
        setDraft(firstStage && stageKey ? { [stageKey]: firstStage } : {});
        void load();
    }, [load, firstStage, stageKey]);

    const changed = isNew
        ? Object.fromEntries(Object.entries(draft).filter(([, v]) => v !== null && v !== "" && !(Array.isArray(v) && v.length === 0)))
        : Object.fromEntries(Object.entries(draft).filter(([k, v]) => JSON.stringify(v ?? null) !== JSON.stringify(detail?.record.data[k] ?? null)));
    const dirty = Object.keys(changed).length > 0 || note.trim().length > 0;

    async function save() {
        setBusy(true);
        try {
            if (isNew) {
                const res = await fetch(`/api/collections/${encodeURIComponent(collection.key)}/records`, {
                    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: changed }),
                });
                const out = await res.json().catch(() => ({}));
                if (!res.ok) return void toast.error(out.error ?? t("saveFailed"));
                toast.success(t("created"));
                router.refresh();
                onClose();
                return;
            }
            const res = await fetch(`/api/records/${encodeURIComponent(recordId!)}`, {
                method: "PATCH", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ data: Object.keys(changed).length ? changed : undefined, version: detail?.record.version, note: note.trim() || undefined }),
            });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) return void toast.error(out.error ?? t("saveFailed"));
            if (out.pendingStage) toast.message(out.pendingStage.message);
            else toast.success(t("saved"));
            setNote("");
            router.refresh();
            await load();
        } finally {
            setBusy(false);
        }
    }

    async function setArchived(archived: boolean) {
        setBusy(true);
        try {
            const res = await fetch(`/api/records/${encodeURIComponent(recordId!)}`, {
                method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ archived }),
            });
            if (!res.ok) return void toast.error(t("saveFailed"));
            toast.success(archived ? t("archived") : t("restored"));
            router.refresh();
            onClose();
        } finally {
            setBusy(false);
        }
    }

    async function copyReference() {
        if (!detail) return;
        await navigator.clipboard.writeText(t("reference", { collection: collection.key, title: detail.record.title, id: detail.record.id })).catch(() => null);
        toast.success(t("copied"));
    }

    const stageField = collection.stageField ? collection.fields.find((f) => f.key === collection.stageField) : undefined;
    const pendingStage = stageField?.options?.find((o) => o.value === draft[stageField.key] && o.requiresApproval && draft[stageField.key] !== detail?.record.data[stageField.key]);
    // A record saved in a locked stage (approved timesheet, signed contract) is read-only;
    // an owner or admin can only move its stage back to reopen it.
    const lockedAt = stageField && detail ? stageField.options?.find((o) => o.locked && o.value === detail.record.data[stageField.key]) : undefined;
    const fieldEditable = (f: FieldDef) => !f.compute && (!lockedAt || (canAdmin && f.key === stageField?.key));

    return (
        <Dialog open={recordId !== null} onOpenChange={(o) => { if (!o) onClose(); }}>
            <DialogContent className={`max-h-[90vh] overflow-y-auto ${WIDE_DIALOG}`}>
                <DialogHeader>
                    <DialogTitle>{isNew ? t("newTitle", { name: collection.name }) : detail?.record.title || t("untitled")}</DialogTitle>
                    <DialogDescription>
                        {isNew ? t("newDescription") : detail
                            ? t("meta", { owner: detail.record.owner.name ?? t("someone"), when: timeAgo(detail.record.updatedAt) })
                            : t("loading")}
                    </DialogDescription>
                </DialogHeader>
                {(isNew || detail) && (
                    <div className="space-y-4">
                        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                            {visible.map((f) => (
                                <div key={f.key} className={cn("space-y-1.5", f.type === "longtext" ? "sm:col-span-full" : (f.type === "record" || f.type === "multiselect") && "sm:col-span-full lg:col-span-1")}>
                                    {f.type !== "boolean" && <Label htmlFor={`rf-${f.key}`}>{f.label}{f.required ? " *" : ""}</Label>}
                                    {canEdit && fieldEditable(f)
                                        ? <FieldInput id={`rf-${f.key}`} field={f} value={draft[f.key] ?? null} names={names} disabled={busy || detail?.record.archived}
                                            onChange={(v) => setDraft((d) => ({ ...d, [f.key]: v }))} />
                                        : <div className="text-sm"><FieldValue field={f} value={draft[f.key]} names={names} /></div>}
                                    {f.description && <p className="text-xs text-muted-foreground">{f.description}</p>}
                                </div>
                            ))}
                        </div>
                        {lockedAt && (
                            <p className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                                <IconLock className="size-4" aria-hidden />{canAdmin ? t("lockedAdminHint", { stage: lockedAt.label }) : t("lockedHint", { stage: lockedAt.label })}
                            </p>
                        )}
                        {pendingStage && (
                            <p className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                                <IconLock className="size-4" aria-hidden />{t("gatedHint", { stage: pendingStage.label })}
                            </p>
                        )}
                        {!isNew && canEdit && !detail?.record.archived && (
                            <div className="space-y-1.5">
                                <Label htmlFor="record-note">{t("note")}</Label>
                                <Textarea id="record-note" rows={2} maxLength={4000} value={note} placeholder={t("notePlaceholder")} onChange={(e) => setNote(e.target.value)} />
                            </div>
                        )}
                        {!isNew && detail && canEdit && !detail.record.archived && (
                            <RecordTaskButton key={detail.record.id} recordId={detail.record.id} title={detail.record.title} people={names.people} onCreated={load} />
                        )}
                        {detail && (detail.links.length > 0 || detail.backlinks.length > 0) && (
                            <div className="space-y-1.5">
                                <h3 className="text-sm font-medium">{t("links")}</h3>
                                <ul className="flex flex-wrap gap-1.5">
                                    {[...detail.links, ...detail.backlinks].map((l) => {
                                        const href = l.targetType === "record" ? null : LINK_HREF[l.targetType]?.(l.targetId);
                                        const label = `${t(`linkTypes.${l.targetType as "task"}`)}: ${l.label ?? "…"}${l.state ? ` · ${tState(l.state as "done")}` : ""}`;
                                        return (
                                            <li key={l.id} className="rounded-full border border-border px-2.5 py-0.5 text-xs">
                                                {href ? <a href={href} className="hover:underline">{label}</a> : label}
                                            </li>
                                        );
                                    })}
                                </ul>
                            </div>
                        )}
                        {detail && detail.events.length > 0 && (
                            <div className="space-y-1.5">
                                <h3 className="text-sm font-medium">{t("history")}</h3>
                                <ol className="space-y-1.5 text-xs">
                                    {detail.events.map((e) => (
                                        <li key={e.id} className="rounded-lg bg-muted/30 px-3 py-2">
                                            <span className="font-medium">{e.actor.name ?? (e.actor.type === "system" ? t("system") : t("someone"))}</span>{" "}
                                            <span className="text-muted-foreground">{eventText(e, collection.fields, t)} · {timeAgo(e.createdAt)}</span>
                                            {e.note && <p className="mt-1 whitespace-pre-wrap text-foreground">{e.note}</p>}
                                        </li>
                                    ))}
                                </ol>
                            </div>
                        )}
                    </div>
                )}
                <DialogFooter className="flex-wrap gap-2 sm:justify-between">
                    <div className="flex gap-2">
                        {!isNew && detail && (
                            <Button type="button" variant="ghost" size="sm" onClick={copyReference} title={t("copyHint")}><IconCopy />{t("copyReference")}</Button>
                        )}
                        {!isNew && detail && canEdit && (!lockedAt || detail.record.archived) && (
                            detail.record.archived
                                ? <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setArchived(false)}><IconArchiveOff />{t("restore")}</Button>
                                : <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setArchived(true)}><IconArchive />{t("archive")}</Button>
                        )}
                    </div>
                    {canEdit && !detail?.record.archived && (
                        <div className="flex justify-end gap-2">
                            {isNew && <Button type="button" variant="ghost" onClick={onClose}>{tc("cancel")}</Button>}
                            <Button type="button" disabled={busy || !dirty} onClick={save}>{busy ? t("saving") : isNew ? t("create") : t("save")}</Button>
                        </div>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

type T = ReturnType<typeof useTranslations<"collections.record">>;

function eventText(e: EventView, fields: FieldDef[], t: T): string {
    const changes = (e.diff as { changes?: Record<string, unknown> } | null)?.changes;
    if (e.kind === "created") return t("events.created");
    if (e.kind === "archived") return t("events.archived");
    if (e.kind === "restored") return t("events.restored");
    if (e.kind === "note") return t("events.noted");
    if (e.kind === "linked") return t("events.linked");
    if (e.kind === "unlinked") return t("events.unlinked");
    if (e.kind === "approval") return t("events.stagePending");
    if (e.kind === "approval_outcome") return t("events.approvalOutcome");
    if (changes && typeof changes === "object") {
        const labels = Object.keys(changes).map((k) => fields.find((f) => f.key === k)?.label ?? k);
        if (labels.length) return t("events.changed", { fields: labels.join(", ") });
    }
    return t("events.updated");
}
