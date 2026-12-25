/**
 * What an agent should know before working on a task, project or area: the
 * Knowledge Base notes of the company, the project, its home area and the
 * areas it is also about. Notes marked "always read" come with their text,
 * within a size limit; every other note is listed by title, so the agent knows
 * it exists and can open it. Only notes the agent may read, and nothing of an
 * area it was not given (a project alone shows its home's name).
 */
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { customers, projectAreas, projects, scopedResources, tasks } from "@/db/schema";
import { mcpMayUseCustomer, mcpMayUseProject, mcpMayUseResource, type McpAgentAccess } from "@/lib/mcp-access";

export const WORK_CONTEXT_MAX_CHARS = 16_000;
export const WORK_CONTEXT_MAX_LISTED = 60;
const NOTE_MAX_CHARS = 6_000;

type Ref = { id: string; name: string; type: string };
export type WorkContext = {
    project: { id: string; name: string } | null;
    /** What the project is filed under; `readable: false` = this agent only gets its name. */
    home: (Ref & { readable: boolean }) | null;
    alsoAbout: Ref[];
    /** Read these first. */
    read: { id: string; title: string; about: string; text: string; cut: boolean }[];
    /** Also written down: open with get_knowledge_note when relevant. */
    available: { id: string; title: string; about: string; summary: string }[];
    more: number;
};

export async function buildWorkContext(companyId: string, access: McpAgentAccess, target: { taskId?: string | null; projectId?: string | null; areaId?: string | null }): Promise<WorkContext | null> {
    let projectId = target.projectId ?? null;
    if (target.taskId) {
        const [task] = await db.select({ projectId: tasks.projectId }).from(tasks).where(and(eq(tasks.companyId, companyId), eq(tasks.id, target.taskId), isNull(tasks.deletedAt))).limit(1);
        projectId = task?.projectId ?? null;
        if (!projectId) return null;
    }
    let project: { id: string; name: string; customerId: string | null } | null = null;
    if (projectId) {
        if (!mcpMayUseProject(access, projectId)) return null;
        const [row] = await db.select({ id: projects.id, name: projects.goal, customerId: projects.customerId }).from(projects).where(and(eq(projects.companyId, companyId), eq(projects.id, projectId), isNull(projects.deletedAt))).limit(1);
        if (!row) return null;
        project = row;
    } else if (!target.areaId || !mcpMayUseCustomer(access, target.areaId)) return null;

    const homeId = project ? project.customerId : target.areaId!;
    const linked = project ? (await db.select({ id: projectAreas.areaId }).from(projectAreas).where(and(eq(projectAreas.companyId, companyId), eq(projectAreas.projectId, project.id)))).map((r) => r.id) : [];
    const areaIds = [...new Set([homeId, ...linked].filter((id): id is string => Boolean(id)))];
    const areas = areaIds.length ? await db.select({ id: customers.id, name: customers.name, type: customers.kind }).from(customers).where(and(eq(customers.companyId, companyId), inArray(customers.id, areaIds), isNull(customers.deletedAt))) : [];
    const homeRow = areas.find((a) => a.id === homeId) ?? null;
    if (!project && !homeRow) return null;
    const home = homeRow ? { ...homeRow, readable: mcpMayUseCustomer(access, homeRow.id) } : null;
    const alsoAbout = areas.filter((a) => a.id !== homeId && mcpMayUseCustomer(access, a.id));
    const readable = [...(home?.readable ? [home] : []), ...alsoAbout];

    // Company notes reach every session already (lean-context.ts); here only the ones about this work.
    const scopes: (SQL | undefined)[] = [
        project ? and(eq(scopedResources.scopeType, "project"), eq(scopedResources.scopeId, project.id)) : undefined,
        readable.length ? and(eq(scopedResources.scopeType, "customer"), inArray(scopedResources.scopeId, readable.map((a) => a.id))) : undefined,
    ].filter(Boolean);
    const rows = scopes.length ? (await db.select({
        id: scopedResources.id, name: scopedResources.name, displayName: scopedResources.displayName, summary: scopedResources.summary, inject: scopedResources.inject,
        scopeType: scopedResources.scopeType, scopeId: scopedResources.scopeId, updatedAt: scopedResources.updatedAt,
        text: sql<string>`CASE WHEN ${scopedResources.inject} = 'always' THEN left(${scopedResources.configText}, ${NOTE_MAX_CHARS + 1}) ELSE '' END`,
    }).from(scopedResources).where(and(eq(scopedResources.companyId, companyId), eq(scopedResources.resourceType, "knowledge_base"), eq(scopedResources.status, "active"), isNull(scopedResources.deletedAt), or(...scopes)))
        .orderBy(desc(scopedResources.updatedAt)).limit(300)).filter((row) => mcpMayUseResource(access, row)) : [];

    // Closest first: the project, its home, then what it is also about.
    const rank = (row: { scopeType: string; scopeId: string | null }) => row.scopeType === "project" ? 0 : row.scopeId === homeId ? 1 : 2;
    rows.sort((a, b) => rank(a) - rank(b));
    const about = (row: { scopeType: string; scopeId: string | null }) => row.scopeType === "project" ? project!.name : areas.find((a) => a.id === row.scopeId)?.name ?? "";
    const read: WorkContext["read"] = [];
    const listed: WorkContext["available"] = [];
    let left = WORK_CONTEXT_MAX_CHARS;
    for (const row of rows) {
        const title = row.displayName || row.name;
        if (row.inject === "always" && left > 200) {
            const text = row.text.slice(0, Math.min(NOTE_MAX_CHARS, left));
            left -= text.length;
            read.push({ id: row.id, title, about: about(row), text, cut: text.length < row.text.length });
        } else listed.push({ id: row.id, title, about: about(row), summary: row.summary ?? "" });
    }
    return {
        project: project ? { id: project.id, name: project.name } : null, home, alsoAbout, read,
        available: listed.slice(0, WORK_CONTEXT_MAX_LISTED), more: Math.max(0, listed.length - WORK_CONTEXT_MAX_LISTED),
    };
}
