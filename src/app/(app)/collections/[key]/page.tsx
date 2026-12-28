import { notFound, redirect } from "next/navigation";
import Link from "next/link";
import { IconChevronLeft } from "@tabler/icons-react";
import { getTranslations } from "next-intl/server";
import { requireCompanyAccess } from "@/lib/company-access";
import { canAdmin, canWrite } from "@/lib/role-matrix";
import { getCollection, listCollections, listRecords, memberRecordCaller, recordPageNames, removedCollectionKeys, RecordNotFoundError, type Collection, type RecordView } from "@/lib/records";
import { PageHeader } from "@/components/page-header";
import { RealtimeRefresh } from "@/lib/use-realtime";
import { CollectionView } from "./collection-client";
import { listGroups } from "@/lib/groups";
import { collectionGroup, packByKey } from "@/lib/packs";
import { validSort } from "@/lib/collection-table";

export const dynamic = "force-dynamic";

type Search = { q?: string; stage?: string; view?: string; archived?: string; sort?: string; dir?: string };

/**
 * One collection: a table (or, with a stage field, a board) of the records
 * this person may see, filtered from the URL, with the record dialog,
 * CSV import/export and (owners/admins) the field editor.
 */
export default async function CollectionPage({ params, searchParams }: { params: Promise<{ key: string }>; searchParams: Promise<Search> }) {
    const access = await requireCompanyAccess("viewer").catch(() => null);
    if (!access) redirect("/login");
    const { key } = await params;
    const sp = await searchParams;
    const caller = memberRecordCaller(access);
    let collection: Collection;
    try {
        collection = await getCollection(access.companyId, caller, key);
    } catch (error) {
        if (error instanceof RecordNotFoundError) notFound();
        throw error;
    }
    // A field pointing to a removed collection has nothing to choose from: out of the table and form, kept in the editor.
    const removed = await removedCollectionKeys(access.companyId, collection.fields.flatMap((f) => (f.type === "record" && f.target ? [f.target] : [])));
    const fields = collection.fields.map((f) => (f.type === "record" && f.target && removed.has(f.target) ? { ...f, hidden: true } : f));
    const sort = validSort(fields, sp.sort, sp.dir);
    const board = sp.view === "board" && collection.stageField;
    const where = !board && sp.stage && collection.stageField ? [{ field: collection.stageField, op: "eq", value: sp.stage }] : undefined;
    const page = await listRecords(access.companyId, caller, {
        collection: collection.key, where, search: sp.q || undefined, limit: 200,
        includeArchived: sp.archived === "1",
        sort: board ? [{ field: "updated_at", dir: "desc" }] : sort ? [sort] : undefined,
    });
    const [names, all] = await Promise.all([
        recordPageNames(access.companyId, access, collection, page.records),
        listCollections(access.companyId, caller),
    ]);
    const t = await getTranslations("collections.page");
    const slim = (r: RecordView) => ({ id: r.id, title: r.title, stage: r.stage, data: r.data, owner: { name: r.owner.name }, updatedAt: r.updatedAt, archived: r.archived });

    return (
        <div className="mx-auto max-w-[1400px] space-y-6">
            <div className="space-y-2">
            <Link href="/collections" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
                <IconChevronLeft className="h-4 w-4" aria-hidden />{t("back")}
            </Link>
            <PageHeader
                title={collection.pluralName}
                description={collection.description || undefined}
            />
            </div>
            <CollectionView
                collection={{
                    key: collection.key, name: collection.name, pluralName: collection.pluralName, description: collection.description,
                    fields,
                    editorFields: collection.fields, group: collectionGroup(collection), titleField: collection.titleField, stageField: collection.stageField, packKey: collection.packKey,
                    tryAsking: collection.packKey ? packByKey(collection.packKey)?.tryAsking : undefined,
                }}
                records={page.records.map(slim)}
                total={page.total}
                names={names}
                canEdit={canWrite(access.role)}
                canAdmin={canAdmin(access.role)}
                access={canAdmin(access.role) ? {
                    value: collection.access,
                    people: names.people.filter((p) => p.type === "user").map(({ id, name }) => ({ id, name })),
                    agents: names.people.filter((p) => p.type === "agent").map(({ id, name }) => ({ id, name })),
                    groups: (await listGroups(access.companyId)).map((g) => ({ id: g.id, name: g.title })),
                } : null}
                collectionKeys={all.map((c) => ({ key: c.key, name: c.name }))}
                groups={all.map(collectionGroup)}
            />
            <RealtimeRefresh topics={[`collection:${collection.id}`]} />
        </div>
    );
}
