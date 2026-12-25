"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { IconBuilding } from "@tabler/icons-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { TeamChannelCard } from "./team-channel-card";

/** Some connections read only the start of the notes (MCP_CONTEXT_NOTES_MAX_CHARS, lib/mcp-server/instructions.ts). */
const NOTES_READ_FIRST = 1500;

/** Settings → General (owners and admins): the company's name, what every agent reads about it, and its team channel. */
export function GeneralSettingsTab() {
    const t = useTranslations("settings.general");
    const tc = useTranslations("common");
    const router = useRouter();
    const [saved, setSaved] = useState<{ name: string; notes: string } | null>(null);
    const [name, setName] = useState("");
    const [notes, setNotes] = useState("");
    const [loadError, setLoadError] = useState(false);
    const [saving, setSaving] = useState(false);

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
            <article className="emperor-panel rounded-2xl p-4 sm:p-6">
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
                        <label className="block space-y-2">
                            <span className="text-sm font-medium text-foreground">{t("notes")}</span>
                            <span className="block text-xs leading-5 text-muted-foreground">{t("notesHint")}</span>
                            <textarea
                                value={notes}
                                maxLength={20_000}
                                disabled={!saved}
                                onChange={(event) => setNotes(event.target.value)}
                                placeholder={t("notesPlaceholder")}
                                rows={8}
                                className="block w-full resize-y rounded-xl border border-border bg-muted/30 px-3 py-2.5 text-base leading-6 text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-cyan-400/60 disabled:opacity-50 sm:text-sm"
                            />
                            {notes.length > NOTES_READ_FIRST && <span className="block text-xs leading-5 text-muted-foreground">{t("notesLong", { count: NOTES_READ_FIRST })}</span>}
                        </label>
                        <Button type="submit" className="min-h-11" disabled={!saved || saving || nameTooShort || (!nameChanged && !notesChanged)}>{saving ? tc("saving") : tc("save")}</Button>
                    </form>
                )}
            </article>
            <TeamChannelCard />
        </section>
    );
}
