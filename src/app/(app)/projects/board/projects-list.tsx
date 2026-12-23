"use client";

import { useTranslations } from "next-intl";
import { projectTitle } from "@/lib/project-title";
import { cn } from "@/lib/utils";
import { useBoardLabels } from "./board-labels";
import { STATUS_TONE } from "./project-header";

type ListProject = { id: string; goal?: unknown; name?: unknown; status?: string | null; customerId?: string | null; leadAgentId?: string | null };
type ListTask = { projectId: string; state: string };

/** Every project at a glance: goal, client, lead, progress. A row opens its tasks. */
export function ProjectsList({ projects, tasks, customerName, leadName, onOpen }: {
    projects: ListProject[];
    tasks: ListTask[];
    customerName: (projectId: string) => string | null;
    leadName: (agentId: string) => string;
    onOpen: (projectId: string) => void;
}) {
    const t = useTranslations("projects.projectsList");
    const labels = useBoardLabels();
    const counts = new Map<string, { open: number; done: number }>();
    for (const task of tasks) {
        const c = counts.get(task.projectId) ?? { open: 0, done: 0 };
        if (task.state === "done") c.done += 1; else c.open += 1;
        counts.set(task.projectId, c);
    }
    if (projects.length === 0) return <p className="px-1 py-8 text-center text-sm text-muted-foreground">{t("empty")}</p>;
    return (
        <div className="overflow-x-auto rounded-2xl border border-border">
            <table className="w-full min-w-[640px] text-sm">
                <thead className="bg-muted/30 text-left text-xs text-muted-foreground">
                    <tr>
                        <th scope="col" className="px-3 py-2 font-medium">{t("project")}</th>
                        <th scope="col" className="px-3 py-2 font-medium">{t("customer")}</th>
                        <th scope="col" className="px-3 py-2 font-medium">{t("lead")}</th>
                        <th scope="col" className="px-3 py-2 font-medium">{t("status")}</th>
                        <th scope="col" className="w-48 px-3 py-2 font-medium">{t("progress")}</th>
                    </tr>
                </thead>
                <tbody>
                    {projects.map((project) => {
                        const c = counts.get(project.id) ?? { open: 0, done: 0 };
                        const total = c.open + c.done;
                        const pct = total ? Math.round((c.done / total) * 100) : 0;
                        const status = project.status || "active";
                        return (
                            <tr key={project.id} className="cursor-pointer border-t border-border hover:bg-muted/30" onClick={() => onOpen(project.id)}>
                                <td className="max-w-80 truncate px-3 py-2">
                                    <button type="button" className="truncate text-left font-medium hover:underline" onClick={(e) => { e.stopPropagation(); onOpen(project.id); }}>{projectTitle(project).name}</button>
                                </td>
                                <td className="max-w-48 truncate px-3 py-2 text-muted-foreground">{customerName(project.id) ?? "—"}</td>
                                <td className="max-w-40 truncate px-3 py-2 text-muted-foreground">{project.leadAgentId ? leadName(project.leadAgentId) : "—"}</td>
                                <td className="px-3 py-2">
                                    <span className={cn("inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium", STATUS_TONE[status] ?? STATUS_TONE.active)}>{labels.projectStatus(status)}</span>
                                </td>
                                <td className="px-3 py-2">
                                    <div className="flex items-center gap-2">
                                        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted" aria-hidden>
                                            <div className="h-full rounded-full bg-emerald-400/70" style={{ width: `${pct}%` }} />
                                        </div>
                                        <span className="w-20 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{t("progressCount", { done: c.done, total })}</span>
                                    </div>
                                </td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
}
