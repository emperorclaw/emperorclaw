// Packs (typed-records, design §12): a versioned manifest of collections, a
// dashboard view and knowledge notes, installed in one step from Settings or
// the Collections page. Every part goes through the same service the tools
// use (defineCollection, createView, createScopedResource) and upserts by key
// or title, so installing twice changes nothing and an upgrade only adds.
//
// Agents do not call this: they follow the pack's skill
// (clawhub/packs/<key>/SKILL.md), which uses define_collection and friends,
// so a person approves the structural change once.

import { and, count, desc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { db } from "@/db";
import { collections, records, scopedResources, views } from "@/db/schema";
import { defineCollection, RecordRefusedError, setCollectionArchived, type RecordCaller } from "@/lib/records";
import { createView, memberViewCaller, setViewArchived } from "@/lib/views";
import { archiveScopedResource, createScopedResource } from "@/lib/resources";
import { OTHER_GROUP } from "@/lib/collection-groups";
import crm from "@/content/packs/crm.json";
import invoices from "@/content/packs/invoices.json";
import delivery from "@/content/packs/delivery.json";
import time from "@/content/packs/time.json";
import vendors from "@/content/packs/vendors.json";
import support from "@/content/packs/support.json";
import people from "@/content/packs/people.json";
import hiring from "@/content/packs/hiring.json";
import spend from "@/content/packs/spend.json";
import privacy from "@/content/packs/privacy.json";
import security from "@/content/packs/security.json";
import content from "@/content/packs/content.json";
import product from "@/content/packs/product.json";

export type PackManifest = {
    key: string;
    version: number;
    name: string;
    description: string;
    /** One line for the pack list. */
    tagline?: string;
    /** Words people search for that the name and description may not say (GDPR, PTO, ATS…). */
    keywords?: string[];
    /** Where it sits in the gallery: sales, product, marketing, finance, people or operations. */
    area?: string;
    /** Things to ask an agent once it is installed, shown to people as examples. */
    tryAsking?: string[];
    /** Packs installed first, because a collection here points into them. */
    requires?: string[];
    collections: Record<string, unknown>[];
    views?: { title: string; description?: string; panels: unknown[] }[];
    knowledgeNotes?: { name: string; folder?: string; inject?: string; content: string }[];
};

export const PACKS: readonly PackManifest[] = [crm as PackManifest, product as PackManifest, invoices as PackManifest, delivery as PackManifest, time as PackManifest, vendors as PackManifest, support as PackManifest, people as PackManifest, hiring as PackManifest, spend as PackManifest, privacy as PackManifest, security as PackManifest, content as PackManifest];

/** The group a collection sits under: the one chosen for it, else its pack's, else Other. */
export function collectionGroup(c: { category: string | null; packKey: string | null }): string {
    return c.category ?? (c.packKey ? packByKey(c.packKey)?.area : null) ?? OTHER_GROUP;
}

/** "Collection: Stage" for every stage that needs a person's approval. */
export function packApprovals(p: PackManifest): string[] {
    const out: string[] = [];
    for (const c of p.collections) {
        const fields = (c.fields ?? []) as { key: string; type?: string; options?: unknown[] }[];
        const stage = c.stageField ? fields.find((f) => f.key === c.stageField) : fields.find((f) => f.type === "stage");
        for (const o of stage?.options ?? []) {
            if (o && typeof o === "object" && (o as { requiresApproval?: boolean }).requiresApproval) out.push(`${String(c.name)}: ${String((o as { label?: string }).label)}`);
        }
    }
    return out;
}

export function packByKey(key: string): PackManifest | null {
    return PACKS.find((p) => p.key === key) ?? null;
}

export type PackStatus = PackManifest & { installedVersion: number | null; collectionKeys: string[] };

/** Every pack with the version this company has installed (null = not installed). */
export async function listPacks(companyId: string): Promise<PackStatus[]> {
    const rows = await db.select({ packKey: collections.packKey, packVersion: collections.packVersion }).from(collections)
        .where(and(eq(collections.companyId, companyId), isNull(collections.archivedAt)));
    return PACKS.map((p) => {
        const versions = rows.filter((r) => r.packKey === p.key).map((r) => r.packVersion ?? 0);
        return {
            ...p,
            installedVersion: versions.length ? Math.min(...versions) : null,
            collectionKeys: p.collections.map((c) => String(c.key)),
        };
    });
}

export type PackInstallResult = { pack: string; version: number; requiredInstalled: string[]; collections: { key: string; created: boolean; changed: boolean }[]; viewsCreated: string[]; notesCreated: string[]; restored: string[] };
type Person = { userId: string; role: Parameters<typeof memberViewCaller>[0]["role"] };

/** Install or upgrade a pack for a person (owners/admins; the route checks the role). */
export async function applyPack(companyId: string, person: Person, key: string): Promise<PackInstallResult> {
    return applyPackInner(companyId, person, key, new Set());
}

async function applyPackInner(companyId: string, person: { userId: string; role: Parameters<typeof memberViewCaller>[0]["role"] }, key: string, seen: Set<string>): Promise<PackInstallResult> {
    const pack = packByKey(key);
    if (!pack) throw new Error(`Unknown pack ${key}`);
    if (seen.has(key)) throw new Error(`Pack ${key} requires itself`);
    seen.add(key);
    const caller: RecordCaller = { kind: "member", userId: person.userId, scope: null, role: person.role };
    const result: PackInstallResult = { pack: pack.key, version: pack.version, requiredInstalled: [], collections: [], viewsCreated: [], notesCreated: [], restored: [] };
    // A required pack is installed (or brought up to date) first; installing it again changes nothing.
    for (const required of pack.requires ?? []) {
        const inner = await applyPackInner(companyId, person, required, seen);
        if (inner.collections.some((c) => c.created)) result.requiredInstalled.push(required);
    }
    // Updating a pack that is in use: a collection the company removed on its own stays removed.
    const own = await db.select({ key: collections.key, archivedAt: collections.archivedAt }).from(collections)
        .where(and(eq(collections.companyId, companyId), eq(collections.packKey, pack.key)));
    const live = new Set(own.filter((c) => !c.archivedAt).map((c) => c.key));
    const removed = new Set(live.size ? own.map((c) => c.key).filter((k) => !live.has(k)) : []);
    // In manifest order: a collection is defined before any that points to it.
    for (const c of pack.collections) {
        if (removed.has(String(c.key))) continue;
        // Reinstalling after an uninstall brings the archived collection back, records and all.
        if (await restoreArchivedCollection(companyId, caller, pack.key, String(c.key))) result.restored.push(String(c.key));
        const { ownRows, ...definition } = c as Record<string, unknown> & { ownRows?: boolean };
        const r = await defineCollection(companyId, caller, await keepLocalChanges(companyId, definition, removed), { pack: { key: pack.key, version: pack.version } });
        // Hours, holidays and expenses are personal: from the start each person sees their own.
        if (ownRows && r.created) await db.update(collections).set({ accessJson: { users: [], agents: [], groups: [], own: true } }).where(and(eq(collections.companyId, companyId), eq(collections.key, r.collection.key)));
        result.collections.push({ key: r.collection.key, created: r.created, changed: r.changed });
    }
    for (const v of pack.views ?? []) {
        const [existing] = await db.select({ id: views.id }).from(views)
            .where(and(eq(views.companyId, companyId), eq(views.title, v.title), isNull(views.archivedAt))).limit(1);
        if (existing) continue;
        const [archived] = await db.select({ id: views.id }).from(views)
            .where(and(eq(views.companyId, companyId), eq(views.title, v.title), eq(views.scopeType, "company"), isNotNull(views.archivedAt))).orderBy(desc(views.archivedAt)).limit(1);
        if (archived) {
            await setViewArchived(companyId, memberViewCaller({ userId: person.userId, scope: null, role: person.role }), archived.id, false);
            result.restored.push(v.title);
            continue;
        }
        await createView(companyId, memberViewCaller({ userId: person.userId, scope: null, role: person.role }), {
            title: v.title, description: v.description, scopeType: "company", panels: v.panels, visibility: "scope",
        });
        result.viewsCreated.push(v.title);
    }
    for (const n of pack.knowledgeNotes ?? []) {
        const [existing] = await db.select({ id: scopedResources.id }).from(scopedResources)
            .where(and(eq(scopedResources.companyId, companyId), eq(scopedResources.name, n.name), eq(scopedResources.scopeType, "company"), isNull(scopedResources.deletedAt))).limit(1);
        if (existing) continue;
        const [archived] = await db.select({ id: scopedResources.id }).from(scopedResources)
            .where(and(eq(scopedResources.companyId, companyId), eq(scopedResources.name, n.name), eq(scopedResources.scopeType, "company"), eq(scopedResources.status, "archived"), isNotNull(scopedResources.deletedAt)))
            .orderBy(desc(scopedResources.deletedAt)).limit(1);
        if (archived) {
            await db.update(scopedResources).set({ status: "active", deletedAt: null, updatedAt: new Date() }).where(eq(scopedResources.id, archived.id));
            result.restored.push(n.name);
            continue;
        }
        await createScopedResource({
            companyId, scopeType: "company", provider: "knowledge", resourceType: "knowledge_base",
            name: n.name, path: n.folder ?? "", configText: n.content, inject: n.inject ?? "index",
            createdByType: "human", createdById: person.userId, actor: { type: "human", id: person.userId },
        });
        result.notesCreated.push(n.name);
    }
    return result;
}

/**
 * An upgrade brings the pack's fields up to date without taking anything away
 * from the company: fields it added stay where they are, and options it uses
 * that the new manifest dropped (a renamed provider, say) are kept.
 */
async function keepLocalChanges(companyId: string, manifest: Record<string, unknown>, removed: ReadonlySet<string>): Promise<Record<string, unknown>> {
    const [row] = await db.select({ fieldsJson: collections.fieldsJson }).from(collections)
        .where(and(eq(collections.companyId, companyId), eq(collections.key, String(manifest.key)), isNull(collections.archivedAt))).limit(1);
    if (!row) return manifest;
    const existing = (row.fieldsJson ?? []) as { key: string; hidden?: boolean; options?: { value: string; label: string }[] }[];
    // A new field pointing to a removed collection has nothing to point to.
    const usable = ((manifest.fields ?? []) as Record<string, unknown>[]).filter((f) => !(f.type === "record" && removed.has(String(f.target)) && !existing.some((e) => e.key === f.key)));
    const fields = usable.map((f) => {
        const before = existing.find((e) => e.key === f.key);
        if (!before?.options?.length || !Array.isArray(f.options)) return f;
        const values = new Set((f.options as unknown[]).map((o) => (typeof o === "string" ? o : String((o as { value?: string; label?: string }).value ?? (o as { label?: string }).label))));
        const kept = before.options.filter((o) => !values.has(o.value) && !values.has(o.label));
        return kept.length ? { ...f, options: [...(f.options as unknown[]), ...kept] } : f;
    });
    const keys = new Set(fields.map((f) => String(f.key)));
    const local = existing.filter((e) => !keys.has(e.key) && !e.hidden);
    return { ...manifest, fields: [...fields, ...local] };
}

async function restoreArchivedCollection(companyId: string, caller: RecordCaller, packKey: string, key: string): Promise<boolean> {
    const [active] = await db.select({ id: collections.id }).from(collections)
        .where(and(eq(collections.companyId, companyId), eq(collections.key, key), isNull(collections.archivedAt))).limit(1);
    if (active) return false;
    const [archived] = await db.select({ id: collections.id }).from(collections)
        .where(and(eq(collections.companyId, companyId), eq(collections.key, key), eq(collections.packKey, packKey), isNotNull(collections.archivedAt)))
        .orderBy(desc(collections.archivedAt)).limit(1);
    if (!archived) return false;
    await setCollectionArchived(companyId, caller, archived.id, false);
    return true;
}

export type PackRemoveResult = { pack: string; collectionsArchived: string[]; viewsArchived: string[]; notesArchived: string[]; recordsKept: number };

/**
 * Uninstall a pack (owners/admins): its collections, dashboard and notes are
 * archived, never deleted. Records stay with their collection, so installing
 * the pack again brings everything back. A pack another installed pack needs
 * (CRM under Invoice tracking) is refused until that one is uninstalled.
 */
export async function removePack(companyId: string, person: Person, key: string): Promise<PackRemoveResult> {
    const pack = packByKey(key);
    if (!pack) throw new Error(`Unknown pack ${key}`);
    const status = await listPacks(companyId);
    const dependents = status.filter((p) => p.installedVersion !== null && (p.requires ?? []).includes(key));
    if (dependents.length) throw new RecordRefusedError(`${dependents.map((p) => p.name).join(", ")} needs ${pack.name}; uninstall ${dependents.length === 1 ? "it" : "them"} first`, 409);
    const caller: RecordCaller = { kind: "member", userId: person.userId, scope: null, role: person.role };
    const result: PackRemoveResult = { pack: pack.key, collectionsArchived: [], viewsArchived: [], notesArchived: [], recordsKept: 0 };
    const owned = await db.select({ id: collections.id, key: collections.key }).from(collections)
        .where(and(eq(collections.companyId, companyId), eq(collections.packKey, pack.key), isNull(collections.archivedAt)));
    if (owned.length) {
        const [{ n }] = await db.select({ n: count() }).from(records).where(and(eq(records.companyId, companyId), inArray(records.collectionId, owned.map((c) => c.id)), isNull(records.archivedAt)));
        result.recordsKept = Number(n);
    }
    // Reverse manifest order: a collection others point to goes last.
    for (const c of [...owned].reverse()) {
        await setCollectionArchived(companyId, caller, c.id, true);
        result.collectionsArchived.push(c.key);
    }
    const viewCaller = memberViewCaller({ userId: person.userId, scope: null, role: person.role });
    for (const v of pack.views ?? []) {
        const rows = await db.select({ id: views.id }).from(views)
            .where(and(eq(views.companyId, companyId), eq(views.title, v.title), eq(views.scopeType, "company"), isNull(views.archivedAt)));
        for (const row of rows) await setViewArchived(companyId, viewCaller, row.id, true);
        if (rows.length) result.viewsArchived.push(v.title);
    }
    for (const n of pack.knowledgeNotes ?? []) {
        const rows = await db.select({ id: scopedResources.id }).from(scopedResources)
            .where(and(eq(scopedResources.companyId, companyId), eq(scopedResources.name, n.name), eq(scopedResources.scopeType, "company"), isNull(scopedResources.deletedAt)));
        for (const row of rows) await archiveScopedResource(companyId, row.id, { type: "human", id: person.userId });
        if (rows.length) result.notesArchived.push(n.name);
    }
    return result;
}
