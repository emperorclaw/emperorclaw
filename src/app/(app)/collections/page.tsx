import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { requireCompanyAccess } from "@/lib/company-access";
import { canAdmin } from "@/lib/role-matrix";
import { listCollections, memberRecordCaller } from "@/lib/records";
import { collectionGroup, listPacks, packApprovals, type PackStatus } from "@/lib/packs";
import type { PackCard } from "@/components/collections/pack-browser";
import { PageHeader } from "@/components/page-header";
import { RealtimeRefresh } from "@/lib/use-realtime";
import { CollectionsHome } from "./collections-client";

export const dynamic = "force-dynamic";

/**
 * Collections: the company's own typed lists (deals, contacts, invoices…).
 * Agents fill and move records through the tools; people work them here.
 * Packs install a ready-made set (collections, a view, the rules agents
 * follow) in one step.
 */
export default async function CollectionsPage({ searchParams }: { searchParams: Promise<{ packs?: string }> }) {
    const access = await requireCompanyAccess("viewer").catch(() => null);
    if (!access) redirect("/login");
    const isAdmin = canAdmin(access.role);
    const [all, packs] = await Promise.all([
        listCollections(access.companyId, memberRecordCaller(access), { includeArchived: isAdmin }),
        listPacks(access.companyId),
    ]);
    const collections = all.filter((c) => !c.archived);
    // Removed ones can come back, unless another collection has taken the key; the latest wins.
    const removed = [...new Map(all.filter((c) => c.archived && !collections.some((live) => live.key === c.key))
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).map((c) => [c.key, c])).values()].sort((a, b) => a.pluralName.localeCompare(b.pluralName));
    const t = await getTranslations("collections.list");
    const { packs: browse } = await searchParams;
    return (
        <div className="mx-auto max-w-[1400px] space-y-6">
            <PageHeader eyebrow={t("eyebrow")} title={t("title")} description={t("description")} />
            <CollectionsHome
                collections={collections.map((c) => ({ key: c.key, name: c.name, pluralName: c.pluralName, description: c.description, recordCount: c.recordCount, group: collectionGroup(c) }))}
                removed={removed.map((c) => ({ id: c.id, name: c.pluralName, recordCount: c.recordCount }))}
                packs={packs.map((p) => packCard(p, packs))}
                initialBrowse={browse ?? null}
                isAdmin={isAdmin}
            />
            <RealtimeRefresh topics={["collections"]} />
        </div>
    );
}

type Stage = { value?: string; label?: string; requiresApproval?: boolean; terminal?: boolean };
type Field = { key: string; type?: string; options?: Stage[] };

/** What the pack browser shows: the pack, its lists with their stages, and how it relates to the others. */
function packCard(p: PackStatus, all: PackStatus[]): PackCard {
    return {
        key: p.key, name: p.name, tagline: p.tagline ?? "", description: p.description, keywords: p.keywords ?? [], area: p.area ?? "operations",
        tryAsking: p.tryAsking ?? [], approvals: packApprovals(p), firstCollection: p.collectionKeys[0] ?? null, version: p.version, installedVersion: p.installedVersion,
        collectionNames: p.collections.map((c) => String(c.pluralName ?? c.name)),
        collections: p.collections.map((c) => {
            const fields = (c.fields ?? []) as Field[];
            const stage = c.stageField ? fields.find((f) => f.key === c.stageField) : fields.find((f) => f.type === "stage");
            return { name: String(c.pluralName ?? c.name), stages: (stage?.options ?? []).map((o) => ({ label: String(o.label ?? o.value), approval: !!o.requiresApproval, terminal: !!o.terminal })) };
        }),
        views: (p.views ?? []).map((v) => v.title),
        alsoInstalls: (p.requires ?? []).map((k) => all.find((q) => q.key === k)).filter((q) => q && q.installedVersion === null).map((q) => q!.name),
        requiredBy: all.filter((q) => q.installedVersion !== null && (q.requires ?? []).includes(p.key)).map((q) => q.name),
    };
}
