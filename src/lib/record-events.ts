// Typed records → automations (design §7, FR-19). An active automation with
// trigger "event" and triggerConfig { event: "record.stage_changed",
// collection: "deal", to: "proposal" } starts one run when a record matches.
// The match is pure (matchesRecordTrigger, unit tested); dispatch starts runs
// through the same startPipelineRun the app's "Run now" uses.

import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { pipelines } from "@/db/schema";
import type { AuditActor } from "@/lib/audit";

export const RECORD_EVENTS = ["record.created", "record.updated", "record.stage_changed", "record.archived"] as const;
export type RecordEventName = (typeof RECORD_EVENTS)[number];

export type RecordEventInput = {
    companyId: string;
    actor: AuditActor;
    event: RecordEventName;
    collectionKey: string;
    collectionName: string;
    record: { id: string; title: string; customerId: string | null; projectId: string | null };
    changedKeys: string[];
    from?: string | null;
    to?: string | null;
};

type Trigger = { event?: unknown; collection?: unknown; from?: unknown; to?: unknown; fields?: unknown };

function oneOrMany(v: unknown): string[] | null {
    if (typeof v === "string" && v.trim()) return [v.trim()];
    if (Array.isArray(v)) {
        const list = v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim());
        return list.length ? list : null;
    }
    return null;
}

/**
 * Does this automation's triggerConfig fire for this event? Every condition
 * it names must hold; a condition it leaves out matches anything. `fields`
 * (record.updated only) fires when any of those fields changed.
 */
export function matchesRecordTrigger(config: unknown, e: Pick<RecordEventInput, "event" | "collectionKey" | "changedKeys" | "from" | "to">): boolean {
    if (!config || typeof config !== "object") return false;
    const t = config as Trigger;
    if (t.event !== e.event) return false;
    const collections = oneOrMany(t.collection);
    if (collections && !collections.includes(e.collectionKey)) return false;
    if (e.event === "record.stage_changed") {
        const from = oneOrMany(t.from);
        const to = oneOrMany(t.to);
        if (from && !from.includes(e.from ?? "")) return false;
        if (to && !to.includes(e.to ?? "")) return false;
    }
    const fields = oneOrMany(t.fields);
    if (fields && e.event === "record.updated" && !fields.some((f) => e.changedKeys.includes(f))) return false;
    return true;
}

/** One line for the run's task brief: what happened, to which record. */
export function recordEventSentence(e: Pick<RecordEventInput, "event" | "collectionName" | "record" | "from" | "to" | "changedKeys">): string {
    const what = `${e.collectionName} "${e.record.title || "(untitled)"}" (record ${e.record.id})`;
    switch (e.event) {
        case "record.created": return `${what} was created. Read it with get_record.`;
        case "record.archived": return `${what} was archived.`;
        case "record.stage_changed": return `${what} moved from ${e.from || "no stage"} to ${e.to || "no stage"}. Read it with get_record.`;
        default: return `${what} changed (${e.changedKeys.join(", ") || "links or notes"}). Read it with get_record.`;
    }
}

/** Start a run of every active automation this event matches. Errors are logged, never thrown at the writer. */
export async function dispatchRecordEvent(e: RecordEventInput): Promise<number> {
    const candidates = await db.select({ id: pipelines.id, triggerConfig: pipelines.triggerConfig, projectId: pipelines.projectId, customerId: pipelines.customerId })
        .from(pipelines)
        .where(and(eq(pipelines.companyId, e.companyId), eq(pipelines.trigger, "event"), eq(pipelines.status, "active"), isNull(pipelines.deletedAt)));
    const matching = candidates.filter((p) => matchesRecordTrigger(p.triggerConfig, e))
        // An automation filed under a customer only hears about that customer's records.
        .filter((p) => !p.customerId || !e.record.customerId || p.customerId === e.record.customerId);
    if (matching.length === 0) return 0;
    const { startPipelineRun } = await import("@/lib/pipeline-runs");
    let started = 0;
    for (const p of matching) {
        try {
            await startPipelineRun({
                companyId: e.companyId,
                pipelineId: p.id,
                source: "api",
                force: true,
                triggeredBy: e.actor.type === "agent" && e.actor.id ? { type: "agent", id: e.actor.id } : e.actor.type === "human" && e.actor.id ? { type: "user", id: e.actor.id } : null,
                actor: { type: "system", id: null },
                eventContext: recordEventSentence(e),
                item: { id: e.record.id, title: e.record.title || e.collectionName, customerId: e.record.customerId, projectId: e.record.projectId },
            });
            started += 1;
        } catch (error) {
            console.error(`record event ${e.event}: automation ${p.id} did not start:`, error instanceof Error ? error.message : error);
        }
    }
    return started;
}
