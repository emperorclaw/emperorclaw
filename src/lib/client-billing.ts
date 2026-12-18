/**
 * Bill a client: gather what Emperor already knows is billable for one
 * customer — accepted deliverables with a price (Client delivery), approved
 * billable hours priced at the engagement's hourly rate (Time & leave) and
 * rebillable expenses (Spend) — and turn the chosen items into one draft
 * invoice (Invoice tracking). A person approves the draft; an agent issues
 * it in the company's billing tool and fills in the real number.
 *
 * Each billed item carries the draft's id in its hidden `invoice_ref` field,
 * so nothing is billed twice. Voiding or archiving the invoice frees the
 * items again. Everything is read and written as the caller, so people and
 * agents only bill what they can see.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { customers, records } from "@/db/schema";
import { recordAudit, type AuditActor } from "@/lib/audit";
import { broadcastMcpEvent } from "@/lib/pubsub";
import {
    createRecords, listCollections, listRecords, RecordInputError, RecordRefusedError,
    type RecordCaller, type RecordView,
} from "@/lib/records";

export type Money = { amount: number; currency: string };

export type BillableItem = {
    recordId: string;
    kind: "deliverable" | "hours" | "expense";
    collection: string;
    label: string;
    date: string | null;
    quantity: number;
    unit: "item" | "hour";
    unitPrice: Money | null;
    amount: Money | null;
    /** Why it cannot go on the invoice as it is (no price, another currency). */
    problem: string | null;
};

export type BillingPreview = {
    customer: { id: string; name: string };
    currency: string;
    items: BillableItem[];
    total: Money;
    /** Packs that would add items here but are not installed. */
    notInstalled: string[];
};

const OPEN_INVOICE = ["draft", "approved", "sent", "overdue", "paid"];

function money(value: unknown): Money | null {
    if (typeof value === "number" && Number.isFinite(value)) return { amount: value, currency: "EUR" };
    if (value && typeof value === "object" && typeof (value as Money).amount === "number") {
        return { amount: (value as Money).amount, currency: String((value as Money).currency || "EUR").toUpperCase() };
    }
    return null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

async function all(companyId: string, caller: RecordCaller, collection: string, where: { field: string; op: string; value?: unknown }[]): Promise<RecordView[]> {
    const out: RecordView[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
        const page = await listRecords(companyId, caller, { collection, where: where as never, limit: 200, cursor });
        out.push(...page.records);
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
    }
    return out;
}

/** Record id → the invoice it is on, for items whose invoice still counts (not void, not archived). */
async function billedOn(companyId: string, ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await db.select({ id: records.id, ref: sql<string | null>`${records.dataJson}->>'invoice_ref'` }).from(records)
        .where(and(eq(records.companyId, companyId), inArray(records.id, ids)));
    const refs = [...new Set(rows.map((r) => r.ref).filter((r): r is string => Boolean(r)))];
    if (!refs.length) return new Map();
    const invoices = await db.select({ id: records.id, stage: records.stage, archivedAt: records.archivedAt }).from(records)
        .where(and(eq(records.companyId, companyId), inArray(records.id, refs)));
    const live = new Set(invoices.filter((i) => !i.archivedAt && OPEN_INVOICE.includes(i.stage ?? "")).map((i) => i.id));
    return new Map(rows.filter((r) => r.ref && live.has(r.ref)).map((r) => [r.id, r.ref!]));
}

/** Everything billable for one customer that is not on an invoice yet. */
export async function previewBilling(companyId: string, caller: RecordCaller, customerId: string): Promise<BillingPreview> {
    const [customer] = await db.select({ id: customers.id, name: customers.name }).from(customers)
        .where(and(eq(customers.companyId, companyId), eq(customers.id, customerId), isNull(customers.deletedAt))).limit(1);
    if (!customer) throw new RecordInputError("No such customer");
    const installed = new Set((await listCollections(companyId, caller)).map((c) => c.key));
    if (!installed.has("invoice")) throw new RecordRefusedError("Install the Invoice tracking pack first: drafts are created in Invoices", 409);
    const forCustomer = { field: "customer", op: "eq", value: customerId };
    const items: BillableItem[] = [];

    if (installed.has("deliverable")) {
        for (const r of await all(companyId, caller, "deliverable", [forCustomer, { field: "status", op: "in", value: ["accepted"] }])) {
            const price = money(r.data.price);
            items.push({
                recordId: r.id, kind: "deliverable", collection: "deliverable", label: r.title, date: (r.data.accepted_date as string) ?? null,
                quantity: 1, unit: "item", unitPrice: price, amount: price,
                problem: price ? null : "No price: set one on the deliverable, or leave it off if a retainer covers it",
            });
        }
    }
    if (installed.has("timesheet")) {
        const engagements = installed.has("engagement")
            ? await all(companyId, caller, "engagement", [forCustomer, { field: "status", op: "in", value: ["active", "paused", "completed"] }])
            : [];
        const rateFor = (projectId: unknown): Money | null => {
            const byProject = engagements.find((e) => projectId && e.data.project === projectId && money(e.data.hourly_rate));
            const any = engagements.find((e) => e.data.status === "active" && money(e.data.hourly_rate)) ?? engagements.find((e) => money(e.data.hourly_rate));
            return money((byProject ?? any)?.data.hourly_rate);
        };
        for (const r of await all(companyId, caller, "timesheet", [forCustomer, { field: "status", op: "in", value: ["approved"] }, { field: "billable", op: "eq", value: true }])) {
            const hours = Number(r.data.hours ?? 0);
            if (!(hours > 0)) continue;
            const rate = rateFor(r.data.project);
            items.push({
                recordId: r.id, kind: "hours", collection: "timesheet", label: r.title, date: (r.data.week_start as string) ?? null,
                quantity: hours, unit: "hour", unitPrice: rate, amount: rate ? { amount: round2(hours * rate.amount), currency: rate.currency } : null,
                problem: rate ? null : "No hourly rate: set one on this client's engagement",
            });
        }
    }
    if (installed.has("expense")) {
        for (const r of await all(companyId, caller, "expense", [forCustomer, { field: "rebillable", op: "eq", value: true }, { field: "status", op: "in", value: ["approved", "reimbursed", "booked"] }])) {
            const amount = money(r.data.amount);
            items.push({
                recordId: r.id, kind: "expense", collection: "expense", label: r.title, date: (r.data.spent_on as string) ?? null,
                quantity: 1, unit: "item", unitPrice: amount, amount, problem: amount ? null : "No amount",
            });
        }
    }

    const billed = await billedOn(companyId, items.map((i) => i.recordId));
    const open = items.filter((i) => !billed.has(i.recordId));
    // One invoice, one currency: the one most of the money is in.
    const byCurrency = new Map<string, number>();
    for (const i of open) if (i.amount) byCurrency.set(i.amount.currency, (byCurrency.get(i.amount.currency) ?? 0) + i.amount.amount);
    const currency = [...byCurrency.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "EUR";
    for (const i of open) if (!i.problem && i.amount && i.amount.currency !== currency) i.problem = `In ${i.amount.currency}, not ${currency}: bill it on its own invoice`;
    open.sort((a, b) => (a.kind === b.kind ? String(a.date ?? "").localeCompare(String(b.date ?? "")) : a.kind.localeCompare(b.kind)));
    const total = round2(open.filter((i) => !i.problem && i.amount).reduce((n, i) => n + i.amount!.amount, 0));
    const notInstalled = [
        ...(installed.has("deliverable") ? [] : ["Client delivery"]),
        ...(installed.has("timesheet") ? [] : ["Time & leave"]),
        ...(installed.has("expense") ? [] : ["Spend"]),
    ];
    return { customer, currency, items: open, total: { amount: total, currency }, notInstalled };
}

const fmt = (m: Money) => `${m.currency} ${m.amount.toFixed(2)}`;

function lineText(i: BillableItem): string {
    const when = i.date ? ` (${i.date})` : "";
    if (i.kind === "hours") return `${i.label}${when}: ${i.quantity} h × ${fmt(i.unitPrice!)} = ${fmt(i.amount!)}`;
    if (i.kind === "expense") return `Expense: ${i.label}${when} = ${fmt(i.amount!)}`;
    return `${i.label}${when} = ${fmt(i.amount!)}`;
}

export type DraftResult = { invoice: RecordView; items: BillableItem[]; total: Money };

/**
 * Create the draft invoice from the chosen items (all billable ones when
 * none are named) and mark them as billed. The draft's number reads
 * "Draft · <customer> · <date>" until the provider issues the real one.
 */
export async function createInvoiceDraft(companyId: string, caller: RecordCaller, input: { customerId: string; recordIds?: string[]; dueDays?: number; note?: string }): Promise<DraftResult> {
    const preview = await previewBilling(companyId, caller, input.customerId);
    const wanted = input.recordIds?.length ? new Set(input.recordIds) : null;
    if (wanted) {
        const unknown = [...wanted].filter((id) => !preview.items.some((i) => i.recordId === id));
        if (unknown.length) throw new RecordInputError(`Not billable for ${preview.customer.name} (already invoiced, not approved, or not this client's): ${unknown.join(", ")}`);
        const blocked = preview.items.filter((i) => wanted.has(i.recordId) && i.problem);
        if (blocked.length) throw new RecordInputError(blocked.map((i) => `${i.label}: ${i.problem}`).join("; "));
    }
    const chosen = preview.items.filter((i) => !i.problem && (!wanted || wanted.has(i.recordId)));
    if (!chosen.length) throw new RecordInputError(`Nothing ready to bill for ${preview.customer.name}`);
    const total: Money = { amount: round2(chosen.reduce((n, i) => n + i.amount!.amount, 0)), currency: preview.currency };
    const today = new Date().toISOString().slice(0, 10);
    const due = new Date(); due.setUTCDate(due.getUTCDate() + Math.max(0, Math.min(365, Math.round(input.dueDays ?? 30))));
    const lines = [...chosen.map(lineText), `Total: ${fmt(total)}`, ...(input.note ? ["", input.note] : [])].join("\n");

    const [invoice] = await createRecords(companyId, caller, "invoice", [{
        data: {
            number: `Draft · ${preview.customer.name} · ${today}`.slice(0, 200),
            customer: preview.customer.id, status: "draft", amount: total, due_date: due.toISOString().slice(0, 10), lines,
        },
    }]);
    const ids = chosen.map((i) => i.recordId);
    await db.update(records).set({ dataJson: sql`jsonb_set(${records.dataJson}, '{invoice_ref}', to_jsonb(${invoice.id}::text))`, updatedAt: new Date() })
        .where(and(eq(records.companyId, companyId), inArray(records.id, ids)));
    const actor: AuditActor = caller.kind === "agent" ? caller.actor : { type: "human", id: caller.userId };
    await recordAudit({ companyId, actor, action: "invoice.drafted", target: { type: "record", id: invoice.id }, after: { customerId: preview.customer.id, total, items: ids } });
    const touched = await db.select({ collectionId: records.collectionId }).from(records).where(inArray(records.id, ids));
    for (const collectionId of new Set(touched.map((t) => t.collectionId))) void broadcastMcpEvent(companyId, { type: "collection_changed", collectionId });
    return { invoice, items: chosen, total };
}
