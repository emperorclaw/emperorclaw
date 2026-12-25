import { db } from "@/db";
import { customers, projectAreas, projects, tasks, incidents, approvals, pipelines } from "@/db/schema";
import { asc, eq, and, isNotNull, isNull, inArray } from "drizzle-orm";
import { getCompanyId, getValidatedServerSession } from "@/lib/auth";
import { getMemberScopeForSession, getScopedCustomerIds, isRestrictedMember } from "@/lib/member-scope";
import { notFound, redirect } from "next/navigation";
import { requireRole } from "@/lib/roles";
import { approvalViewsFor } from "@/lib/approval-access";
import { getTranslations } from "next-intl/server";
import { listAreaTypes, loadAreaAbouts, projectInScope } from "@/lib/areas";
import { roleGte } from "@/lib/role-matrix";
import { TypeWords } from "@/components/type-words";
import CustomersClient from "./customers-client";

/** Clients, products and the company's own types share one page: the same records, told apart by kind. */
export async function WorkPage({ kind, archived = false }: { kind: string; archived?: boolean }) {
    const companyId = await getCompanyId();
    if (!companyId) redirect("/login");

    const session = await getValidatedServerSession();
    const scope = session ? await getMemberScopeForSession(session) : null;
    const scopedCustomerIds = getScopedCustomerIds(scope);

    const types = await listAreaTypes(companyId);
    const type = types.find((candidate) => candidate.key === kind);
    if (!type && kind !== "client" && kind !== "product") notFound();
    const guard = await requireRole("viewer")().catch(() => null);
    if (!guard) redirect("/login");
    // Only admins bring something back, so only they see what is archived.
    const showArchived = archived && roleGte(guard.role, "admin");

    const customerConditions: any[] = [eq(customers.companyId, companyId), eq(customers.kind, kind), showArchived ? isNotNull(customers.deletedAt) : isNull(customers.deletedAt)];
    if (scopedCustomerIds) customerConditions.push(inArray(customers.id, scopedCustomerIds));

    const allCustomers = await db.select().from(customers).where(and(...customerConditions)).orderBy(asc(customers.name));
    const abouts = await loadAreaAbouts(companyId, allCustomers);
    const alsoAbout = await db.select({ projectId: projectAreas.projectId, areaId: projectAreas.areaId }).from(projectAreas).where(eq(projectAreas.companyId, companyId));
    const allProjects = await db.select().from(projects).where(and(eq(projects.companyId, companyId), isNull(projects.deletedAt)));
    const allTasks = await db.select().from(tasks).where(and(eq(tasks.companyId, companyId), isNull(tasks.deletedAt)));
    const allIncidents = await db.select().from(incidents).where(and(eq(incidents.companyId, companyId), isNull(incidents.deletedAt)));
    const allApprovals = await db.select().from(approvals).where(eq(approvals.companyId, companyId));
    const allPipelines = await db.select().from(pipelines).where(and(eq(pipelines.companyId, companyId), isNull(pipelines.deletedAt)));
    const t = await getTranslations(kind === "product" ? "products" : "customers");
    // Pending approvals as this person may see them (lib/approval-access.ts): no
    // private-chat ask they have no part in, and the rationale only for readers.
    const pendingRows = allApprovals.filter((approval) => approval.status === "pending");
    const approvalViews = await approvalViewsFor(guard, pendingRows);

    const customerSummaries = allCustomers.map((customer) => {
        const customerProjects = allProjects.filter((project) => project.customerId === customer.id);
        const projectIds = new Set(customerProjects.map((project) => project.id));
        const customerTasks = allTasks.filter((task) => projectIds.has(task.projectId));
        const customerIncidents = allIncidents.filter((incident) => projectIds.has(incident.projectId) && incident.status !== "resolved");
        const pendingApprovals = pendingRows.filter((approval) => approval.projectId && projectIds.has(approval.projectId) && approvalViews.get(approval.id)?.visible);
        // Only open work can be blocked; a finished task with stale dependencies is not.
        const blockedTasks = customerTasks.filter((task) => {
            if (["done", "failed", "dead_letter"].includes(task.state)) return false;
            if (task.state === "blocked") return true;
            const blockedBy = Array.isArray(task.blockedByTaskIds) ? task.blockedByTaskIds : [];
            return blockedBy.some((blockedId: string) => allTasks.some((otherTask) => otherTask.id === blockedId && otherTask.state !== "done"));
        });
        const reviewTasks = customerTasks.filter((task) => task.state === "review");
        const customerPipelines = allPipelines.filter((pipeline) => pipeline.customerId === customer.id || (pipeline.projectId && projectIds.has(pipeline.projectId)));

        const titleOf = (task: { inputJson: unknown; taskType: string }) => {
            const input = task.inputJson && typeof task.inputJson === "object" ? task.inputJson as Record<string, unknown> : {};
            return typeof input.title === "string" && input.title.trim() ? input.title.trim() : task.taskType;
        };
        // Older incident text names its task by raw id; people read titles.
        const incidentLabel = (incident: { summary: string; taskId: string | null; reasonCode: string }) => {
            const task = incident.taskId ? allTasks.find((row) => row.id === incident.taskId) : null;
            if (incident.reasonCode === "max_retries_exceeded") return task ? t("stoppedTaskNamed", { title: titleOf(task) }) : t("stoppedTask");
            return task ? incident.summary.replace(`Task ${task.id}`, `“${titleOf(task)}”`) : incident.summary;
        };
        const taskLink = (task: { id: string; projectId: string }) => `/projects?project=${task.projectId}&task=${task.id}`;
        // What "needs attention" means, item by item, each with where to fix it.
        const attention = [
            ...pendingApprovals.map((approval) => ({ kind: "approval", label: (approvalViews.get(approval.id)?.mayReadDetails && approval.rationale) || t("approvalRequested"), href: "/inbox?filter=decide" })),
            ...blockedTasks.map((task) => ({ kind: "blocked", label: titleOf(task), href: taskLink(task) })),
            ...customerIncidents.map((incident) => ({ kind: "incident", label: incidentLabel(incident), href: "/projects?attention=1" })),
            ...reviewTasks.map((task) => ({ kind: "review", label: titleOf(task), href: taskLink(task) })),
        ].filter((item, index, all) => all.findIndex((other) => other.kind === item.kind && other.label === item.label && other.href === item.href) === index).slice(0, 12);
        const projectList = customerProjects.map((project) => ({
            id: project.id,
            goal: project.goal,
            status: project.status,
            home: true,
            openTasks: customerTasks.filter((task) => task.projectId === project.id && ["inbox", "in_progress", "blocked", "review"].includes(task.state)).length,
        }));

        // Work filed elsewhere that also concerns this one. It never opens a project by itself.
        for (const link of alsoAbout) {
            const project = link.areaId === customer.id ? allProjects.find((candidate) => candidate.id === link.projectId) : undefined;
            if (project && projectInScope(scope, project)) projectList.push({ id: project.id, goal: project.goal, status: project.status, home: false, openTasks: allTasks.filter((task) => task.projectId === project.id && ["inbox", "in_progress", "blocked", "review"].includes(task.state)).length });
        }

        return {
            id: customer.id,
            name: customer.name,
            kind: customer.kind,
            access: customer.access,
            about: abouts.get(customer.id) ?? "",
            attention,
            projects: projectList,
            projectCount: customerProjects.length,
            taskCount: customerTasks.length,
            reviewCount: reviewTasks.length,
            blockedCount: blockedTasks.length,
            incidentCount: customerIncidents.length,
            pendingApprovalCount: pendingApprovals.length,
            pipelineCount: customerPipelines.length,
        };
    });

    return (
        <TypeWords kind={kind} words={type?.named ? { one: type.name, many: type.pluralName } : null}>
            <CustomersClient
                kind={kind}
                initialData={customerSummaries}
                showArchived={showArchived}
                canAdmin={roleGte(guard.role, "admin")}
                canAdd={roleGte(guard.role, "member") && !isRestrictedMember(scope)}
                canEdit={roleGte(guard.role, "member")}
                types={types.map(({ key, name, named }) => ({ key, name, named }))}
            />
        </TypeWords>
    );
}
