"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { IconArrowLeft, IconPlus, IconRefresh, IconSparkles, IconTrash } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { CharacterAvatar } from "@/components/character/character-avatar";
import type { AgentRoleTemplate } from "@/lib/agent-templates";
import { createClientRequestId } from "@/lib/client-request-id";
import { MAX_BRIEF_LENGTH, MAX_ROLE_LENGTH } from "@/lib/custom-agent";

/** One agent as the team step edits it. `key` is its role id, or custom-n for one you described. */
export type EditableAgent = {
    key: string;
    agentId: string;
    name: string;
    role: string;
    brief: string;
    teamId: string | null;
    custom: boolean;
    /** What was suggested, so an edit can be undone; null for an agent of your own. */
    suggested: { name: string; role: string; brief: string } | null;
};

type Team = { id: string; label: string };

/** Above the setup assistant, which sits above everything else. */
const LAYER = "z-[210]";

/**
 * Edit a suggested agent, or add one: describe your own, or pick a specialist.
 * Everything here is where the agent starts; it can all be changed later.
 */
export function SetupAgentDialog({ target, teams, addable, agentIds, onClose, onSave, onAddRole, onRemove }: {
    /** An agent to edit, or "add". */
    target: EditableAgent | "add" | null;
    teams: readonly Team[];
    addable: readonly AgentRoleTemplate[];
    agentIds: Readonly<Record<string, string>>;
    onClose: () => void;
    onSave: (agent: EditableAgent) => void;
    onAddRole: (role: string) => void;
    onRemove: (key: string) => void;
}) {
    return (
        <Dialog open={target !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
            <DialogContent overlayClassName={LAYER} className={`${LAYER} gap-0 p-0 sm:max-w-xl`}>
                {target !== null && (
                    <Body key={target === "add" ? "add" : target.key} target={target} teams={teams} addable={addable} agentIds={agentIds}
                        onClose={onClose} onSave={onSave} onAddRole={onAddRole} onRemove={onRemove} />
                )}
            </DialogContent>
        </Dialog>
    );
}

function Body({ target, teams, addable, agentIds, onClose, onSave, onAddRole, onRemove }: Omit<Parameters<typeof SetupAgentDialog>[0], "target"> & { target: EditableAgent | "add" }) {
    const t = useTranslations("onboarding.wizard.team.editor");
    const tRoles = useTranslations("agents.roles.templates");
    const [draft, setDraft] = useState<EditableAgent | null>(target === "add" ? null : target);
    const adding = target === "add";

    if (!draft) {
        return (
            <>
                <header className="px-6 pb-4 pt-6">
                    <DialogTitle className="text-lg font-semibold text-foreground">{t("addTitle")}</DialogTitle>
                    <DialogDescription className="mt-1 text-sm leading-6 text-muted-foreground">{t("addIntro")}</DialogDescription>
                </header>
                <div className="space-y-5 px-6 pb-6">
                    <button type="button"
                        onClick={() => setDraft({ key: "", agentId: createClientRequestId(), name: "", role: "", brief: "", teamId: teams[0]?.id ?? null, custom: true, suggested: null })}
                        className="flex min-h-16 w-full items-center gap-4 rounded-2xl border border-cyan-400/40 bg-cyan-400/[0.07] p-4 text-left transition-[background-color,scale] duration-100 hover:bg-cyan-400/[0.12] active:scale-[0.98]">
                        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-cyan-400/15 text-cyan-800 dark:text-cyan-200"><IconSparkles className="h-5 w-5" aria-hidden /></span>
                        <span className="min-w-0">
                            <span className="block text-sm font-semibold text-foreground">{t("own")}</span>
                            <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">{t("ownHint")}</span>
                        </span>
                    </button>
                    {addable.length > 0 && (
                        <div>
                            <h3 className="mb-2 text-sm font-medium text-foreground">{t("specialists")}</h3>
                            <ul className="divide-y divide-border overflow-hidden rounded-2xl border border-border">
                                {addable.map((role) => (
                                    <li key={role.id}>
                                        <button type="button" onClick={() => { onAddRole(role.id); onClose(); }} className="group flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50">
                                            <CharacterAvatar agentId={agentIds[role.id]} name="" decorative status="idle" size={40} />
                                            <span className="min-w-0 flex-1">
                                                <span className="block text-sm font-medium text-foreground">{tRoles(`${role.id as "boss"}.title`)}</span>
                                                <span className="mt-0.5 line-clamp-2 text-xs leading-5 text-muted-foreground">{tRoles(`${role.id as "boss"}.description`)}</span>
                                            </span>
                                            <IconPlus className="h-4 w-4 shrink-0 text-muted-foreground group-hover:text-foreground" aria-hidden />
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}
                </div>
            </>
        );
    }

    const set = (patch: Partial<EditableAgent>) => setDraft({ ...draft, ...patch });
    const ready = Boolean(draft.name.trim() && draft.role.trim() && draft.brief.trim());
    const s = draft.suggested;
    const edited = s !== null && (draft.name !== s.name || draft.role !== s.role || draft.brief !== s.brief);
    return (
        <form onSubmit={(event) => { event.preventDefault(); if (ready) { onSave(draft); onClose(); } }}>
            <header className="flex items-center gap-4 px-6 pb-5 pt-6">
                <span key={draft.agentId} className="ec-wake shrink-0"><CharacterAvatar agentId={draft.agentId} name="" decorative status="idle" size={76} /></span>
                <div className="min-w-0 pr-8">
                    <DialogTitle className="truncate text-lg font-semibold text-foreground">{adding ? draft.name.trim() || t("ownTitle") : t("editTitle", { name: draft.name.trim() || target.name })}</DialogTitle>
                    <DialogDescription className="sr-only">{t("changeLater")}</DialogDescription>
                    <Button type="button" variant="ghost" size="sm" className="-ml-3 mt-1 min-h-9 text-muted-foreground max-sm:min-h-11" onClick={() => set({ agentId: createClientRequestId() })}><IconRefresh className="h-4 w-4" aria-hidden />{t("newLook")}</Button>
                </div>
            </header>
            <div className="space-y-4 px-6 pb-5">
                <div className="grid gap-4 sm:grid-cols-2">
                    <label className="block space-y-1.5">
                        <span className="text-sm font-medium text-foreground">{t("name")}</span>
                        <Input autoFocus={adding} value={draft.name} maxLength={40} onChange={(e) => set({ name: e.target.value })} placeholder={t("namePlaceholder")} />
                    </label>
                    <label className="block space-y-1.5">
                        <span className="text-sm font-medium text-foreground">{t("role")}</span>
                        <Input value={draft.role} maxLength={MAX_ROLE_LENGTH} onChange={(e) => set({ role: e.target.value })} placeholder={t("rolePlaceholder")} />
                    </label>
                </div>
                <label className="block space-y-1.5">
                    <span className="text-sm font-medium text-foreground">{t("brief")}</span>
                    <textarea value={draft.brief} maxLength={MAX_BRIEF_LENGTH} rows={5} onChange={(e) => set({ brief: e.target.value })} placeholder={t("briefPlaceholder")}
                        className="block w-full resize-y rounded-xl border border-input bg-background px-3 py-2.5 text-base leading-6 text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 sm:text-sm" />
                    <span className="block text-xs leading-5 text-muted-foreground">{t("changeLater")}</span>
                </label>
                {draft.custom && teams.length > 0 && (
                    <div className="space-y-1.5">
                        <span id="setup-agent-team" className="text-sm font-medium text-foreground">{t("team")}</span>
                        <Select aria-labelledby="setup-agent-team" value={draft.teamId ?? ""} onChange={(e) => set({ teamId: e.target.value || null })} className="min-h-11 w-full rounded-xl border border-input bg-background px-3 text-sm text-foreground">
                            {teams.map((team) => <option key={team.id} value={team.id}>{team.label}</option>)}
                            <option value="">{t("noTeam")}</option>
                        </Select>
                    </div>
                )}
            </div>
            <footer className="flex flex-wrap items-center gap-2 border-t border-border px-6 py-4">
                {adding
                    ? <Button type="button" variant="ghost" onClick={() => setDraft(null)}><IconArrowLeft className="h-4 w-4" aria-hidden />{t("back")}</Button>
                    : <Button type="button" variant="ghost" className="text-muted-foreground" onClick={() => { onRemove(draft.key); onClose(); }}><IconTrash className="h-4 w-4" aria-hidden />{t("remove")}</Button>}
                {edited && s && <Button type="button" variant="ghost" className="text-muted-foreground" onClick={() => set(s)}>{t("reset")}</Button>}
                <Button type="submit" disabled={!ready} className="ml-auto">{adding ? t("add") : t("save")}</Button>
            </footer>
        </form>
    );
}
