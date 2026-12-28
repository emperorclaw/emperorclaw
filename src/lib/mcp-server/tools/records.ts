import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { jsonResult, errorResult } from "../result";
import { mcpAccessForAgent } from "@/lib/mcp-access";
import { mcpActor } from "@/lib/audit";
import {
    createRecords, defineCollection, getCollection, getRecord, listCollections, listRecords, setCollectionArchived, setRecordArchived, summarizeRecords, updateRecord,
    RecordRefusedError, RECORDS_BULK_MAX, type RecordCaller,
} from "@/lib/records";
import { applyPack, collectionGroup, listPacks, packApprovals, removePack } from "@/lib/packs";
import { companyPersonRole } from "@/lib/company-person";
import { canAdmin } from "@/lib/role-matrix";
import { describeFields, FIELD_TYPES, COLLECTION_SCOPE_TYPES } from "@/lib/record-schema";
import { FILTER_OPS, MEASURE_OPS } from "@/lib/record-query";
import { createInvoiceDraft, previewBilling } from "@/lib/client-billing";

/** The field format, taught once for define_collection. */
export const FIELDS_DESCRIPTION = [
    `Fields in display order (at most 40). Each: {key?, label, type, description?, required?, options?, currency?, target?, multiple?, scopes?}. Types: ${FIELD_TYPES.join(", ")}.`,
    "key: a stable lowercase slug (derived from label when omitted); never rename it later. description: tell other agents when and how to fill the field.",
    "select/multiselect/stage need options: [\"Lead\", \"Won\"] or [{value, label, color?}]. A stage option may set terminal: true (the end, e.g. won/lost) and requiresApproval: true (an agent moving a record there must get a person's approval).",
    "currency: {type: \"currency\", currency: \"EUR\"}; values are amounts or {amount, currency}.",
    "record: points at another collection's records, {target: \"contact\", multiple?: true}; define the target collection first.",
    "customer / project: points at an Emperor customer or project. scopes: true also files the record under it, so only people and agents who can see that customer/project see the record.",
    "person: {type: \"user\"|\"agent\", id}. One text field is the title (titleField, default the first text field); at most one stage field drives the board.",
].join(" ");

const FILTERS_DESCRIPTION = `Filters, all must hold: [{field, op, value}]. op: ${FILTER_OPS.join(", ")}. Values use the field's own form (stage/select option value or label, number, YYYY-MM-DD or a relative date like $today, $today+30, $today-7, id). Built-in fields: owner, created_at, updated_at, customer, project, title.`;

const filterInput = z.object({
    field: z.string(),
    op: z.enum(FILTER_OPS),
    value: z.unknown().optional(),
});

const linkInput = z.object({
    targetType: z.enum(["record", "task", "project", "customer", "artifact", "knowledge_note", "thread"]),
    targetId: z.string(),
    relation: z.string().optional().describe("Free label such as \"proposal\" or \"invoice\""),
});

const ownerInput = z.object({ type: z.enum(["agent", "user"]), id: z.string() });

/**
 * Collections and records: typed lists a company defines (deals, contacts,
 * invoices…). Access is lib/records.ts: collections and records outside the
 * agent's customers/projects do not exist for it.
 */
export function registerRecordTools(server: McpServer, companyId: string, callerAgentId?: string | null, tokenId: string | null = null, operatorUserId: string | null = null) {
    const caller = async (): Promise<RecordCaller> => ({
        kind: "agent",
        access: await mcpAccessForAgent(companyId, callerAgentId ?? null),
        actor: mcpActor(callerAgentId, tokenId, operatorUserId),
        channel: "mcp_server",
        tokenId,
    });
    const fail = (e: unknown) => {
        if (e instanceof RecordRefusedError && e.details) return { ...jsonResult({ error: e.message, ...e.details }), isError: true };
        return errorResult(e);
    };

    server.registerTool("list_collections", {
        title: "List Collections",
        description: "List the company's collections (typed lists such as Deals, Contacts, Invoices) you can see, with their fields summary and how many records you can see in each. Check here before defining a collection so you extend an existing one instead of making a duplicate.",
        inputSchema: { includeArchived: z.boolean().optional() },
    }, async ({ includeArchived }) => {
        try {
            const list = await listCollections(companyId, await caller(), { includeArchived });
            return jsonResult({
                count: list.length,
                collections: list.map((c) => ({
                    key: c.key, name: c.name, pluralName: c.pluralName, description: c.description, recordCount: c.recordCount,
                    titleField: c.titleField, stageField: c.stageField, scope: c.scopeType === "company" ? "company" : `${c.scopeType}:${c.scopeId}`,
                    pack: c.packKey, group: collectionGroup(c), fields: c.fields.filter((f) => !f.hidden).map((f) => `${f.key}:${f.type}`).join(", "), archived: c.archived,
                })),
            });
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("get_collection", {
        title: "Get Collection",
        description: "Load one collection's full definition: every field with its type, options (and which stages need approval), whether it is required, and its description. Read it before creating or updating records so you send valid values.",
        inputSchema: { collection: z.string().describe("Collection key (e.g. \"deal\") or id") },
    }, async ({ collection }) => {
        try {
            const c = await getCollection(companyId, await caller(), collection);
            return jsonResult({ collection: c, fieldsSummary: describeFields(c.fields) });
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("define_collection", {
        title: "Define Collection",
        description: [
            "Create a collection (a typed list the whole company uses, e.g. Deals with stage, value and close date), or change the one with the same key.",
            "Before designing one, read get_emperor_manual section \"collections\" (when to build one, stages, field types, linking instead of copying).",
            "Calling it again with the same key updates it in place and is safe to repeat: fields you leave out are hidden (their data is kept), types only change in safe ways, and an option still used by records cannot be removed.",
            "This changes the company's structure, so by default a person approves it first. Prefer one collection with a stage field over one per stage, and use the existing Emperor customers instead of a \"Company\" collection (customer field with scopes: true).",
            "Process and prose (how we sell, templates) belong in knowledge notes, not in fields.",
        ].join(" "),
        inputSchema: {
            key: z.string().optional().describe("Stable lowercase slug, e.g. \"deal\" (derived from name when omitted)"),
            name: z.string().describe("Singular, e.g. \"Deal\""),
            pluralName: z.string().optional().describe("e.g. \"Deals\""),
            description: z.string().optional().describe("What this collection is for; shown to other agents"),
            icon: z.string().optional().describe("Icon name, e.g. briefcase, user, receipt"),
            category: z.string().max(40).nullable().optional().describe("Menu group: sales, product, marketing, finance, people, operations, or your own short word. Omit to leave as is; null = the default."),
            fields: z.array(z.record(z.string(), z.unknown())).min(1).max(40).describe(FIELDS_DESCRIPTION),
            titleField: z.string().optional(),
            stageField: z.string().optional(),
            scopeType: z.enum(COLLECTION_SCOPE_TYPES).optional().describe("Default company. A customer or project collection exists only inside it."),
            scopeId: z.string().optional(),
        },
    }, async (args) => {
        try {
            const result = await defineCollection(companyId, await caller(), args);
            return jsonResult({
                message: result.created ? "Collection created" : result.changed ? "Collection updated" : "No change: it already looks like that",
                url: `/collections/${result.collection.key}`,
                collection: result.collection,
            });
        } catch (e) {
            return fail(e);
        }
    });

    /** Removing collections and changing packs is for owners and admins, also through their own connection. */
    const adminPerson = async () => {
        if (!operatorUserId) throw new RecordRefusedError("Only a person's own connection can install or remove packs. Ask an owner or admin to do it on the Collections page, or build the collection with define_collection.");
        const role = await companyPersonRole(companyId, operatorUserId);
        if (!role || !canAdmin(role)) throw new RecordRefusedError("Only owners and admins can do this");
        return { userId: operatorUserId, role };
    };

    server.registerTool("archive_collection", {
        title: "Remove Or Bring Back Collection",
        description: "Remove a collection the company does not use (it leaves the menu, dashboards and lists), or bring a removed one back with archived: false. Nothing is deleted: its records come back with it. By default a person approves it first. To see removed ones, call list_collections with includeArchived: true.",
        inputSchema: {
            collection: z.string().describe("Collection key or id"),
            archived: z.boolean().optional().describe("true removes it (default), false brings it back"),
        },
    }, async ({ collection, archived }) => {
        try {
            if (operatorUserId) await adminPerson();
            const who = await caller();
            const remove = archived ?? true;
            const all = await listCollections(companyId, who, { includeArchived: true });
            const matches = all.filter((c) => c.id === collection.trim() || c.key === collection.trim());
            // Several removed ones can share a key: the latest comes back. One already as asked changes nothing.
            const target = matches.filter((c) => c.archived !== remove).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
                ?? matches[0] ?? await getCollection(companyId, who, collection, { includeArchived: true });
            const result = await setCollectionArchived(companyId, who, target.id, remove);
            return jsonResult({
                message: remove ? `${result.pluralName} removed. Its records are kept; bring it back with archived: false.` : `${result.pluralName} is back, records included.`,
                collection: { id: result.id, key: result.key, pluralName: result.pluralName, archived: result.archived, records: matches.find((c) => c.id === result.id)?.recordCount ?? 0 },
            });
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("list_packs", {
        title: "List Packs",
        description: "The ready-made sets the company can install (CRM, Invoice tracking, Time & leave…): what each adds, where a person decides, and whether it is installed. Look here before designing collections with define_collection.",
        inputSchema: {},
    }, async () => {
        try {
            const packs = await listPacks(companyId);
            return jsonResult({
                packs: packs.map((p) => ({
                    key: p.key, name: p.name, description: p.description, group: p.area ?? null, installed: p.installedVersion !== null,
                    updateAvailable: p.installedVersion !== null && p.installedVersion < p.version,
                    collections: p.collections.map((c) => ({ key: c.key, name: c.pluralName ?? c.name })),
                    dashboards: (p.views ?? []).map((v) => v.title), needsApprovalAt: packApprovals(p), requires: p.requires ?? [],
                })),
            });
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("install_pack", {
        title: "Install Pack",
        description: "Install a pack from list_packs, or update an installed one: its collections, a dashboard and a note with the rules agents follow, plus any pack it requires. Safe to repeat; it never takes away what the company changed. Needs an owner's or admin's own connection, and by default an approval first.",
        inputSchema: { pack: z.string().describe("Pack key from list_packs, e.g. \"crm\"") },
    }, async ({ pack }) => {
        try {
            return jsonResult(await applyPack(companyId, await adminPerson(), pack.trim()));
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("remove_pack", {
        title: "Remove Pack",
        description: "Remove an installed pack: its collections, dashboard and note leave the app. Nothing is deleted; installing it again brings everything back, records included. To remove one collection only, use archive_collection. Needs an owner's or admin's own connection, and by default an approval first.",
        inputSchema: { pack: z.string().describe("Pack key from list_packs") },
    }, async ({ pack }) => {
        try {
            return jsonResult(await removePack(companyId, await adminPerson(), pack.trim()));
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("list_records", {
        title: "List Records",
        description: "Find records in a collection: filter, search, sort and page. Use summarize_records instead when you only need counts or totals.",
        inputSchema: {
            collection: z.string().describe("Collection key or id"),
            where: z.array(filterInput).max(20).optional().describe(FILTERS_DESCRIPTION),
            search: z.string().optional().describe("Text to find in the title, any value, an option's label, or the name of the owner or a linked customer, project, person or record"),
            sort: z.array(z.object({ field: z.string(), dir: z.enum(["asc", "desc"]).optional() })).max(3).optional().describe("Options and stages sort in their defined order, linked customers, projects, people and records by name; empty values last"),
            limit: z.number().int().min(1).max(200).optional().describe("Default 50"),
            cursor: z.string().optional().describe("nextCursor from the previous page"),
            includeArchived: z.boolean().optional(),
        },
    }, async ({ collection, where, search, sort, limit, cursor, includeArchived }) => {
        try {
            const page = await listRecords(companyId, await caller(), { collection, where, search, sort, limit, cursor, includeArchived });
            return jsonResult({ collection: page.collection.key, total: page.total, nextCursor: page.nextCursor, records: page.records });
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("get_record", {
        title: "Get Record",
        description: "Load one record: its values, owner, version, links (tasks, files, notes, other records), records that point to it, and the latest 20 timeline events (changes, notes, approvals). Pass its version back to update_record.",
        inputSchema: { recordId: z.string() },
    }, async ({ recordId }) => {
        try {
            return jsonResult(await getRecord(companyId, await caller(), recordId));
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("summarize_records", {
        title: "Summarize Records",
        description: "Counts and totals over a collection without loading every record, e.g. pipeline value by stage: {collection: \"deal\", groupBy: \"stage\", measures: [{op: \"count\"}, {op: \"sum\", field: \"value\"}]}. groupBy: a select/stage/text/person/customer/owner field, or \"<date field>:month\". Currency totals are split by currency.",
        inputSchema: {
            collection: z.string(),
            where: z.array(filterInput).max(20).optional().describe(FILTERS_DESCRIPTION),
            search: z.string().optional(),
            groupBy: z.string().optional(),
            measures: z.array(z.object({ op: z.enum(MEASURE_OPS), field: z.string().optional() })).max(6).optional().describe("Default [{op: \"count\"}]"),
        },
    }, async ({ collection, where, search, groupBy, measures }) => {
        try {
            const s = await summarizeRecords(companyId, await caller(), { collection, where, search, groupBy, measures });
            return jsonResult({ collection: s.collection.key, groupBy: s.groupBy, measures: s.measures, rows: s.rows });
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("create_record", {
        title: "Create Record",
        description: `Add one record, or up to ${RECORDS_BULK_MAX} at once with records: [...] (all or nothing, for imports). data is {fieldKey: value} using the collection's fields (get_collection). You own what you create unless you set owner. Look for an existing record first (list_records with search) so you do not create duplicates. Agents cannot create a record directly in a stage that needs approval.`,
        inputSchema: {
            collection: z.string(),
            data: z.record(z.string(), z.unknown()).optional().describe("One record's values"),
            owner: ownerInput.optional(),
            links: z.array(linkInput).max(20).optional().describe("Link it to tasks, files, notes, chats or other records"),
            records: z.array(z.object({ data: z.record(z.string(), z.unknown()), owner: ownerInput.optional(), links: z.array(linkInput).max(20).optional() })).max(RECORDS_BULK_MAX).optional(),
        },
    }, async ({ collection, data, owner, links, records }) => {
        try {
            const items = records?.length ? records : data ? [{ data, owner, links }] : [];
            const created = await createRecords(companyId, await caller(), collection, items);
            return jsonResult(created.length === 1
                ? { message: "Record created", url: `/collections/${created[0].collection}?record=${created[0].id}`, record: created[0] }
                : { message: `${created.length} records created`, ids: created.map((r) => r.id) });
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("update_record", {
        title: "Update Record",
        description: [
            "Change a record: only the fields in data change (null clears one). Also: owner, a timeline note (log calls, emails, decisions here, not in knowledge notes), and links to add or remove.",
            "Pass the version you read: if someone else changed the same fields since, it is refused so you can re-read.",
            "Moving a record into a stage that needs approval saves your other changes and asks a person (stage status approval_pending). Do not work around it; when told it is approved, repeat the same call once.",
            "A record in a locked stage (get_collection marks it [locked], e.g. an approved timesheet) cannot be changed or archived: add a note instead, and ask a person to reopen it.",
        ].join(" "),
        inputSchema: {
            recordId: z.string(),
            data: z.record(z.string(), z.unknown()).optional(),
            version: z.number().int().optional().describe("The version from get_record or list_records"),
            owner: ownerInput.optional(),
            note: z.string().optional().describe("Adds a line to the record's timeline"),
            links: z.object({ add: z.array(linkInput).max(20).optional(), remove: z.array(linkInput).max(20).optional() }).optional(),
        },
    }, async ({ recordId, data, version, owner, note, links }) => {
        try {
            const result = await updateRecord(companyId, await caller(), { id: recordId, data, version, owner, note, links });
            return jsonResult({
                message: result.pendingStage
                    ? `${result.changedKeys.length ? "Other changes saved. " : ""}${result.pendingStage.message}`
                    : result.unchanged ? "No change" : "Record updated",
                stage: result.pendingStage ? { requested: result.pendingStage.stage, status: result.pendingStage.status, approvalId: result.pendingStage.approvalId, mayProceed: false } : undefined,
                changedFields: result.changedKeys,
                record: result.record,
            });
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("archive_record", {
        title: "Archive Record",
        description: "Archive a record (hidden from lists, kept with its history) or restore it with archived: false. Prefer a terminal stage (won, lost, paid) for records that simply ended.",
        inputSchema: { recordId: z.string(), archived: z.boolean().optional().describe("Default true") },
    }, async ({ recordId, archived }) => {
        try {
            const record = await setRecordArchived(companyId, await caller(), recordId, archived ?? true);
            return jsonResult({ message: record.archived ? "Record archived" : "Record restored", record });
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("prepare_invoice", {
        title: "Prepare Invoice",
        description: [
            "See what one customer can be billed for that is not on an invoice yet: accepted deliverables with a price (Client delivery), approved billable timesheet hours at the engagement's hourly rate (Time & leave) and rebillable expenses (Spend).",
            "Each item shows its amount, or the problem stopping it (no price, no hourly rate, another currency): fix those on the record or tell a person.",
            "Then call draft_invoice. Needs the Invoice tracking pack.",
        ].join(" "),
        inputSchema: { customerId: z.string().describe("The Emperor customer's id") },
    }, async ({ customerId }) => {
        try {
            return jsonResult(await previewBilling(companyId, await caller(), customerId));
        } catch (e) {
            return fail(e);
        }
    });

    server.registerTool("draft_invoice", {
        title: "Draft Invoice",
        description: [
            "Create a draft invoice in Invoices for one customer from billable items (all ready ones, or the recordIds you name from prepare_invoice) and mark those items as billed so they are never billed twice.",
            "The draft's lines and total are calculated by Emperor; its number reads \"Draft · <customer> · <date>\".",
            "Next: move it to approved (a person approves), then issue it in the company's billing tool with exactly those lines, and update the record with the provider's real number, issue date, PDF and status sent.",
            "Voiding the invoice frees its items to be billed again.",
        ].join(" "),
        inputSchema: {
            customerId: z.string(),
            recordIds: z.array(z.string()).max(200).optional().describe("Items from prepare_invoice; default every item without a problem"),
            dueDays: z.number().int().min(0).max(365).optional().describe("Payment terms in days; default 30"),
            note: z.string().max(2000).optional().describe("A line for the invoice, e.g. the PO number"),
        },
    }, async (args) => {
        try {
            const result = await createInvoiceDraft(companyId, await caller(), args);
            return jsonResult({
                message: `Draft invoice for ${result.total.currency} ${result.total.amount.toFixed(2)} created with ${result.items.length} item(s). Move it to approved for a person to approve, then issue it in the billing tool.`,
                url: `/collections/invoice?record=${result.invoice.id}`,
                invoice: result.invoice,
            });
        } catch (e) {
            return fail(e);
        }
    });
}
