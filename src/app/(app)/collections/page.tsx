import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { requireCompanyAccess } from "@/lib/company-access";
import { canAdmin } from "@/lib/role-matrix";
import { listCollections, memberRecordCaller } from "@/lib/records";
import { listPacks, packApprovals } from "@/lib/packs";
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
export default async function CollectionsPage() {
    const access = await requireCompanyAccess("viewer").catch(() => null);
    if (!access) redirect("/login");
    const [collections, packs] = await Promise.all([
        listCollections(access.companyId, memberRecordCaller(access)),
        listPacks(access.companyId),
    ]);
    const t = await getTranslations("collections.list");
    return (
        <div className="mx-auto max-w-[1400px] space-y-6">
            <PageHeader eyebrow={t("eyebrow")} title={t("title")} description={t("description")} />
            <CollectionsHome
                collections={collections.map((c) => ({ key: c.key, name: c.name, pluralName: c.pluralName, description: c.description, recordCount: c.recordCount, packKey: c.packKey, packName: packs.find((p) => p.key === c.packKey)?.name ?? null }))}
                packs={packs.map((p) => ({ key: p.key, name: p.name, description: p.description, area: p.area ?? "operations", tryAsking: p.tryAsking ?? [], approvals: packApprovals(p), firstCollection: p.collectionKeys[0] ?? null, version: p.version, installedVersion: p.installedVersion, collectionNames: p.collections.map((c) => String(c.pluralName ?? c.name)), alsoInstalls: (p.requires ?? []).map((k) => packs.find((q) => q.key === k)).filter((q) => q && q.installedVersion === null).map((q) => q!.name), requiredBy: packs.filter((q) => q.installedVersion !== null && (q.requires ?? []).includes(p.key)).map((q) => q.name) }))}
                isAdmin={canAdmin(access.role)}
            />
            <RealtimeRefresh topics={["collections"]} />
        </div>
    );
}
