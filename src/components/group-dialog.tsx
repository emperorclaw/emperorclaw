"use client";

import { useMemo, useState } from "react";
import { IconCheck, IconRobot, IconSearch, IconTrash, IconUser, IconUsersGroup } from "@tabler/icons-react";
import { useTranslations } from "next-intl";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { agentAvatarSrc } from "@/lib/avatar";
import { teamCoordinator } from "@/lib/team-coordination";
import { GROUP_ICONS, GroupIcon } from "@/components/group-icon";
import { Select } from "@/components/ui/select";
import { shortRole } from "@/lib/short-role";

export type GroupDialogAgent = { id: string; name: string; role: string | null; avatarUrl: string | null; status: string };
export type GroupDialogHuman = { id: string; name: string };
export type GroupDialogGroup = {
    id: string;
    title: string;
    description: string | null;
    icon?: string | null;
    members: { kind: "agent" | "human"; id: string; name: string; role: string }[];
};

// The title and description are saved as the group's name and purpose (agents read them), so they stay
// English; only the button label is translated (groups.templates.{id}).
const TEMPLATES = [
    { id: "development", title: "Development team", icon: "💻", description: "Build, review, and test features. Devs implement, the tester verifies, and blockers are raised here." },
    { id: "marketing", title: "Marketing", icon: "📣", description: "Campaigns, content, and launch coordination." },
    { id: "support", title: "Support", icon: "🛟", description: "Customer issues, escalations, and follow-ups." },
] as const;

function avatarFor(agent: GroupDialogAgent) {
    return agentAvatarSrc(agent);
}

/**
 * Create a group, or manage an existing one (rename, purpose, members,
 * archive). Members are picked from the company's agents and humans; you are
 * added automatically when you create a group.
 */
export function GroupDialog({
    open,
    onOpenChange,
    agents,
    humans,
    currentUserId,
    group,
    onSaved,
    onArchived,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    agents: GroupDialogAgent[];
    humans: GroupDialogHuman[];
    currentUserId: string | null;
    group?: GroupDialogGroup | null;
    onSaved: (groupId: string) => void;
    onArchived?: (groupId: string) => void;
}) {
    const t = useTranslations("groups");
    const editing = Boolean(group);
    const initialAgents = useMemo(() => new Set(group?.members.filter((m) => m.kind === "agent").map((m) => m.id) ?? []), [group]);
    const initialHumans = useMemo(() => new Set(group?.members.filter((m) => m.kind === "human").map((m) => m.id) ?? []), [group]);

    const [title, setTitle] = useState(group?.title ?? "");
    const [description, setDescription] = useState(group?.description ?? "");
    const [icon, setIcon] = useState<string | null>(group?.icon ?? null);
    const [agentIds, setAgentIds] = useState<Set<string>>(new Set(initialAgents));
    const [humanIds, setHumanIds] = useState<Set<string>>(new Set(initialHumans));
    const initialCoordinator = teamCoordinator(group?.members ?? []);
    const [coordinator, setCoordinator] = useState(initialCoordinator ? `${initialCoordinator.kind}:${initialCoordinator.id}` : "");
    const selectedCoordinator = coordinator && (coordinator.startsWith("agent:") ? agentIds.has(coordinator.slice(6)) : humanIds.has(coordinator.slice(6)) || (!editing && coordinator.slice(6) === currentUserId)) ? coordinator : "";
    const coordinatorRef = selectedCoordinator ? { kind: selectedCoordinator.startsWith("agent:") ? "agent" : "human", id: selectedCoordinator.slice(6) } : null;
    const [query, setQuery] = useState("");
    const [saving, setSaving] = useState(false);
    const [confirmArchive, setConfirmArchive] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const q = query.trim().toLowerCase();
    const visibleAgents = agents.filter((a) => !q || a.name.toLowerCase().includes(q) || (a.role || "").toLowerCase().includes(q));
    const visibleHumans = humans.filter((h) => h.id !== currentUserId && (!q || h.name.toLowerCase().includes(q)));

    const toggle = (set: Set<string>, setter: (s: Set<string>) => void, id: string) => {
        const next = new Set(set);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        setter(next);
    };

    const call = async (url: string, method: string, body?: unknown) => {
        const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || t("somethingWrong"));
        return data;
    };

    const save = async () => {
        if (!title.trim()) {
            setError(t("nameRequired"));
            return;
        }
        setSaving(true);
        setError(null);
        try {
            if (!group) {
                const data = await call("/api/groups", "POST", {
                    title,
                    description,
                    icon,
                    agentIds: [...agentIds],
                    humanUserIds: [...humanIds],
                    coordinator: coordinatorRef,
                });
                onSaved(data.group.id);
            } else {
                if (title.trim() !== group.title || (description.trim() || null) !== (group.description || null) || (icon ?? null) !== (group.icon ?? null)) {
                    await call(`/api/groups/${group.id}`, "PATCH", { title, description, icon: icon ?? "" });
                }
                const addAgents = [...agentIds].filter((id) => !initialAgents.has(id));
                const addHumans = [...humanIds].filter((id) => !initialHumans.has(id));
                if (addAgents.length || addHumans.length) {
                    await call(`/api/groups/${group.id}/members`, "POST", { agentIds: addAgents, humanUserIds: addHumans });
                }
                for (const id of [...initialAgents].filter((id) => !agentIds.has(id))) {
                    await call(`/api/groups/${group.id}/members`, "DELETE", { kind: "agent", id });
                }
                for (const id of [...initialHumans].filter((id) => !humanIds.has(id))) {
                    await call(`/api/groups/${group.id}/members`, "DELETE", { kind: "human", id });
                }
                const oldCoordinator = initialCoordinator ? `${initialCoordinator.kind}:${initialCoordinator.id}` : "";
                if (selectedCoordinator !== oldCoordinator) await call(`/api/groups/${group.id}`, "PATCH", { coordinator: coordinatorRef });
                onSaved(group.id);
            }
            onOpenChange(false);
        } catch (e) {
            setError(e instanceof Error ? e.message : t("saveFailed"));
        } finally {
            setSaving(false);
        }
    };

    const archive = async () => {
        if (!group) return;
        setSaving(true);
        try {
            await call(`/api/groups/${group.id}`, "DELETE");
            onArchived?.(group.id);
            onOpenChange(false);
        } catch (e) {
            setError(e instanceof Error ? e.message : t("archiveFailed"));
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
                <div className="border-b border-zinc-800 px-5 pb-4 pt-5">
                    <DialogTitle className="flex items-center gap-2 text-base">
                        <IconUsersGroup className="h-5 w-5 text-cyan-300" />
                        {editing ? t("manageTitle") : t("newTitle")}
                    </DialogTitle>
                    <DialogDescription className="mt-1 text-xs">
                        {t("description")}
                    </DialogDescription>
                </div>

                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
                    {!editing && (
                        <div className="flex flex-wrap gap-1.5">
                            {TEMPLATES.map((template) => (
                                <button
                                    key={template.id}
                                    type="button"
                                    onClick={() => { setTitle(template.title); setDescription(template.description); setIcon(template.icon); }}
                                    className="min-h-11 rounded-full border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 transition-colors hover:border-cyan-400/50 hover:bg-cyan-400/10 hover:text-cyan-100"
                                >
                                    {t(`templates.${template.id}`)}
                                </button>
                            ))}
                        </div>
                    )}
                    <div>
                        <span className="text-xs font-medium text-zinc-400">{t("icon")}</span>
                        <div className="mt-1 flex flex-wrap gap-1.5" role="radiogroup" aria-label={t("iconLabel")}>
                            <button type="button" role="radio" aria-checked={!icon} onClick={() => setIcon(null)} title={t("defaultIcon")}
                                className={cn("grid h-11 w-11 place-items-center rounded-lg border transition-colors", !icon ? "border-cyan-400/60 bg-cyan-400/10 text-cyan-200" : "border-zinc-800 text-zinc-500 hover:border-zinc-600")}>
                                <GroupIcon className="h-4 w-4" />
                            </button>
                            {GROUP_ICONS.map((emoji) => (
                                <button key={emoji} type="button" role="radio" aria-checked={icon === emoji} onClick={() => setIcon(emoji)}
                                    className={cn("grid h-11 w-11 place-items-center rounded-lg border text-lg transition-colors", icon === emoji ? "border-cyan-400/60 bg-cyan-400/10" : "border-zinc-800 hover:border-zinc-600")}>
                                    {emoji}
                                </button>
                            ))}
                        </div>
                    </div>
                    <label className="block">
                        <span className="text-xs font-medium text-zinc-400">{t("name")}</span>
                        <input
                            value={title}
                            onChange={(e) => setTitle(e.target.value)}
                            maxLength={80}
                            placeholder={t("namePlaceholder")}
                            className="mt-1 h-11 w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 text-base text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-cyan-400/60"
                        />
                    </label>
                    <label className="block">
                        <span className="text-xs font-medium text-zinc-400">{t("purpose")} <span className="text-zinc-600">{t("purposeHint")}</span></span>
                        <textarea
                            value={description}
                            onChange={(e) => setDescription(e.target.value)}
                            maxLength={600}
                            rows={2}
                            placeholder={t("purposePlaceholder")}
                            className="mt-1 w-full resize-none rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-base text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-cyan-400/60"
                        />
                    </label>

                    <div>
                        <div className="mb-1.5 flex items-center justify-between">
                            <span className="text-xs font-medium text-zinc-400">{t("members")}</span>
                            <span className="text-[11px] text-zinc-500">{t("memberCounts", { agents: agentIds.size, humans: humanIds.size + (editing ? 0 : 1) })}</span>
                        </div>
                        <div className="relative mb-2">
                            <IconSearch className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
                            <input
                                value={query}
                                onChange={(e) => setQuery(e.target.value)}
                                placeholder={t("findPlaceholder")}
                                aria-label={t("findLabel")}
                                className="h-11 w-full rounded-lg border border-zinc-800 bg-zinc-950 pl-9 pr-3 text-base text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-cyan-400/60"
                            />
                        </div>
                        <div className="max-h-64 space-y-0.5 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/60 p-1">
                            {visibleAgents.map((agent) => {
                                const selected = agentIds.has(agent.id);
                                return (
                                    <button
                                        key={agent.id}
                                        type="button"
                                        role="checkbox"
                                        aria-checked={selected}
                                        onClick={() => toggle(agentIds, setAgentIds, agent.id)}
                                        className={cn("flex min-h-11 w-full items-center gap-3 rounded-md px-2 py-1.5 text-left transition-colors", selected ? "bg-cyan-400/10" : "hover:bg-zinc-900")}
                                    >
                                        {/* eslint-disable-next-line @next/next/no-img-element */}
                                        <img src={avatarFor(agent)} alt="" className="h-7 w-7 shrink-0 rounded-lg border border-zinc-800 object-cover" />
                                        <span className="min-w-0 flex-1">
                                            <span className="block truncate text-sm text-zinc-100">{agent.name}</span>
                                            <span className="block truncate text-[11px] text-zinc-500">{shortRole(agent.role) || t("agent")}</span>
                                        </span>
                                        <IconRobot className="h-3.5 w-3.5 shrink-0 text-zinc-600" />
                                        <span className={cn("flex h-5 w-5 shrink-0 items-center justify-center rounded-md border", selected ? "border-cyan-400 bg-cyan-400 text-cyan-950" : "border-zinc-700")}>
                                            {selected && <IconCheck className="h-3.5 w-3.5" />}
                                        </span>
                                    </button>
                                );
                            })}
                            {visibleHumans.map((human) => {
                                const selected = humanIds.has(human.id);
                                return (
                                    <button
                                        key={human.id}
                                        type="button"
                                        role="checkbox"
                                        aria-checked={selected}
                                        onClick={() => toggle(humanIds, setHumanIds, human.id)}
                                        className={cn("flex min-h-11 w-full items-center gap-3 rounded-md px-2 py-1.5 text-left transition-colors", selected ? "bg-cyan-400/10" : "hover:bg-zinc-900")}
                                    >
                                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-800 text-zinc-400">
                                            <IconUser className="h-4 w-4" />
                                        </span>
                                        <span className="min-w-0 flex-1 truncate text-sm text-zinc-100">{human.name}</span>
                                        <span className={cn("flex h-5 w-5 shrink-0 items-center justify-center rounded-md border", selected ? "border-cyan-400 bg-cyan-400 text-cyan-950" : "border-zinc-700")}>
                                            {selected && <IconCheck className="h-3.5 w-3.5" />}
                                        </span>
                                    </button>
                                );
                            })}
                            {visibleAgents.length + visibleHumans.length === 0 && (
                                <div className="px-3 py-6 text-center text-xs text-zinc-500">{t("noMatches", { query })}</div>
                            )}
                        </div>
                        {!editing && <p className="mt-1.5 text-[11px] text-zinc-500">{t("autoAdded")}</p>}
                    </div>
                    <label className="block">
                        <span className="text-sm font-medium text-zinc-300">{t("coordinator")} <span className="font-normal text-zinc-500">{t("optional")}</span></span>
                        <Select value={selectedCoordinator} onChange={(e) => setCoordinator(e.target.value)} className="mt-2 min-h-11 w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 text-base text-zinc-100 focus:outline-none focus:ring-2 focus:ring-cyan-400/60">
                            <option value="">{t("noCoordinator")}</option>
                            {agents.filter((a) => agentIds.has(a.id)).map((a) => <option key={a.id} value={`agent:${a.id}`}>{t("agentOption", { name: a.name })}</option>)}
                            {humans.filter((h) => humanIds.has(h.id) || (!editing && h.id === currentUserId)).map((h) => <option key={h.id} value={`human:${h.id}`}>{t("humanOption", { name: h.name })}</option>)}
                        </Select>
                        <span className="mt-1.5 block text-xs leading-relaxed text-zinc-400">{t("coordinatorHint")}</span>
                    </label>
                    {error && <div role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">{error}</div>}
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800 px-5 py-3">
                    {editing && (
                        confirmArchive ? (
                            <span className="flex items-center gap-2 text-xs text-zinc-400">
                                {t("archiveConfirm")}
                                <button type="button" onClick={archive} disabled={saving} className="rounded-md bg-rose-500/15 px-2 py-1 font-medium text-rose-200 hover:bg-rose-500/25">{t("archive")}</button>
                                <button type="button" onClick={() => setConfirmArchive(false)} className="rounded-md px-2 py-1 text-zinc-400 hover:text-zinc-200">{t("keep")}</button>
                            </span>
                        ) : (
                            <button type="button" onClick={() => setConfirmArchive(true)} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-zinc-500 hover:bg-rose-500/10 hover:text-rose-300">
                                <IconTrash className="h-3.5 w-3.5" /> {t("archive")}
                            </button>
                        )
                    )}
                    <span className="flex-1" />
                    <button type="button" onClick={() => onOpenChange(false)} className="rounded-lg px-3 py-2 text-sm text-zinc-400 hover:text-zinc-100">{t("cancel")}</button>
                    <button
                        type="button"
                        onClick={save}
                        disabled={saving || !title.trim()}
                        className="rounded-lg bg-cyan-400 px-4 py-2 text-sm font-semibold text-cyan-950 transition-colors hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        {saving ? t("saving") : editing ? t("save") : t("create")}
                    </button>
                </div>
            </DialogContent>
        </Dialog>
    );
}
