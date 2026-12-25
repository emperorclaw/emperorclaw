import { and, eq, isNull, inArray } from "drizzle-orm";
import { redirect } from "next/navigation";
import { db } from "@/db";
import { agents, customers, projects } from "@/db/schema";
import { getCompanyId, getValidatedServerSession } from "@/lib/auth";
import { filterResourcesForMember, getMemberScopeForSession, getScopedAgentIds, getScopedCustomerIds, memberProjectCondition } from "@/lib/member-scope";
import { listScopedResources, resolveResourceScope } from "@/lib/resources";
import { requireRole } from "@/lib/roles";
import { canAdmin } from "@/lib/role-matrix";
import ResourcesClient from "./resources-client";
import { splitProjectTitle } from "@/lib/project-title";

export const dynamic = "force-dynamic";

export default async function ResourcesPage({ searchParams }: { searchParams: Promise<{ resource?: string }> }) {
    const { resource: requestedResource } = await searchParams;
    const companyId = await getCompanyId();
    if (!companyId) redirect("/login");

    const session = await getValidatedServerSession();
    const guard = await requireRole("viewer")().catch(() => null);
    const scope = session ? await getMemberScopeForSession(session) : null;
    const scopedAgentIds = getScopedAgentIds(scope);
    const scopedCustomerIds = getScopedCustomerIds(scope);

    const [initialResources, customerRows, projectRows, agentRows] = await Promise.all([
        listScopedResources({ companyId }).then((rows) => filterResourcesForMember(companyId, scope, rows)),
        scopedCustomerIds
            ? db.select({ id: customers.id, name: customers.name }).from(customers).where(and(eq(customers.companyId, companyId), inArray(customers.id, scopedCustomerIds)))
            : db.select({ id: customers.id, name: customers.name }).from(customers).where(eq(customers.companyId, companyId)),
        db.select({ id: projects.id, goal: projects.goal }).from(projects).where(and(eq(projects.companyId, companyId), isNull(projects.deletedAt), memberProjectCondition(scope, { id: projects.id, customerId: projects.customerId }))),
        scopedAgentIds
            ? db.select({ id: agents.id, name: agents.name }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.deletedAt), inArray(agents.id, scopedAgentIds)))
            : db.select({ id: agents.id, name: agents.name }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.deletedAt))),
    ]);

    return (
        <ResourcesClient
            requestedResource={requestedResource}
            initialResources={[...initialResources].sort((a, b) => Number(b.id === requestedResource) - Number(a.id === requestedResource)).map((resource) => ({
                ...resource,
                ...resolveResourceScope(resource),
                // A credential never travels to the browser, whoever is looking.
                secretText: "",
            }))}
            customers={customerRows}
            projects={projectRows.map((project) => ({ id: project.id, name: splitProjectTitle(project.goal).name }))}
            agents={agentRows}
            isAdmin={guard !== null && canAdmin(guard.role)}
        />
    );
}
