// Packs (typed-records, design §12): a versioned manifest of collections, a
// dashboard view and knowledge notes, installed in one step from Settings or
// the Collections page. Every part goes through the same service the tools
// use (defineCollection, createView, createScopedResource) and upserts by key
// or title, so installing twice changes nothing and an upgrade only adds.
//
// Agents do not call this: they follow the pack's skill
// (clawhub/packs/<key>/SKILL.md), which uses define_collection and friends,
// so a person approves the structural change once.

import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { collections, scopedResources, views } from "@/db/schema";
import { defineCollection, type RecordCaller } from "@/lib/records";
import { createView, memberViewCaller } from "@/lib/views";
import { createScopedResource } from "@/lib/resources";
import crm from "@/content/packs/crm.json";
import invoices from "@/content/packs/invoices.json";

export type PackManifest = {
    key: string;
    version: number;
    name: string;
    description: string;
    /** Packs installed first, because a collection here points into them. */
    requires?: string[];
    collections: Record<string, unknown>[];
    views?: { title: string; description?: string; panels: unknown[] }[];
    knowledgeNotes?: { name: string; folder?: string; inject?: string; content: string }[];
};

export const PACKS: readonly PackManifest[] = [crm as PackManifest, invoices as PackManifest];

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

export type PackInstallResult = { pack: string; version: number; requiredInstalled: string[]; collections: { key: string; created: boolean; changed: boolean }[]; viewsCreated: string[]; notesCreated: string[] };

/** Install or upgrade a pack for a person (owners/admins; the route checks the role). */
export async function applyPack(companyId: string, person: { userId: string; role: Parameters<typeof memberViewCaller>[0]["role"] }, key: string): Promise<PackInstallResult> {
    return applyPackInner(companyId, person, key, new Set());
}

async function applyPackInner(companyId: string, person: { userId: string; role: Parameters<typeof memberViewCaller>[0]["role"] }, key: string, seen: Set<string>): Promise<PackInstallResult> {
    const pack = packByKey(key);
    if (!pack) throw new Error(`Unknown pack ${key}`);
    if (seen.has(key)) throw new Error(`Pack ${key} requires itself`);
    seen.add(key);
    const caller: RecordCaller = { kind: "member", userId: person.userId, scope: null, role: person.role };
    const result: PackInstallResult = { pack: pack.key, version: pack.version, requiredInstalled: [], collections: [], viewsCreated: [], notesCreated: [] };
    // A required pack is installed (or brought up to date) first; installing it again changes nothing.
    for (const required of pack.requires ?? []) {
        const inner = await applyPackInner(companyId, person, required, seen);
        if (inner.collections.some((c) => c.created)) result.requiredInstalled.push(required);
    }
    // In manifest order: a collection is defined before any that points to it.
    for (const c of pack.collections) {
        const r = await defineCollection(companyId, caller, c, { pack: { key: pack.key, version: pack.version } });
        result.collections.push({ key: r.collection.key, created: r.created, changed: r.changed });
    }
    for (const v of pack.views ?? []) {
        const [existing] = await db.select({ id: views.id }).from(views)
            .where(and(eq(views.companyId, companyId), eq(views.title, v.title), isNull(views.archivedAt))).limit(1);
        if (existing) continue;
        await createView(companyId, memberViewCaller({ userId: person.userId, scope: null, role: person.role }), {
            title: v.title, description: v.description, scopeType: "company", panels: v.panels, visibility: "scope",
        });
        result.viewsCreated.push(v.title);
    }
    for (const n of pack.knowledgeNotes ?? []) {
        const [existing] = await db.select({ id: scopedResources.id }).from(scopedResources)
            .where(and(eq(scopedResources.companyId, companyId), eq(scopedResources.name, n.name), eq(scopedResources.scopeType, "company"), isNull(scopedResources.deletedAt))).limit(1);
        if (existing) continue;
        await createScopedResource({
            companyId, scopeType: "company", provider: "knowledge", resourceType: "knowledge_base",
            name: n.name, path: n.folder ?? "", configText: n.content, inject: n.inject ?? "index",
            createdByType: "human", createdById: person.userId, actor: { type: "human", id: person.userId },
        });
        result.notesCreated.push(n.name);
    }
    return result;
}
