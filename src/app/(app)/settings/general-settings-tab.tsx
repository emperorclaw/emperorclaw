"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { IconBuilding, IconPencil } from "@tabler/icons-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { MarkdownRenderer } from "@/components/markdown-renderer";

/** Some connections read only the start of the notes (MCP_CONTEXT_NOTES_MAX_CHARS, lib/mcp-server/instructions.ts). */
const NOTES_READ_FIRST = 1500;

/** Settings → General (owners and admins): the company's name and what every agent reads about it. */
export function GeneralSettingsTab() {
    const t = useTranslations("settings.general");
    const tc = useTranslations("common");
    const router = useRouter();
    const [saved, setSaved] = useState<{ name: string; notes: string } | null>(null);
    const [name, setName] = useState("");
    const [notes, setNotes] = useState("");
    const [loadError, setLoadError] = useState(false);
    const [saving, setSaving] = useState(false);
    // The notes are written in Markdown; people read them formatted and open the text to change it.
    const [editing, setEditing] = useState(false);

    const load = useCallback(async () => {
        setLoadError(false);
        try {
            const res = await fetch("/api/onboarding/profile");
            if (!res.ok) throw new Error("load");
            const data = await res.json();
            const next = { name: data.name ?? "", notes: data.contextNotes ?? "" };
            setSaved(next);
            setName(next.name);
            setNotes(next.notes);
        } catch {
            setLoadError(true);
        }
    }, []);
    useEffect(() => { void load(); }, [load]);

    const nameChanged = saved !== null && name.trim() !== saved.name;
    const notesChanged = saved !== null && notes !== saved.notes;
    const nameTooShort = name.trim().length < 2;

    const save = async () => {
        if (saving || !saved || nameTooShort || (!nameChanged && !notesChanged)) return;
        setSaving(true);
        try {
            const res = await fetch("/api/settings/company", {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...(nameChanged ? { name: name.trim() } : {}), ...(notesChanged ? { contextNotes: notes } : {}) }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || t("saveFailed"));
            const next = { name: data.company.name as string, notes: (data.company.contextNotes as string | null) ?? "" };
            setSaved(next);
            setName(next.name);
            setNotes(next.notes);
            setEditing(false);
            toast.success(t("saved"));
            if (nameChanged) router.refresh();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t("saveFailed"));
        } finally {
            setSaving(false);
        }
    };

    return (
        <section className="space-y-4">
            <article id="company" className="emperor-panel scroll-mt-6 rounded-2xl p-4 sm:p-6">
                <div className="flex items-center gap-3">
                    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-cyan-400/25 bg-cyan-400/10 text-primary"><IconBuilding className="h-4 w-4" /></span>
                    <div className="min-w-0">
                        <h2 className="text-base font-semibold text-foreground">{t("title")}</h2>
                        <p className="text-xs text-muted-foreground">{t("intro")}</p>
                    </div>
                </div>
                {loadError ? (
                    <p role="alert" className="mt-4 text-sm text-destructive">{t("loadFailed")} <button type="button" onClick={() => void load()} className="min-h-11 px-2 underline">{tc("retry")}</button></p>
                ) : (
                    <form className="mt-5 space-y-5" onSubmit={(event) => { event.preventDefault(); void save(); }}>
                        <label className="block space-y-2">
                            <span className="block text-sm font-medium text-foreground">{t("name")}</span>
                            <Input value={name} maxLength={120} disabled={!saved} onChange={(event) => setName(event.target.value)} className="max-w-md" />
                            {saved && nameTooShort && <span className="block text-xs text-destructive">{t("nameTooShort")}</span>}
                        </label>
                        <div id="company-info" className="scroll-mt-6 space-y-2">
                            <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
                                <div className="min-w-0 flex-1 basis-72">
                                    <span id="company-info-label" className="text-sm font-medium text-foreground">{t("notes")}</span>
                                    <span id="company-info-hint" className="block max-w-3xl text-xs leading-5 text-muted-foreground">{t("notesHint")}</span>
                                </div>
                                {saved && !editing && notes.trim() && <Button type="button" variant="outline" className="min-h-11 md:min-h-9" onClick={() => setEditing(true)}><IconPencil className="h-4 w-4" aria-hidden />{t("edit")}</Button>}
                            </div>
                            {!saved ? (
                                <div className="h-40 animate-pulse rounded-xl border border-border bg-muted/30 motion-reduce:animate-none" aria-hidden />
                            ) : editing || !notes.trim() ? (
                                <div className={cn("ec-appear grid gap-4", notes.trim() && "@min-[900px]:grid-cols-2")}>
                                    <textarea
                                        aria-labelledby="company-info-label"
                                        aria-describedby="company-info-hint"
                                        value={notes}
                                        maxLength={20_000}
                                        disabled={!saved}
                                        onChange={(event) => { setNotes(event.target.value); setEditing(true); }}
                                        placeholder={t("notesPlaceholder")}
                                        className="field-sizing-content block max-h-[70vh] min-h-56 w-full resize-y rounded-xl border border-border bg-muted/30 px-4 py-3 text-base leading-6 text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-cyan-400/60 disabled:opacity-50 sm:text-sm"
                                    />
                                    <div className={cn("hidden min-w-0 rounded-xl border border-dashed border-border px-5 py-4", notes.trim() && "@min-[900px]:block")}>
                                        <p className="mb-3 text-xs font-medium text-muted-foreground">{t("preview")}</p>
                                        <MarkdownRenderer content={notes} density="compact" allowWidgets={false} allowImages={false} />
                                    </div>
                                </div>
                            ) : (
                                <div className="rounded-xl border border-border bg-muted/20 px-5 py-4">
                                    <MarkdownRenderer content={notes} density="compact" allowWidgets={false} allowImages={false} />
                                </div>
                            )}
                            {editing && <span className="block text-xs leading-5 text-muted-foreground">{t("formatHint")}</span>}
                            {notes.length > NOTES_READ_FIRST && <span className="block text-xs leading-5 text-muted-foreground">{t("notesLong", { count: NOTES_READ_FIRST })}</span>}
                        </div>
                        {saved && (editing || nameChanged || notesChanged || !saved.notes) && (
                            <div className="flex flex-wrap gap-2">
                                <Button type="submit" className="min-h-11" disabled={!saved || saving || nameTooShort || (!nameChanged && !notesChanged)}>{saving ? tc("saving") : tc("save")}</Button>
                                {saved && (editing || nameChanged) && <Button type="button" variant="ghost" className="min-h-11" disabled={saving} onClick={() => { setName(saved.name); setNotes(saved.notes); setEditing(false); }}>{tc("cancel")}</Button>}
                            </div>
                        )}
                    </form>
                )}
            </article>
        </section>
    );
}
