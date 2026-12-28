/**
 * Collections (openspec/changes/typed-records) against a real Postgres: the
 * CRM pack install, an agent working deals through MCP (including the gated
 * "won" stage and its approval), access for restricted people and agents,
 * live record tables in views, CSV, and global search.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dbAvailable, getDb, getSchema, resetDb, seedAgent } from "./_helper";
import { actAs, bearer, call, mcpClientFor, seedHuman, seedMcpToken, seedTwoTenantsOfWork } from "./_access-helper";

const maybe = dbAvailable ? test : test.skip;

async function world() {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Records Co", createdByUserId: creator.id }).returning();
    const companyId = company.id;
    const work = await seedTwoTenantsOfWork(companyId);
    const owner = await seedHuman(companyId, "owner");
    const restricted = await seedHuman(companyId, "member", { scope: { mode: "restricted", customerIds: [work.customerIn.id] } });
    const seller = await seedAgent(companyId, { name: "Seller" });
    const scopedAgent = await seedAgent(companyId, { name: "Scoped", scopeJson: { mode: "restricted", customerIds: [work.customerIn.id], projectIds: [] } });
    const { applyPack } = await import("@/lib/packs");
    const installed = await applyPack(companyId, { userId: owner.userId, role: "owner" }, "crm");
    return { companyId, ...work, owner, restricted, seller, scopedAgent, installed };
}

const parse = (r: { text: string }) => JSON.parse(r.text);

maybe("the CRM pack installs collections, a view and a note, and installing again changes nothing", async () => {
    const w = await world();
    assert.deepEqual(w.installed.collections.map((c) => [c.key, c.created]), [["contact", true], ["deal", true]]);
    assert.deepEqual(w.installed.viewsCreated, ["Sales pipeline"]);
    assert.deepEqual(w.installed.notesCreated, ["How we sell"]);
    const { applyPack, listPacks } = await import("@/lib/packs");
    const again = await applyPack(w.companyId, { userId: w.owner.userId, role: "owner" }, "crm");
    assert.deepEqual(again.collections.map((c) => c.changed), [false, false]);
    assert.deepEqual(again.viewsCreated, []);
    assert.deepEqual(again.notesCreated, []);
    const [crm] = await listPacks(w.companyId);
    assert.equal(crm.installedVersion, 3);
});

maybe("an agent creates and moves a deal; Won waits for approval and applies when the call is repeated", async () => {
    const w = await world();
    const mcp = await mcpClientFor(w.companyId, w.seller.id);
    const created = await mcp.tool("create_record", {
        collection: "deal",
        data: { name: "Acme retainer", customer: w.customerIn.id, stage: "lead", value: 12000 },
    });
    assert.equal(created.isError, false, created.text);
    const deal = parse(created).record;
    assert.equal(deal.owner.type, "agent");
    assert.deepEqual(deal.data.value, { amount: 12000, currency: "EUR" });

    // An ungated move applies directly.
    const moved = parse(await mcp.tool("update_record", { recordId: deal.id, data: { stage: "negotiation" }, version: deal.version, note: "Budget approved" }));
    assert.equal(moved.record.stage, "negotiation");

    // Won is gated: next_step saves, the stage waits.
    const args = { recordId: deal.id, data: { stage: "won", next_step: "Kickoff" }, version: moved.record.version };
    const asked = parse(await mcp.tool("update_record", args));
    assert.equal(asked.stage.status, "approval_pending", asked.message);
    assert.equal(asked.record.stage, "negotiation");
    assert.equal(asked.record.data.next_step, "Kickoff");

    // Not approved yet: repeating does not move it.
    assert.equal(parse(await mcp.tool("update_record", args)).record.stage, "negotiation");

    actAs(w.owner);
    try {
        const route = await import("@/app/api/approvals/[id]/route");
        const res = await call(route.PATCH as never, `/api/approvals/${asked.stage.approvalId}`, { method: "PATCH", body: { status: "approved" }, params: { id: asked.stage.approvalId } });
        assert.equal(res.status, 200, res.text);
    } finally {
        actAs(null);
    }

    const done = parse(await mcp.tool("update_record", args));
    assert.equal(done.stage, undefined, done.message);
    assert.equal(done.record.stage, "won");

    const story = parse(await mcp.tool("get_record", { recordId: deal.id }));
    const kinds = story.events.map((e: { kind: string }) => e.kind);
    for (const kind of ["created", "stage_changed", "note", "approval", "updated"]) assert.ok(kinds.includes(kind), `timeline has ${kind}: ${kinds}`);

    const summary = parse(await mcp.tool("summarize_records", { collection: "deal", groupBy: "stage", measures: [{ op: "count" }, { op: "sum", field: "value" }] }));
    const won = summary.rows.find((r: { group: string }) => r.group === "won");
    assert.equal(won.values.count, 1);
    assert.equal(won.values.sum_value, 12000);
});

maybe("a person moves a deal to Won directly; a stale version on the same field is refused", async () => {
    const w = await world();
    const { createRecords, updateRecord } = await import("@/lib/records");
    const owner = { kind: "member" as const, userId: w.owner.userId, scope: null, role: "owner" as const };
    const [deal] = await createRecords(w.companyId, owner, "deal", [{ data: { name: "Beta", customer: w.customerIn.id, stage: "proposal" } }]);
    const first = await updateRecord(w.companyId, owner, { id: deal.id, data: { stage: "won" }, version: deal.version });
    assert.equal(first.pendingStage, null);
    assert.equal(first.record.stage, "won");
    await assert.rejects(updateRecord(w.companyId, owner, { id: deal.id, data: { stage: "lost" }, version: deal.version }), /changed since version/);
    // A different field with the old version is fine.
    const other = await updateRecord(w.companyId, owner, { id: deal.id, data: { next_step: "Invoice" }, version: deal.version });
    assert.equal(other.record.data.next_step, "Invoice");
});

maybe("records filed under a customer are hidden from people and agents outside it", async () => {
    const w = await world();
    const { createRecords, listRecords, getRecord, memberRecordCaller } = await import("@/lib/records");
    const owner = { kind: "member" as const, userId: w.owner.userId, scope: null, role: "owner" as const };
    const [inDeal, outDeal] = await createRecords(w.companyId, owner, "deal", [
        { data: { name: "In deal", customer: w.customerIn.id, stage: "lead" } },
        { data: { name: "Out deal", customer: w.customerOut.id, stage: "lead" } },
    ]);

    actAs(w.restricted);
    try {
        const route = await import("@/app/api/collections/[key]/records/route");
        const res = await call(route.GET as never, "/api/collections/deal/records", { params: { key: "deal" } });
        assert.equal(res.status, 200, res.text);
        assert.deepEqual((res.json.records as { id: string }[]).map((r) => r.id), [inDeal.id]);
        const one = await import("@/app/api/records/[id]/route");
        assert.equal((await call(one.GET as never, `/api/records/${outDeal.id}`, { params: { id: outDeal.id } })).status, 404);
        // Members cannot define collections.
        const defineRoute = await import("@/app/api/collections/route");
        const define = await call(defineRoute.POST as never, "/api/collections", { method: "POST", body: { name: "Invoice", fields: [{ key: "number", type: "text" }] } });
        assert.equal(define.status, 403);
    } finally {
        actAs(null);
    }

    const mcp = await mcpClientFor(w.companyId, w.scopedAgent.id);
    const seen = parse(await mcp.tool("list_records", { collection: "deal" }));
    assert.deepEqual(seen.records.map((r: { id: string }) => r.id), [inDeal.id]);
    const hidden = await mcp.tool("get_record", { recordId: outDeal.id });
    assert.equal(hidden.isError, true);
    const filing = await mcp.tool("create_record", { collection: "deal", data: { name: "Sneaky", customer: w.customerOut.id, stage: "lead" } });
    assert.equal(filing.isError, true, "an agent cannot file a record under a customer outside its scope");

    const page = await listRecords(w.companyId, memberRecordCaller({ userId: w.owner.userId, scope: null, role: "owner" }), { collection: "deal" });
    assert.equal(page.total, 2);
    await getRecord(w.companyId, owner, outDeal.id);
});

maybe("the Sales pipeline view fills its tables live with the viewer's access", async () => {
    const w = await world();
    const { createRecords } = await import("@/lib/records");
    const owner = { kind: "member" as const, userId: w.owner.userId, scope: null, role: "owner" as const };
    await createRecords(w.companyId, owner, "deal", [
        { data: { name: "In open", customer: w.customerIn.id, stage: "proposal", value: 1000, next_step: "Call", next_step_date: "2020-01-01" } },
        { data: { name: "Out open", customer: w.customerOut.id, stage: "proposal", value: 5000 } },
    ]);
    const { listViews, getView, memberViewCaller } = await import("@/lib/views");
    const ownerCaller = memberViewCaller({ userId: w.owner.userId, scope: null, role: "owner" });
    const [summary] = (await listViews(w.companyId, ownerCaller)).filter((v) => v.title === "Sales pipeline");
    const full = await getView(w.companyId, ownerCaller, summary.id);
    const byStage = full.panels.find((p) => p.id === "by-stage")!.data as { rows: Record<string, unknown>[] };
    assert.deepEqual(byStage.rows.map((r) => [r.group, r.count, r.sum_value]), [["Proposal", 2, 6000]]);
    const overdue = full.panels.find((p) => p.id === "overdue")!.data as { rows: Record<string, unknown>[] };
    assert.deepEqual(overdue.rows.map((r) => r.name), ["In open"]);

    const { loadMemberScope } = await import("@/lib/member-scope");
    const scope = await loadMemberScope(w.restricted.userId, w.companyId);
    const restrictedView = await getView(w.companyId, memberViewCaller({ userId: w.restricted.userId, scope, role: "member" }), summary.id);
    const open = restrictedView.panels.find((p) => p.id === "open-deals")!.data as { rows: Record<string, unknown>[] };
    assert.deepEqual(open.rows.map((r) => r.name), ["In open"], "a restricted member sees only their customer's deals");
});

maybe("CSV import validates rows and export returns what the person sees", async () => {
    const w = await world();
    actAs(w.owner);
    try {
        const importRoute = await import("@/app/api/collections/[key]/import/route");
        const csv = "Name,Email,Role\nAna Ruiz,ana@example.com,CTO\n,broken,\nBo Li,bo@example.com,CEO\n";
        const dry = await call(importRoute.POST as never, "/api/collections/contact/import", { method: "POST", body: { csv, dryRun: true }, params: { key: "contact" } });
        assert.equal(dry.status, 200, dry.text);
        assert.deepEqual([dry.json.total, dry.json.valid, (dry.json.invalid as unknown[]).length], [3, 2, 1]);
        const run = await call(importRoute.POST as never, "/api/collections/contact/import", { method: "POST", body: { csv }, params: { key: "contact" } });
        assert.equal(run.json.created, 2, run.text);

        const exportRoute = await import("@/app/api/collections/[key]/export/route");
        const out = await call(exportRoute.GET as never, "/api/collections/contact/export", { params: { key: "contact" } });
        assert.equal(out.status, 200);
        assert.match(out.text, /Ana Ruiz,ana@example.com/);
        assert.match(out.text, /Bo Li,bo@example.com/);
    } finally {
        actAs(null);
    }
});

maybe("global search finds records the person may see", async () => {
    const w = await world();
    const { createRecords } = await import("@/lib/records");
    const owner = { kind: "member" as const, userId: w.owner.userId, scope: null, role: "owner" as const };
    await createRecords(w.companyId, owner, "deal", [
        { data: { name: "Zephyr platform migration", customer: w.customerIn.id, stage: "lead" } },
        { data: { name: "Zephyr secret expansion", customer: w.customerOut.id, stage: "lead" } },
    ]);
    const { searchCompany } = await import("@/lib/search");
    const { loadMemberScope } = await import("@/lib/member-scope");
    const all = await searchCompany({ companyId: w.companyId, userId: w.owner.userId, isAdmin: true, scope: null }, { q: "zephyr", types: ["record"], limit: 10 });
    assert.equal(all.results.length, 2);
    assert.match(all.results[0].href, /^\/collections\/deal\?record=/);
    for (const result of all.results) {
        assert.match(result.snippet, /Stage: Lead/, "values read like the record page");
        assert.doesNotMatch(result.snippet, /[{}"]|customer|[0-9a-f]{8}-/, "no raw JSON or ids");
    }
    const scope = await loadMemberScope(w.restricted.userId, w.companyId);
    const mine = await searchCompany({ companyId: w.companyId, userId: w.restricted.userId, isAdmin: false, scope }, { q: "zephyr", types: ["record"], limit: 10 });
    assert.deepEqual(mine.results.map((r) => r.title), ["Zephyr platform migration"]);
});

maybe("record events start matching event automations", async () => {
    const w = await world();
    const db = await getDb();
    const { pipelines, pipelineRuns } = await getSchema();
    const { eq } = await import("drizzle-orm");
    const [pipeline] = await db.insert(pipelines).values({
        companyId: w.companyId, name: "Draft proposal", trigger: "event", status: "active",
        triggerConfig: { event: "record.stage_changed", collection: "deal", to: "proposal" },
        stepsJson: [{ name: "Draft" }], ownerAgentId: w.seller.id, createdByType: "agent", createdById: w.seller.id,
    }).returning();
    const { createRecords, updateRecord } = await import("@/lib/records");
    const owner = { kind: "member" as const, userId: w.owner.userId, scope: null, role: "owner" as const };
    const [deal] = await createRecords(w.companyId, owner, "deal", [{ data: { name: "Gamma", customer: w.customerIn.id, stage: "lead" } }]);
    await updateRecord(w.companyId, owner, { id: deal.id, data: { stage: "qualified" } });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await db.select().from(pipelineRuns).where(eq(pipelineRuns.pipelineId, pipeline.id))).length, 0, "other stages do not trigger");
    await updateRecord(w.companyId, owner, { id: deal.id, data: { stage: "proposal" } });
    let runs: unknown[] = [];
    for (let i = 0; i < 20 && runs.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 150));
        runs = await db.select().from(pipelineRuns).where(eq(pipelineRuns.pipelineId, pipeline.id));
    }
    assert.equal(runs.length, 1);
});

maybe("a rejected or expired stage approval shows on the record's history and never moves it", async () => {
    const w = await world();
    const mcp = await mcpClientFor(w.companyId, w.seller.id);
    const deal = parse(await mcp.tool("create_record", { collection: "deal", data: { name: "Delta", customer: w.customerIn.id, stage: "negotiation" } })).record;
    const args = { recordId: deal.id, data: { stage: "won" } };
    const asked = parse(await mcp.tool("update_record", args));
    assert.equal(asked.stage.status, "approval_pending");

    actAs(w.owner);
    try {
        const route = await import("@/app/api/approvals/[id]/route");
        const res = await call(route.PATCH as never, `/api/approvals/${asked.stage.approvalId}`, { method: "PATCH", body: { status: "rejected", resolutionNote: "Not signed yet" }, params: { id: asked.stage.approvalId } });
        assert.equal(res.status, 200, res.text);
    } finally {
        actAs(null);
    }
    let story = parse(await mcp.tool("get_record", { recordId: deal.id }));
    const outcome = story.events.find((e: { kind: string }) => e.kind === "approval_outcome");
    assert.ok(outcome, "the rejection is on the history");
    assert.match(outcome.note, /^Rejected: move to won\. Not signed yet/);
    assert.equal(story.record.stage, "negotiation");

    // Asking the same thing again after a rejection is refused, not re-asked.
    assert.equal(parse(await mcp.tool("update_record", args)).stage.status, "refused");

    // Another deal's ask that nobody answers expires.
    const other = parse(await mcp.tool("create_record", { collection: "deal", data: { name: "Epsilon", customer: w.customerIn.id, stage: "negotiation" } })).record;
    const again = parse(await mcp.tool("update_record", { recordId: other.id, data: { stage: "won" } }));
    assert.equal(again.stage.status, "approval_pending");
    const db = await getDb();
    const { approvals } = await getSchema();
    const { eq } = await import("drizzle-orm");
    await db.update(approvals).set({ requestedAt: new Date(Date.now() - 49 * 3600_000) }).where(eq(approvals.id, again.stage.approvalId));
    const { expireStaleApprovals } = await import("@/lib/approvals");
    assert.ok(await expireStaleApprovals() >= 1);
    story = parse(await mcp.tool("get_record", { recordId: other.id }));
    const notes = story.events.filter((e: { kind: string }) => e.kind === "approval_outcome").map((e: { note: string }) => e.note);
    assert.ok(notes.some((n: string) => n.startsWith("Expired: move to won")), notes.join(" | "));
    assert.equal(story.record.stage, "negotiation");
});

maybe("the invoice pack installs CRM first, then tracks an invoice from draft to paid; void needs approval", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Invoice Co", createdByUserId: creator.id }).returning();
    const work = await seedTwoTenantsOfWork(company.id);
    const owner = await seedHuman(company.id, "owner");
    const finance = await seedAgent(company.id, { name: "Ines" });
    const { applyPack, listPacks } = await import("@/lib/packs");
    const installed = await applyPack(company.id, { userId: owner.userId, role: "owner" }, "invoices");
    assert.deepEqual(installed.requiredInstalled, ["crm"]);
    assert.deepEqual(installed.viewsCreated, ["Receivables"]);
    const status = Object.fromEntries((await listPacks(company.id)).map((p) => [p.key, p.installedVersion]));
    assert.deepEqual(status, { crm: 3, invoices: 4, delivery: null, time: null, vendors: null, support: null, people: null, hiring: null, spend: null, product: null, privacy: null, security: null, content: null });
    assert.deepEqual((await applyPack(company.id, { userId: owner.userId, role: "owner" }, "invoices")).requiredInstalled, []);

    const mcp = await mcpClientFor(company.id, finance.id);
    const deal = parse(await mcp.tool("create_record", { collection: "deal", data: { name: "Acme retainer", customer: work.customerIn.id, stage: "negotiation" } })).record;
    const fileId = randomUUID();
    const created = await mcp.tool("create_record", { collection: "invoice", data: {
        number: "2026-0042", customer: work.customerIn.id, deal: deal.id, amount: 1210, status: "draft",
        issue_date: "2020-01-01", due_date: "2020-01-31", provider: "Stripe", pdf: `emperor://artifact/${fileId}`,
    } });
    assert.equal(created.isError, false, created.text);
    const invoice = parse(created).record;
    assert.equal(invoice.title, "2026-0042");
    assert.equal(invoice.data.pdf, `emperor://artifact/${fileId}`);

    parse(await mcp.tool("update_record", { recordId: invoice.id, data: { status: "sent" }, note: "Emailed to Acme" }));
    const late = parse(await mcp.tool("list_records", { collection: "invoice", where: [{ field: "status", op: "eq", value: "sent" }, { field: "due_date", op: "lt", value: "$today" }] }));
    assert.deepEqual(late.records.map((r: { id: string }) => r.id), [invoice.id]);
    parse(await mcp.tool("update_record", { recordId: invoice.id, data: { status: "overdue" } }));

    const voided = parse(await mcp.tool("update_record", { recordId: invoice.id, data: { status: "void" } }));
    assert.equal(voided.stage.status, "approval_pending");
    assert.equal(voided.record.stage, "overdue");

    const paid = parse(await mcp.tool("update_record", { recordId: invoice.id, data: { status: "paid", paid_date: "2020-02-10" }, note: "Bank transfer received" }));
    assert.equal(paid.record.stage, "paid");
    const owed = parse(await mcp.tool("summarize_records", { collection: "invoice", groupBy: "status", measures: [{ op: "sum", field: "amount" }] }));
    assert.deepEqual(owed.rows.map((r: { group: string; values: { sum_amount: number } }) => [r.group, r.values.sum_amount]), [["paid", 1210]]);
});

maybe("uninstalling a pack archives it and keeps the records; reinstalling brings everything back; a needed pack is refused", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Undo Co", createdByUserId: creator.id }).returning();
    const work = await seedTwoTenantsOfWork(company.id);
    const owner = await seedHuman(company.id, "owner");
    const agent = await seedAgent(company.id, { name: "Sam" });
    const person = { userId: owner.userId, role: "owner" as const };
    const { applyPack, removePack, listPacks } = await import("@/lib/packs");
    await applyPack(company.id, person, "invoices");
    const mcp = await mcpClientFor(company.id, agent.id);
    const deal = parse(await mcp.tool("create_record", { collection: "deal", data: { name: "Zephyr rollout", customer: work.customerIn.id, stage: "lead" } })).record;

    // The agent's knowledge search finds the deal next to the notes, and its index names the collections.
    const found = parse(await mcp.tool("search_knowledge", { query: "zephyr" }));
    assert.ok(found.records.some((line: string) => line.includes("Zephyr rollout") && line.includes(deal.id)), JSON.stringify(found));
    const { buildLeanContext } = await import("@/lib/lean-context");
    assert.match((await buildLeanContext({ companyId: company.id, agentId: agent.id })).knowledgeIndex, /Collections \(typed lists[^)]*\): .*Deals/);

    await assert.rejects(removePack(company.id, person, "crm"), /Invoice tracking needs CRM/);
    const invoicesGone = await removePack(company.id, person, "invoices");
    assert.deepEqual(invoicesGone.collectionsArchived, ["invoice"]);
    assert.deepEqual(invoicesGone.viewsArchived, ["Receivables"]);
    const crmGone = await removePack(company.id, person, "crm");
    assert.deepEqual(crmGone.collectionsArchived.sort(), ["contact", "deal"]);
    assert.equal(crmGone.recordsKept, 1);
    assert.deepEqual(Object.fromEntries((await listPacks(company.id)).map((p) => [p.key, p.installedVersion])), { crm: null, invoices: null, delivery: null, time: null, vendors: null, support: null, people: null, hiring: null, spend: null, product: null, privacy: null, security: null, content: null });
    assert.equal(parse(await mcp.tool("search_knowledge", { query: "zephyr" })).records, undefined);
    assert.equal((await mcp.tool("list_records", { collection: "deal" })).isError, true);

    const back = await applyPack(company.id, person, "crm");
    assert.deepEqual(back.collections.map((c) => c.created), [false, false]);
    assert.ok(back.restored.includes("deal") && back.restored.includes("Sales pipeline") && back.restored.includes("How we sell"), JSON.stringify(back));
    const again = parse(await mcp.tool("list_records", { collection: "deal" }));
    assert.deepEqual(again.records.map((r: { id: string }) => r.id), [deal.id]);
});

maybe("a restricted collection is invisible to everyone not on its list: people, groups, agents, operators, search and views", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Secret Sales Co", createdByUserId: creator.id }).returning();
    const work = await seedTwoTenantsOfWork(company.id);
    const owner = await seedHuman(company.id, "owner");
    const admin = await seedHuman(company.id, "admin");
    const developer = await seedHuman(company.id, "member");
    const seller = await seedHuman(company.id, "member");
    const marketer = await seedHuman(company.id, "member");
    const salesBot = await seedAgent(company.id, { name: "Sales Bot" });
    const codeBot = await seedAgent(company.id, { name: "Code Bot" });
    const { applyPack } = await import("@/lib/packs");
    const { createGroup } = await import("@/lib/groups");
    const records = await import("@/lib/records");
    const { searchCompany } = await import("@/lib/search");
    await applyPack(company.id, { userId: owner.userId, role: "owner" }, "crm");
    const ownerCaller = records.memberRecordCaller({ userId: owner.userId, scope: null, role: "owner" });
    const [deal] = await records.createRecords(company.id, ownerCaller, "deal", [{ data: { name: "Quasar renewal", customer: work.customerIn.id, stage: "lead" } }]);
    const group = await createGroup(company.id, { type: "system", id: null }, { title: "Marketing", humanUserIds: [marketer.userId] });

    const asMember = (userId: string, role: "member" | "admin" | "owner" = "member") => records.memberRecordCaller({ userId, scope: null, role });
    const sees = async (caller: Parameters<typeof records.listCollections>[1]) => (await records.listCollections(company.id, caller)).some((c) => c.key === "deal");
    assert.equal(await sees(asMember(developer.userId)), true, "open by default");

    // Agents never change access; members who are not admins neither.
    await assert.rejects(records.setCollectionAccess(company.id, asMember(seller.userId), "deal", { users: [seller.userId] }), /owners and admins/);
    await assert.rejects(records.setCollectionAccess(company.id, ownerCaller, "deal", { users: [randomUUID()] }), /not in this company/);
    const restricted = await records.setCollectionAccess(company.id, ownerCaller, "deal", { users: [seller.userId], agents: [salesBot.id], groups: [group.id] });
    assert.deepEqual(restricted.access?.users, [seller.userId]);

    assert.equal(await sees(asMember(developer.userId)), false, "developer");
    assert.equal(await sees(asMember(seller.userId)), true, "seller on the list");
    assert.equal(await sees(asMember(marketer.userId)), true, "member of a listed group");
    assert.equal(await sees(asMember(admin.userId, "admin")), true, "admins always");
    await assert.rejects(records.getRecord(company.id, asMember(developer.userId), deal.id), records.RecordNotFoundError);
    await assert.rejects(records.listRecords(company.id, asMember(developer.userId), { collection: "deal" }), records.RecordNotFoundError);

    // ⌘K search
    const hits = async (userId: string, isAdmin: boolean) => (await searchCompany({ companyId: company.id, userId, isAdmin, scope: null }, { q: "quasar", types: ["record"], limit: 10 })).results.length;
    assert.equal(await hits(developer.userId, false), 0);
    assert.equal(await hits(seller.userId, false), 1);
    assert.equal(await hits(owner.userId, true), 1);

    // Agents through MCP: list, get, search_knowledge.
    const codeMcp = await mcpClientFor(company.id, codeBot.id);
    assert.equal(parse(await codeMcp.tool("list_collections", {})).collections.some((c: { key: string }) => c.key === "deal"), false);
    assert.equal((await codeMcp.tool("get_record", { recordId: deal.id })).isError, true);
    assert.equal(parse(await codeMcp.tool("search_knowledge", { query: "quasar" })).records, undefined);
    const salesMcp = await mcpClientFor(company.id, salesBot.id);
    assert.equal(parse(await salesMcp.tool("get_record", { recordId: deal.id })).record.id, deal.id);

    // An operator token (Claude or Codex acting for a person) sees what that person sees.
    const devOperator = await mcpClientFor(company.id, null, developer.userId);
    assert.equal(parse(await devOperator.tool("list_collections", {})).collections.some((c: { key: string }) => c.key === "deal"), false);
    const sellerOperator = await mcpClientFor(company.id, null, seller.userId);
    assert.equal(parse(await sellerOperator.tool("list_collections", {})).collections.some((c: { key: string }) => c.key === "deal"), true);

    // A dashboard reading Deals shows nothing to someone off the list.
    const { resolveRecordSource } = await import("@/lib/view-record-source");
    const { memberViewCaller } = await import("@/lib/views");
    const panel = (userId: string) => resolveRecordSource(company.id, memberViewCaller({ userId, scope: null, role: "member" }), { collection: "deal", fields: ["name"] } as never);
    assert.deepEqual((await panel(developer.userId)).rows, [{ note: "This collection is not available to you." }]);
    assert.equal(JSON.stringify(await panel(developer.userId)).includes("Quasar"), false);
    assert.equal((await panel(seller.userId)).rows.length, 1);

    // Open it again.
    await records.setCollectionAccess(company.id, ownerCaller, "deal", "everyone");
    assert.equal(await sees(asMember(developer.userId)), true);
});

maybe("the REST twin (/api/mcp/records/<tool>, used by Hermes) runs the MCP tools: same scope, access lists and ask-first", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Rest Co", createdByUserId: creator.id }).returning();
    const work = await seedTwoTenantsOfWork(company.id);
    const owner = await seedHuman(company.id, "owner");
    const seller = await seedAgent(company.id, { name: "Hermes Seller" });
    const coder = await seedAgent(company.id, { name: "Hermes Coder" });
    const { applyPack } = await import("@/lib/packs");
    await applyPack(company.id, { userId: owner.userId, role: "owner" }, "crm");
    const route = await import("@/app/api/mcp/records/[tool]/route");
    const sellerAuth = bearer(await seedMcpToken(company.id, seller.id));
    const coderAuth = bearer(await seedMcpToken(company.id, coder.id));
    const post = (tool: string, auth: Record<string, string>, body: unknown) => call(route.POST, `/api/mcp/records/${tool}`, { method: "POST", headers: auth, body, params: { tool } });

    const created = await post("create_record", sellerAuth, { collection: "deal", data: { name: "Nebula expansion", customer: work.customerIn.id, stage: "lead" } });
    assert.equal(created.status, 200, created.text);
    const dealId = (created.json.record as { id: string }).id;
    const list = await post("list_records", sellerAuth, { collection: "deal", search: "nebula" });
    assert.deepEqual((list.json.records as { id: string }[]).map((r) => r.id), [dealId]);

    // Gated stage: saved as a request, never applied.
    const won = await post("update_record", sellerAuth, { recordId: dealId, data: { stage: "won" } });
    assert.equal(won.status, 200, won.text);
    assert.equal((won.json.stage as { status: string }).status, "approval_pending");
    // Ask-first on define_collection holds over REST too.
    const defined = await post("define_collection", sellerAuth, { name: "Secret", fields: [{ key: "name", label: "Name", type: "text" }] });
    assert.notEqual(defined.status, 200, defined.text);

    // Access lists hold over REST.
    const records = await import("@/lib/records");
    await records.setCollectionAccess(company.id, records.memberRecordCaller({ userId: owner.userId, scope: null, role: "owner" }), "deal", { agents: [seller.id] });
    assert.equal((await post("get_record", coderAuth, { recordId: dealId })).status, 404);
    assert.equal((await post("get_record", sellerAuth, { recordId: dealId })).status, 200);
    const knowledgeRoute = await import("@/app/api/mcp/knowledge/search/route");
    const coderSearch = await call(knowledgeRoute.GET, "/api/mcp/knowledge/search?q=nebula", { headers: coderAuth });
    assert.equal(coderSearch.json.records, undefined);
    const sellerSearch = await call(knowledgeRoute.GET, "/api/mcp/knowledge/search?q=nebula", { headers: sellerAuth });
    assert.ok((sellerSearch.json.records as string[]).some((l) => l.includes(dealId)));

    assert.equal((await post("drop_table", sellerAuth, {})).status, 404);
});

maybe("client delivery: sending needs approval, Accepted locks the deliverable, only an owner or admin reopens it on its own", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Delivery Co", createdByUserId: creator.id }).returning();
    const work = await seedTwoTenantsOfWork(company.id);
    const owner = await seedHuman(company.id, "owner");
    const member = await seedHuman(company.id, "member");
    const pm = await seedAgent(company.id, { name: "Dora" });
    const { applyPack } = await import("@/lib/packs");
    const installed = await applyPack(company.id, { userId: owner.userId, role: "owner" }, "delivery");
    assert.deepEqual(installed.requiredInstalled, ["crm"]);
    assert.deepEqual(installed.viewsCreated, ["Delivery"]);

    const mcp = await mcpClientFor(company.id, pm.id);
    const engagement = parse(await mcp.tool("create_record", { collection: "engagement", data: { name: "Acme — website retainer", customer: work.customerIn.id, kind: "Retainer", status: "proposed" } })).record;
    const created = await mcp.tool("create_record", { collection: "deliverable", data: { name: "Homepage design", engagement: engagement.id, customer: work.customerIn.id, status: "internal_review", due_date: "2020-01-10" } });
    assert.equal(created.isError, false, created.text);
    const deliverable = parse(created).record;

    // Due within a week or late: relative dates in filters.
    const due = parse(await mcp.tool("list_records", { collection: "deliverable", where: [{ field: "due_date", op: "lte", value: "$today+7" }] }));
    assert.deepEqual(due.records.map((r: { id: string }) => r.id), [deliverable.id]);

    // Sending to the client asks a person.
    const sent = parse(await mcp.tool("update_record", { recordId: deliverable.id, data: { status: "sent" } }));
    assert.equal(sent.stage.status, "approval_pending");

    // A person accepts it: now it is locked.
    const records = await import("@/lib/records");
    const ownerCaller = records.memberRecordCaller({ userId: owner.userId, scope: null, role: "owner" });
    const memberCaller = records.memberRecordCaller({ userId: member.userId, scope: null, role: "member" });
    await records.updateRecord(company.id, ownerCaller, { id: deliverable.id, data: { status: "accepted", accepted_date: "2020-01-12" } });

    const edit = await mcp.tool("update_record", { recordId: deliverable.id, data: { name: "Homepage v2" } });
    assert.equal(edit.isError, true);
    assert.match(edit.text, /locked at \\"Accepted\\"/);
    const archive = await mcp.tool("archive_record", { recordId: deliverable.id });
    assert.equal(archive.isError, true);
    const noted = await mcp.tool("update_record", { recordId: deliverable.id, note: "Client confirmed by email" });
    assert.equal(noted.isError, false, noted.text);
    await assert.rejects(records.updateRecord(company.id, memberCaller, { id: deliverable.id, data: { status: "changes_requested" } }), /locked/);
    await assert.rejects(records.setRecordArchived(company.id, memberCaller, deliverable.id, true), /locked/);
    // An owner cannot edit and reopen in one change…
    await assert.rejects(records.updateRecord(company.id, ownerCaller, { id: deliverable.id, data: { status: "changes_requested", name: "Homepage v2" } }), /move it back to an earlier stage on its own/);
    // …but can reopen it on its own, and then it can change again.
    const reopened = await records.updateRecord(company.id, ownerCaller, { id: deliverable.id, data: { status: "changes_requested" } });
    assert.equal(reopened.record.stage, "changes_requested");
    const after = await mcp.tool("update_record", { recordId: deliverable.id, data: { client_feedback: "Bigger logo" } });
    assert.equal(after.isError, false, after.text);
});

maybe("time & leave: an agent drafts and submits, only a person approves, approved timesheets and leave are locked", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Time Co", createdByUserId: creator.id }).returning();
    const work = await seedTwoTenantsOfWork(company.id);
    const owner = await seedHuman(company.id, "owner");
    const ana = await seedHuman(company.id, "member");
    const helper = await seedAgent(company.id, { name: "Tess" });
    const { applyPack } = await import("@/lib/packs");
    const installed = await applyPack(company.id, { userId: owner.userId, role: "owner" }, "time");
    assert.deepEqual(installed.requiredInstalled, []);
    assert.deepEqual(installed.viewsCreated, ["Time & leave"]);

    const mcp = await mcpClientFor(company.id, helper.id);
    const person = { type: "user", id: ana.userId };
    const draft = await mcp.tool("create_record", { collection: "timesheet", data: {
        name: "Ana — 2020-01-06 — Acme", person, week_start: "2020-01-06", customer: work.customerIn.id, billable: true,
        mon: 8, tue: 7.5, wed: 8, thu: 6, fri: 4, notes: "Homepage design", status: "draft",
    } });
    assert.equal(draft.isError, false, draft.text);
    const sheet = parse(draft).record;
    assert.equal(sheet.data.hours, 33.5);
    const forged = await mcp.tool("update_record", { recordId: sheet.id, data: { hours: 40 } });
    assert.equal(forged.isError, true);
    assert.match(forged.text, /calculated by Emperor/);
    parse(await mcp.tool("update_record", { recordId: sheet.id, data: { status: "submitted" } }));

    // The agent cannot approve: it becomes a request for a person.
    const asked = parse(await mcp.tool("update_record", { recordId: sheet.id, data: { status: "approved" } }));
    assert.equal(asked.stage.status, "approval_pending");
    assert.equal(asked.record.stage, "submitted");

    // Billable hours by customer (the view's panel source).
    const billable = parse(await mcp.tool("summarize_records", { collection: "timesheet", where: [{ field: "billable", op: "eq", value: true }], groupBy: "customer", measures: [{ op: "sum", field: "hours" }] }));
    assert.deepEqual(billable.rows.map((r: { values: { sum_hours: number } }) => r.values.sum_hours), [33.5]);

    // A manager approves: locked.
    const records = await import("@/lib/records");
    const ownerCaller = records.memberRecordCaller({ userId: owner.userId, scope: null, role: "owner" });
    const anaCaller = records.memberRecordCaller({ userId: ana.userId, scope: null, role: "member" });
    await records.updateRecord(company.id, ownerCaller, { id: sheet.id, data: { status: "approved" } });
    await assert.rejects(records.updateRecord(company.id, anaCaller, { id: sheet.id, data: { fri: 8 } }), /locked/);
    const changed = await mcp.tool("update_record", { recordId: sheet.id, data: { fri: 8 } });
    assert.equal(changed.isError, true);

    // Leave: requested by the agent for Ana, approved by a person, visible as "away".
    const today = new Date().toISOString().slice(0, 10);
    const leave = parse(await mcp.tool("create_record", { collection: "leave", data: {
        name: "Ana — holiday", person, type: "Holiday", start_date: today, end_date: today, days: 1, status: "requested",
    } }));
    const leaveId: string = leave.record.id;
    {
        await records.updateRecord(company.id, ownerCaller, { id: leaveId, data: { status: "approved" } });
        const away = parse(await mcp.tool("list_records", { collection: "leave", where: [
            { field: "status", op: "in", value: ["approved"] }, { field: "end_date", op: "gte", value: "$today" }, { field: "start_date", op: "lte", value: "$today+14" },
        ] }));
        assert.deepEqual(away.records.map((r: { id: string }) => r.id), [leaveId]);
        await assert.rejects(records.updateRecord(company.id, anaCaller, { id: leaveId, data: { status: "cancelled" } }), /locked/);
    }
});

maybe("vendors & contracts: Emperor calculates notice and cancel-by dates; agents cannot sign, pay or cancel", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Vendor Co", createdByUserId: creator.id }).returning();
    const owner = await seedHuman(company.id, "owner");
    const ops = await seedAgent(company.id, { name: "Vera" });
    const { applyPack } = await import("@/lib/packs");
    const installed = await applyPack(company.id, { userId: owner.userId, role: "owner" }, "vendors");
    assert.deepEqual(installed.viewsCreated, ["Vendors & contracts"]);

    const day = (offset: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
    const mcp = await mcpClientFor(company.id, ops.id);
    const person = { type: "user", id: owner.userId };
    const sub = parse(await mcp.tool("create_record", { collection: "subscription", data: {
        name: "Figma", owner_person: person, status: "trial", cost: { amount: 450, currency: "EUR" }, billing: "Annual",
        renewal_date: day(40), notice_days: 30, seats: 10, seats_used: 3, personal_data: true,
    } })).record;
    assert.equal(sub.data.cancel_by, day(10));

    // Paying needs a person.
    const pay = parse(await mcp.tool("update_record", { recordId: sub.id, data: { status: "active" } }));
    assert.equal(pay.stage.status, "approval_pending");

    // The calculated date cannot be overwritten.
    const forged = await mcp.tool("update_record", { recordId: sub.id, data: { cancel_by: day(90) } });
    assert.equal(forged.isError, true);

    const contract = parse(await mcp.tool("create_record", { collection: "contract", data: {
        name: "Office lease — Main St", counterparty: "Main St Properties s.r.o.", kind: "Lease", side: "Landlord",
        end_date: day(100), auto_renews: true, notice_days: 90, status: "draft",
    } })).record;
    assert.equal(contract.data.notice_date, day(10));
    const signed = parse(await mcp.tool("update_record", { recordId: contract.id, data: { status: "signed" } }));
    assert.equal(signed.stage.status, "approval_pending");

    const records = await import("@/lib/records");
    const ownerCaller = records.memberRecordCaller({ userId: owner.userId, scope: null, role: "owner" });
    await records.updateRecord(company.id, ownerCaller, { id: contract.id, data: { status: "signed", signed_date: day(-300) } });

    const notices = parse(await mcp.tool("list_records", { collection: "contract", where: [
        { field: "status", op: "in", value: ["signed"] }, { field: "notice_date", op: "gte", value: "$today" }, { field: "notice_date", op: "lte", value: "$today+60" },
    ] }));
    assert.deepEqual(notices.records.map((r: { id: string }) => r.id), [contract.id]);
    const noDpa = parse(await mcp.tool("list_records", { collection: "subscription", where: [
        { field: "personal_data", op: "eq", value: true }, { field: "dpa_signed", op: "neq", value: true },
    ] }));
    assert.deepEqual(noDpa.records.map((r: { id: string }) => r.id), [sub.id]);

    // Extending the lease moves the notice date with it.
    const extended = await records.updateRecord(company.id, ownerCaller, { id: contract.id, data: { end_date: day(465) } });
    assert.equal(extended.record.data.notice_date, day(375));
});

maybe("support & requests: the due date follows the promise, overdue requests surface, and declining asks a person", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Support Co", createdByUserId: creator.id }).returning();
    const owner = await seedHuman(company.id, "owner");
    const agent = await seedAgent(company.id, { name: "Sam" });
    const { applyPack } = await import("@/lib/packs");
    const installed = await applyPack(company.id, { userId: owner.userId, role: "owner" }, "support");
    assert.deepEqual(installed.requiredInstalled, ["crm"]);
    assert.deepEqual(installed.viewsCreated, ["Requests"]);

    const day = (offset: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
    const mcp = await mcpClientFor(company.id, agent.id);
    const fresh = parse(await mcp.tool("create_record", { collection: "request", data: {
        subject: "Add two users to the portal", channel: "Email", type: "Access", priority: "high", status: "new",
        received_date: day(0), response_days: 2,
    } })).record;
    assert.equal(fresh.data.due_date, day(2));
    const late = parse(await mcp.tool("create_record", { collection: "request", data: {
        subject: "Invoice shows the wrong VAT", type: "Billing", priority: "normal", status: "triaged",
        received_date: day(-10), response_days: 5,
    } })).record;
    assert.equal(late.data.due_date, day(-5));

    const overdue = parse(await mcp.tool("list_records", { collection: "request", where: [
        { field: "status", op: "in", value: ["new", "triaged", "in_progress"] }, { field: "due_date", op: "lt", value: "$today" },
    ] }));
    assert.deepEqual(overdue.records.map((r: { id: string }) => r.id), [late.id]);

    const declined = parse(await mcp.tool("update_record", { recordId: fresh.id, data: { status: "declined" } }));
    assert.equal(declined.stage.status, "approval_pending");

    const idea = parse(await mcp.tool("create_record", { collection: "feedback", data: {
        subject: "Export reports to Excel", kind: "Feature request", request: fresh.id, votes: 3, status: "new",
    } })).record;
    const planned = parse(await mcp.tool("update_record", { recordId: idea.id, data: { status: "planned" } }));
    assert.equal(planned.stage.status, "approval_pending");

    // Every panel of the installed view loads.
    const { resolveRecordPanels } = await import("@/lib/view-record-source");
    const pack = (await import("@/content/packs/support.json")).default;
    const panels = await resolveRecordPanels(company.id, { kind: "member", userId: owner.userId, role: "owner", scope: null } as never, pack.views[0].panels as never[]);
    for (const p of panels as { id: string; data: { columns: { key: string }[]; rows: Record<string, unknown>[] } }[]) {
        assert.notEqual(p.data.columns[0]?.key, "note", `${p.id}: ${String(p.data.rows[0]?.note)}`);
    }
});

maybe("people ops: probation end is calculated, leaving needs a person and locks the record, and every panel loads", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "People Co", createdByUserId: creator.id }).returning();
    const owner = await seedHuman(company.id, "owner");
    const agent = await seedAgent(company.id, { name: "Hana" });
    const { applyPack } = await import("@/lib/packs");
    const installed = await applyPack(company.id, { userId: owner.userId, role: "owner" }, "people");
    assert.deepEqual(installed.viewsCreated, ["People ops"]);

    const day = (offset: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
    const mcp = await mcpClientFor(company.id, agent.id);
    const joiner = parse(await mcp.tool("create_record", { collection: "employee", data: {
        name: "Mia Novak", role: "Designer", team: "Design", employment: "Full-time", status: "offer_accepted",
        start_date: day(14), probation_days: 90,
    } })).record;
    assert.equal(joiner.data.probation_end, day(104));
    const laptop = parse(await mcp.tool("create_record", { collection: "equipment", data: {
        name: "MacBook Pro 14", kind: "Laptop", serial: "C02XYZ", holder: joiner.id, status: "assigned",
        purchase_date: day(-30), warranty_days: 365, encrypted: true,
    } })).record;
    assert.equal(laptop.data.warranty_until, day(335));

    const leaving = parse(await mcp.tool("update_record", { recordId: joiner.id, data: { status: "offboarding" } }));
    assert.equal(leaving.stage.status, "approval_pending");

    const records = await import("@/lib/records");
    const ownerCaller = records.memberRecordCaller({ userId: owner.userId, scope: null, role: "owner" });
    await records.updateRecord(company.id, ownerCaller, { id: joiner.id, data: { status: "left", end_date: day(0) } });
    const edit = await mcp.tool("update_record", { recordId: joiner.id, data: { role: "Lead designer" } });
    assert.equal(edit.isError, true);
    assert.match(edit.text, /locked/);

    const { resolveRecordPanels } = await import("@/lib/view-record-source");
    const pack = (await import("@/content/packs/people.json")).default;
    const panels = await resolveRecordPanels(company.id, { kind: "member", userId: owner.userId, role: "owner", scope: null } as never, pack.views[0].panels as never[]);
    for (const p of panels as { id: string; data: { columns: { key: string }[]; rows: Record<string, unknown>[] } }[]) {
        assert.notEqual(p.data.columns[0]?.key, "note", `${p.id}: ${String(p.data.rows[0]?.note)}`);
    }
});

async function assertPanelsLoad(companyId: string, ownerUserId: string, packKey: string) {
    const { resolveRecordPanels } = await import("@/lib/view-record-source");
    const { packByKey } = await import("@/lib/packs");
    const pack = packByKey(packKey)!;
    const panels = await resolveRecordPanels(companyId, { kind: "member", userId: ownerUserId, role: "owner", scope: null } as never, pack.views![0].panels as never[]);
    for (const p of panels as { id: string; data: { columns: { key: string }[]; rows: Record<string, unknown>[] } }[]) {
        assert.notEqual(p.data.columns[0]?.key, "note", `${packKey}/${p.id}: ${String(p.data.rows[0]?.note)}`);
    }
}

maybe("hiring: an agent screens and schedules, a person decides, and the deletion date follows the decision", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Hiring Co", createdByUserId: creator.id }).returning();
    const owner = await seedHuman(company.id, "owner");
    const agent = await seedAgent(company.id, { name: "Rhea" });
    const { applyPack } = await import("@/lib/packs");
    const installed = await applyPack(company.id, { userId: owner.userId, role: "owner" }, "hiring");
    assert.deepEqual(installed.viewsCreated, ["Hiring"]);
    assert.deepEqual(installed.notesCreated, ["How we hire"]);

    const day = (offset: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
    const mcp = await mcpClientFor(company.id, agent.id);
    const manager = { type: "user", id: owner.userId };
    const role = parse(await mcp.tool("create_record", { collection: "opening", data: {
        name: "Senior designer", team: "Design", hiring_manager: manager, status: "draft", scorecard: "5+ years product design\nDesign systems",
    } })).record;
    const opened = parse(await mcp.tool("update_record", { recordId: role.id, data: { status: "open" } }));
    assert.equal(opened.stage.status, "approval_pending");

    const ana = parse(await mcp.tool("create_record", { collection: "candidate", data: {
        name: "Ana Petrova", role: role.id, email: "ana@example.com", source: "Referral", stage: "applied", applied_date: day(-10), fit: "strong",
        screening_notes: "5+ years: met (7 years at Studio X)\nDesign systems: met",
    } })).record;
    const ben = parse(await mcp.tool("create_record", { collection: "candidate", data: {
        name: "Ben Ito", role: role.id, stage: "applied", applied_date: day(-2), fit: "weak",
    } })).record;

    const waiting = parse(await mcp.tool("list_records", { collection: "candidate", where: [
        { field: "stage", op: "in", value: ["applied"] }, { field: "applied_date", op: "lt", value: "$today-7" },
    ] }));
    assert.deepEqual(waiting.records.map((r: { id: string }) => r.id), [ana.id]);

    // Interviews move freely; an offer and a "no" each wait for a person.
    parse(await mcp.tool("update_record", { recordId: ana.id, data: { stage: "interview", next_step_date: day(2) } }));
    assert.equal(parse(await mcp.tool("update_record", { recordId: ana.id, data: { stage: "offer" } })).stage.status, "approval_pending");
    assert.equal(parse(await mcp.tool("update_record", { recordId: ben.id, data: { stage: "rejected" } })).stage.status, "approval_pending");

    const records = await import("@/lib/records");
    const ownerCaller = records.memberRecordCaller({ userId: owner.userId, scope: null, role: "owner" });
    const rejected = await records.updateRecord(company.id, ownerCaller, { id: ben.id, data: { stage: "rejected", decision_date: day(-200), retention_days: 180 } });
    assert.equal(rejected.record.data.delete_by, day(-20));
    const due = parse(await mcp.tool("list_records", { collection: "candidate", where: [
        { field: "stage", op: "in", value: ["rejected", "withdrawn"] }, { field: "delete_by", op: "lte", value: "$today" }, { field: "keep_consent", op: "neq", value: true },
    ] }));
    assert.deepEqual(due.records.map((r: { id: string }) => r.id), [ben.id]);

    await assertPanelsLoad(company.id, owner.userId, "hiring");
});

maybe("spend: an agent logs a receipt, a person approves, missing receipts and money owed surface, reimbursed locks", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Spend Co", createdByUserId: creator.id }).returning();
    const owner = await seedHuman(company.id, "owner");
    const agent = await seedAgent(company.id, { name: "Penny" });
    const { applyPack } = await import("@/lib/packs");
    const installed = await applyPack(company.id, { userId: owner.userId, role: "owner" }, "spend");
    assert.deepEqual(installed.viewsCreated, ["Spend"]);

    const day = (offset: number) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
    const mcp = await mcpClientFor(company.id, agent.id);
    const me = { type: "user", id: owner.userId };
    const flight = parse(await mcp.tool("create_record", { collection: "expense", data: {
        name: "Lufthansa — Vienna flight", spender: me, spent_on: day(-3), amount: { amount: 214.5, currency: "EUR" }, category: "Travel",
        paid_with: "Personal card or cash", receipt: "https://example.com/receipt.pdf", rebillable: true, status: "submitted",
    } })).record;
    const taxi = parse(await mcp.tool("create_record", { collection: "expense", data: {
        name: "Taxi to airport", spender: me, spent_on: day(-3), amount: { amount: 38, currency: "EUR" }, category: "Travel",
        paid_with: "Personal card or cash", status: "submitted",
    } })).record;

    const missing = parse(await mcp.tool("list_records", { collection: "expense", where: [{ field: "receipt", op: "empty" }] }));
    assert.deepEqual(missing.records.map((r: { id: string }) => r.id), [taxi.id]);
    assert.equal(parse(await mcp.tool("update_record", { recordId: flight.id, data: { status: "approved" } })).stage.status, "approval_pending");

    const request = parse(await mcp.tool("create_record", { collection: "purchase", data: {
        name: "27-inch monitor", requester: me, amount: { amount: 300, currency: "EUR" }, reason: "Second screen for design work", status: "requested",
    } })).record;
    assert.equal(parse(await mcp.tool("update_record", { recordId: request.id, data: { status: "approved" } })).stage.status, "approval_pending");

    const records = await import("@/lib/records");
    const ownerCaller = records.memberRecordCaller({ userId: owner.userId, scope: null, role: "owner" });
    await records.updateRecord(company.id, ownerCaller, { id: flight.id, data: { status: "approved" } });
    const owed = parse(await mcp.tool("list_records", { collection: "expense", where: [
        { field: "status", op: "in", value: ["approved"] }, { field: "paid_with", op: "eq", value: "Personal card or cash" },
    ] }));
    assert.deepEqual(owed.records.map((r: { id: string }) => r.id), [flight.id]);

    parse(await mcp.tool("update_record", { recordId: flight.id, data: { status: "reimbursed" } }));
    const edit = await mcp.tool("update_record", { recordId: flight.id, data: { amount: { amount: 999, currency: "EUR" } } });
    assert.equal(edit.isError, true);
    assert.match(edit.text, /locked/);

    await assertPanelsLoad(company.id, owner.userId, "spend");
});

maybe("bill a client: accepted work, approved hours and rebillable costs become one draft; nothing is billed twice; void frees it", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies, customers } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Agency Co", createdByUserId: creator.id }).returning();
    const owner = await seedHuman(company.id, "owner");
    const agent = await seedAgent(company.id, { name: "Bill" });
    const [acme] = await db.insert(customers).values({ id: randomUUID(), companyId: company.id, name: "Acme" }).returning();
    const { applyPack } = await import("@/lib/packs");
    const person = { userId: owner.userId, role: "owner" as const };
    for (const key of ["invoices", "delivery", "time", "spend"]) await applyPack(company.id, person, key);

    const records = await import("@/lib/records");
    const me = records.memberRecordCaller({ userId: owner.userId, scope: null, role: "owner" });
    const make = async (collection: string, data: Record<string, unknown>) => (await records.createRecords(company.id, me, collection, [{ data }]))[0];
    const eur = (amount: number) => ({ amount, currency: "EUR" });
    const user = { type: "user", id: owner.userId };
    const engagement = await make("engagement", { name: "Acme retainer", customer: acme.id, status: "active", hourly_rate: eur(90) });
    const logo = await make("deliverable", { name: "Logo", engagement: engagement.id, customer: acme.id, status: "accepted", price: eur(1500), accepted_date: "2026-12-01" });
    const unpriced = await make("deliverable", { name: "Brand workshop", engagement: engagement.id, customer: acme.id, status: "accepted" });
    await make("deliverable", { name: "Website", engagement: engagement.id, customer: acme.id, status: "in_progress", price: eur(9000) });
    const sheet = await make("timesheet", { name: "Week 49", person: user, week_start: "2026-11-30", customer: acme.id, billable: true, mon: 4, tue: 6, status: "approved" });
    await make("timesheet", { name: "Week 50", person: user, week_start: "2026-12-07", customer: acme.id, billable: true, mon: 8, status: "submitted" });
    const train = await make("expense", { name: "ÖBB — Vienna", spender: user, spent_on: "2026-12-03", amount: eur(89.9), customer: acme.id, rebillable: true, status: "approved" });
    await make("expense", { name: "Team lunch", spender: user, spent_on: "2026-12-03", amount: eur(60), customer: acme.id, status: "approved" });

    const mcp = await mcpClientFor(company.id, agent.id);
    const preview = parse(await mcp.tool("prepare_invoice", { customerId: acme.id }));
    const byId = new Map(preview.items.map((i: { recordId: string }) => [i.recordId, i]));
    assert.deepEqual([...byId.keys()].sort(), [logo.id, unpriced.id, sheet.id, train.id].sort(), "only accepted, approved, billable, rebillable items");
    assert.deepEqual((byId.get(sheet.id) as { amount: unknown }).amount, eur(900), "10 h × 90");
    assert.match((byId.get(unpriced.id) as { problem: string }).problem, /No price/);
    assert.deepEqual(preview.total, eur(2489.9));

    // A named item with a problem is refused; the default takes every ready item.
    assert.equal((await mcp.tool("draft_invoice", { customerId: acme.id, recordIds: [unpriced.id] })).isError, true);
    const drafted = parse(await mcp.tool("draft_invoice", { customerId: acme.id, dueDays: 14, note: "PO 4711" }));
    const invoice = drafted.invoice;
    assert.equal(invoice.data.status, "draft");
    assert.deepEqual(invoice.data.amount, eur(2489.9));
    assert.match(invoice.data.number, /^Draft · Acme · /);
    assert.match(invoice.data.lines, /Week 49.*10 h × EUR 90\.00 = EUR 900\.00/);
    assert.match(invoice.data.lines, /PO 4711/);

    // Billed items do not come back, even the locked approved timesheet; the unpriced one stays.
    const after = parse(await mcp.tool("prepare_invoice", { customerId: acme.id }));
    assert.deepEqual(after.items.map((i: { recordId: string }) => i.recordId), [unpriced.id]);
    assert.equal((await mcp.tool("draft_invoice", { customerId: acme.id })).isError, true, "nothing ready");

    // Issuing it needs a person.
    assert.equal(parse(await mcp.tool("update_record", { recordId: invoice.id, data: { status: "approved" } })).stage.status, "approval_pending");

    // Voiding frees the items to be billed again.
    await records.updateRecord(company.id, me, { id: invoice.id, data: { status: "void" } });
    const freed = parse(await mcp.tool("prepare_invoice", { customerId: acme.id }));
    assert.equal(freed.items.length, 4);
});

maybe("pack upgrade keeps the company's own fields and the options its records use", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies, customers } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Upgrade Co", createdByUserId: creator.id }).returning();
    const owner = await seedHuman(company.id, "owner");
    const [acme] = await db.insert(customers).values({ id: randomUUID(), companyId: company.id, name: "Acme" }).returning();
    const records = await import("@/lib/records");
    const me = records.memberRecordCaller({ userId: owner.userId, scope: null, role: "owner" });
    const { applyPack, packByKey } = await import("@/lib/packs");
    await applyPack(company.id, { userId: owner.userId, role: "owner" }, "crm");
    // An older Invoice tracking install: version 1, with a provider the new manifest dropped and a field the company added.
    const v1 = structuredClone(packByKey("invoices")!.collections[0]) as { fields: Record<string, unknown>[] };
    v1.fields = v1.fields.filter((f) => f.key !== "lines").map((f) => (f.key === "provider" ? { ...f, options: ["OldBilling", "Stripe"] } : f));
    v1.fields.push({ key: "po_number", label: "PO number", type: "text" });
    await records.defineCollection(company.id, me, v1, { pack: { key: "invoices", version: 1 } });
    await records.createRecords(company.id, me, "invoice", [{ data: { number: "1", customer: acme.id, amount: 10, provider: "OldBilling", po_number: "PO-1" } }]);

    await applyPack(company.id, { userId: owner.userId, role: "owner" }, "invoices");
    const upgraded = await records.getCollection(company.id, me, "invoice");
    const provider = upgraded.fields.find((f) => f.key === "provider")!;
    assert.ok(provider.options!.some((o) => o.label === "OldBilling"), "in-use option kept");
    assert.ok(provider.options!.some((o) => o.label === "Xero"), "new options added");
    assert.ok(upgraded.fields.some((f) => f.key === "po_number" && !f.hidden), "company's own field kept visible");
    assert.ok(upgraded.fields.some((f) => f.key === "lines"), "new field added");
    assert.ok(upgraded.fields.find((f) => f.key === "status")!.options!.some((o) => o.value === "approved"));
});

maybe("privacy, security and content packs install, their panels load, and their deadlines and gates work", async () => {
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Trust Co", createdByUserId: creator.id }).returning();
    const owner = await seedHuman(company.id, "owner");
    const agent = await seedAgent(company.id, { name: "Priya" });
    const { applyPack } = await import("@/lib/packs");
    const person = { userId: owner.userId, role: "owner" as const };
    const privacy = await applyPack(company.id, person, "privacy");
    assert.ok(privacy.requiredInstalled.includes("vendors"), "privacy installs vendors first");
    await applyPack(company.id, person, "security");
    await applyPack(company.id, person, "content");

    const mcp = await mcpClientFor(company.id, agent.id);
    const me = { type: "user", id: owner.userId };
    const crm = parse(await mcp.tool("create_record", { collection: "subscription", data: { name: "HubSpot", owner_person: me, status: "trial", personal_data: true } })).record;
    const activity = parse(await mcp.tool("create_record", { collection: "processing", data: {
        name: "Sales prospecting", purpose: "Contacting prospects about our services", lawful_basis: "Legitimate interest", subjects: ["Prospects"],
        data_categories: ["Contact details"], systems: [crm.id], retention: "2 years after last contact", retention_days: 730,
        owner_person: me, status: "draft", reviewed_date: "2026-12-01", review_days: 365,
    } })).record;
    assert.equal(activity.data.next_review, "2027-12-01");
    assert.equal(parse(await mcp.tool("update_record", { recordId: activity.id, data: { status: "approved" } })).stage.status, "approval_pending");

    const dsar = parse(await mcp.tool("create_record", { collection: "data_request", data: {
        name: "Erasure — J. Novak", kind: "Erasure", requester: "J. Novak", received_date: "2026-12-10", response_days: 30, status: "received",
    } })).record;
    assert.equal(dsar.data.due_date, "2027-01-09");
    assert.equal(parse(await mcp.tool("update_record", { recordId: dsar.id, data: { status: "ready" } })).stage.status, "approval_pending");

    const breach = parse(await mcp.tool("create_record", { collection: "breach", data: {
        name: "Export emailed to the wrong client", discovered_date: "2026-12-17", notify_days: 3, what_happened: "A CSV with 40 contacts went to another client.",
        people_affected: 40, owner_person: me, status: "reported",
    } })).record;
    assert.equal(breach.data.notify_by, "2026-12-20");
    assert.equal(parse(await mcp.tool("update_record", { recordId: breach.id, data: { status: "decided", decision: "Notify authority" } })).stage.status, "approval_pending");

    const incident = parse(await mcp.tool("create_record", { collection: "incident", data: { name: "API key in public repo", severity: "sev2", detected_date: "2026-12-18", owner_person: me, status: "open" } })).record;
    assert.equal(parse(await mcp.tool("update_record", { recordId: incident.id, data: { status: "closed" } })).stage.status, "approval_pending");
    const piece = parse(await mcp.tool("create_record", { collection: "content_piece", data: { name: "Onboarding post", channel: "LinkedIn", status: "in_review" } })).record;
    assert.equal(parse(await mcp.tool("update_record", { recordId: piece.id, data: { status: "approved" } })).stage.status, "approval_pending");

    for (const key of ["privacy", "security", "content"]) await assertPanelsLoad(company.id, owner.userId, key);
});

maybe("a customer's page lists its records from every collection, and a restricted person cannot read another customer's", async () => {
    const w = await world();
    const { createRecords, customerRecordGroups } = await import("@/lib/records");
    const owner = { kind: "member" as const, userId: w.owner.userId, scope: null, role: "owner" as const };
    await createRecords(w.companyId, owner, "deal", [
        { data: { name: "In deal", customer: w.customerIn.id, stage: "proposal" } },
        { data: { name: "Out deal", customer: w.customerOut.id, stage: "lead" } },
    ]);
    const groups = await customerRecordGroups(w.companyId, owner, w.customerIn.id);
    assert.deepEqual(groups.map((g) => [g.key, g.total, g.records.map((r) => [r.title, r.stage?.label])]), [["deal", 1, [["In deal", "Proposal"]]]]);

    actAs(w.restricted);
    try {
        const route = await import("@/app/api/customers/[id]/records/route");
        const mine = await call(route.GET as never, `/api/customers/${w.customerIn.id}/records`, { params: { id: w.customerIn.id } });
        assert.equal(mine.status, 200, mine.text);
        assert.equal((mine.json.groups as unknown[]).length, 1);
        const other = await call(route.GET as never, `/api/customers/${w.customerOut.id}/records`, { params: { id: w.customerOut.id } });
        assert.equal(other.status, 404);
    } finally {
        actAs(null);
    }
});

maybe("one removed collection stays removed through a pack update, its dashboard tables are skipped, and it comes back whole", async () => {
    const w = await world();
    const person = { userId: w.owner.userId, role: "owner" as const };
    const { applyPack, collectionGroup } = await import("@/lib/packs");
    const { listCollectionNames, listCollections, getCollection } = await import("@/lib/records");
    const { getDb: db0 } = await import("./_helper");
    const db = await db0();
    const { collections, views } = await getSchema();
    const { and, eq } = await import("drizzle-orm");
    await applyPack(w.companyId, person, "product");
    const caller = { kind: "member" as const, userId: w.owner.userId, scope: null, role: "owner" as const };
    actAs(w.owner);
    const route = await import("@/app/api/collections/[key]/route");
    const patch = (key: string, body: unknown) => call(route.PATCH as never, `/api/collections/${key}`, { method: "PATCH", body, params: { key } });

    // Groups: the pack's by default, or the chosen one, which a pack update leaves alone.
    assert.equal(collectionGroup(await getCollection(w.companyId, caller, "release")), "product");
    assert.equal((await patch("release", { category: "Launches" })).status, 200);
    assert.equal((await getCollection(w.companyId, caller, "release")).category, "Launches");

    const idea = await getCollection(w.companyId, caller, "idea");
    assert.equal((await patch("idea", { archived: true })).status, 200);
    assert.equal((await listCollectionNames(w.companyId, caller)).some((c) => c.key === "idea"), false);

    // An older installed version: the update runs, and does not bring Ideas back.
    await db.update(collections).set({ packVersion: 0 }).where(and(eq(collections.companyId, w.companyId), eq(collections.packKey, "product")));
    const updated = await applyPack(w.companyId, person, "product");
    assert.equal(updated.collections.some((c) => c.key === "idea"), false);
    assert.equal((await listCollections(w.companyId, caller)).some((c) => c.key === "idea"), false);
    assert.equal((await getCollection(w.companyId, caller, "release")).category, "Launches");

    // The roadmap still points to Ideas, and its fields can still be edited.
    const roadmap = await getCollection(w.companyId, caller, "feature");
    assert.equal(roadmap.fields.find((f) => f.key === "idea")?.hidden ?? false, false);
    assert.equal((await patch("feature", { description: "What we build next" })).status, 200);

    const { getView, memberViewCaller } = await import("@/lib/views");
    const [row] = await db.select({ id: views.id }).from(views).where(and(eq(views.companyId, w.companyId), eq(views.title, "Products")));
    const panels = async () => Object.fromEntries((await getView(w.companyId, memberViewCaller({ userId: w.owner.userId, scope: null, role: "owner" }), row.id)).panels.map((p) => [p.id, Boolean((p as { hidden?: boolean }).hidden)]));
    assert.deepEqual(await panels(), { building: false, "top-ideas": true, releases: false, numbers: false });

    assert.equal((await patch(idea.id, { archived: false })).status, 200);
    assert.equal((await listCollectionNames(w.companyId, caller)).some((c) => c.key === "idea"), true);
    assert.equal((await panels())["top-ideas"], false);

    // A person sees only what they may open.
    assert.equal((await patch("idea", { access: { users: [], agents: [], groups: [] } })).status, 200);
    const other = { kind: "member" as const, userId: w.restricted.userId, scope: null, role: "member" as const };
    assert.equal((await listCollectionNames(w.companyId, other)).some((c) => c.key === "idea"), false);
});

maybe("a person's own connection removes and brings back collections and packs, after approval, and only owners and admins may", async () => {
    const w = await world();
    const { resolveApproval } = await import("@/lib/approvals");
    const { getDb: db0 } = await import("./_helper");
    const db = await db0();
    const { companies, records } = await getSchema();
    const { count, eq } = await import("drizzle-orm");
    const claude = await mcpClientFor(w.companyId, null, w.owner.userId);
    const keys = async (includeArchived = false) => parse(await claude.tool("list_collections", { includeArchived })).collections
        .filter((c: { archived: boolean }) => c.archived === includeArchived).map((c: { key: string }) => c.key).sort();
    const packs = async () => Object.fromEntries(parse(await claude.tool("list_packs", {})).packs.map((p: { key: string; installed: boolean }) => [p.key, p.installed]));
    /** The first call asks and does nothing; the same call after a person's yes runs. */
    const approved = async (name: string, args: Record<string, unknown>) => {
        const asked = await claude.tool(name, args);
        assert.equal(asked.isError, true);
        const ask = parse(asked);
        assert.equal(ask.status, "approval_pending", asked.text);
        await resolveApproval({ companyId: w.companyId, approvalId: ask.approvalId, resolverUserId: w.owner.userId, status: "approved" });
        const done = await claude.tool(name, args);
        assert.equal(done.isError, false, done.text);
        return parse(done);
    };

    const made = await claude.tool("create_record", { collection: "contact", data: { name: "Ada" } });
    assert.equal(made.isError, false, made.text);
    assert.equal((await claude.tool("archive_collection", { collection: "contact" })).isError, true);
    assert.deepEqual(await keys(), ["contact", "deal"], "asking changes nothing");
    const removed = await approved("archive_collection", { collection: "contact" });
    assert.equal(removed.collection.archived, true);
    assert.deepEqual(await keys(), ["deal"]);
    assert.deepEqual(await keys(true), ["contact"]);
    await approved("archive_collection", { collection: "contact", archived: false });
    assert.deepEqual(await keys(), ["contact", "deal"]);

    assert.equal((await packs()).support, false);
    await approved("install_pack", { pack: "support" });
    assert.equal((await packs()).support, true);
    await approved("remove_pack", { pack: "support" });
    assert.equal((await packs()).support, false);
    await approved("remove_pack", { pack: "crm" });
    assert.deepEqual(await keys(), []);
    const [{ n }] = await db.select({ n: count() }).from(records).where(eq(records.companyId, w.companyId));
    assert.equal(Number(n), 1, "records are kept");
    await approved("install_pack", { pack: "crm" });
    assert.deepEqual(await keys(), ["contact", "deal"]);

    // With approvals switched off for these actions, the person's role still decides.
    await db.update(companies).set({ actionPoliciesJson: { archive_collection: "allowed", install_pack: "allowed", remove_pack: "allowed" } }).where(eq(companies.id, w.companyId));
    const member = await seedHuman(w.companyId, "member");
    const outsider = await mcpClientFor(w.companyId, null, randomUUID());
    const bot = await mcpClientFor(w.companyId, w.seller.id);
    const theirs = await mcpClientFor(w.companyId, null, member.userId);
    for (const client of [theirs, outsider]) {
        for (const [name, args] of [["archive_collection", { collection: "deal" }], ["install_pack", { pack: "support" }], ["remove_pack", { pack: "crm" }]] as const) {
            const res = await client.tool(name, args);
            assert.equal(res.isError, true, name);
            assert.match(res.text, /Only owners and admins/);
        }
    }
    // An agent may remove a collection when allowed to, but never a pack.
    assert.match((await bot.tool("remove_pack", { pack: "crm" })).text, /own connection/);
    assert.equal((await bot.tool("archive_collection", { collection: "nope" })).isError, true);
    assert.deepEqual(await keys(), ["contact", "deal"]);
    assert.equal((await bot.tool("archive_collection", { collection: "deal" })).isError, false);
    assert.deepEqual(await keys(), ["contact"]);
});

/** One MCP client over the real /mcp route with a real token, connected once and never again. */
async function connectOverHttp(rawToken: string) {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const { NextRequest } = await import("next/server");
    const route = await import("@/app/mcp/route");
    const client = new Client({ name: "stays-connected", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        requestInit: { headers: bearer(rawToken) },
        fetch: async (url, init) => ((init?.method ?? "GET") === "POST" ? route.POST(new NextRequest(new Request(url, init))) : route.GET()),
    }));
    return {
        toolNames: async () => (await client.listTools()).tools.map((t) => t.name).sort(),
        tool: async (name: string, args: Record<string, unknown>) => {
            const result = await client.callTool({ name, arguments: args });
            const text = (result.content as { text: string }[])[0]?.text ?? "";
            assert.ok(!result.isError, `${name}: ${text}`);
            return JSON.parse(text);
        },
    };
}

maybe("a collection enabled while agents and people are connected can be found, read and written at once, with no reconnect", async () => {
    const w = await world();
    const db = await getDb();
    const { companyTokens, companies } = await getSchema();
    const { eq } = await import("drizzle-orm");
    await db.update(companies).set({ actionPoliciesJson: { define_collection: "allowed" } }).where(eq(companies.id, w.companyId));
    const personToken = await seedMcpToken(w.companyId, null);
    await db.update(companyTokens).set({ createdByUserId: w.owner.userId }).where(eq(companyTokens.companyId, w.companyId));
    const agentToken = await seedMcpToken(w.companyId, w.seller.id);
    const clients = {
        person: await connectOverHttp(personToken),
        agent: await connectOverHttp(agentToken),
        scopedAgent: await connectOverHttp(await seedMcpToken(w.companyId, w.scopedAgent.id)),
    };
    const toolsBefore = await clients.agent.toolNames();

    const { applyPack } = await import("@/lib/packs");
    const enable: Record<string, () => Promise<unknown>> = {
        // The Collections page and a pack install.
        invoice: () => applyPack(w.companyId, { userId: w.owner.userId, role: "owner" }, "invoices"),
        bill: async () => {
            actAs(w.owner);
            try {
                const route = await import("@/app/api/collections/route");
                const res = await call(route.POST as never, "/api/collections", { method: "POST", body: { key: "bill", name: "Bill", pluralName: "Invoices to pay", fields: [{ key: "name", label: "Name", type: "text" }] } });
                assert.ok(res.status < 300, res.text);
            } finally {
                actAs(null);
            }
        },
        // Over MCP, by an agent.
        asset: () => clients.agent.tool("define_collection", { key: "asset", name: "Asset", fields: [{ key: "name", label: "Name", type: "text" }] }),
    };
    const { buildLeanContext } = await import("@/lib/lean-context");
    const rest = await import("@/app/api/mcp/records/[tool]/route");
    for (const [key, run] of Object.entries(enable)) {
        const before = await buildLeanContext({ companyId: w.companyId, agentId: w.seller.id });
        await run();
        for (const [who, mcp] of Object.entries(clients)) {
            const listed = (await mcp.tool("list_collections", {})).collections.map((c: { key: string }) => c.key);
            assert.ok(listed.includes(key), `${who} finds ${key}`);
            const { collection } = await mcp.tool("get_collection", { collection: key });
            const { record } = await mcp.tool("create_record", { collection: key, data: { [collection.titleField]: `From ${who}`, ...(key === "invoice" ? { customer: w.customerIn.id, amount: 100 } : {}) } });
            await mcp.tool("update_record", { recordId: record.id, note: "Checked" });
            const found = await mcp.tool("list_records", { collection: key, search: `from ${who}` });
            assert.deepEqual(found.records.map((r: { id: string }) => r.id), [record.id]);
            assert.ok((await mcp.tool("summarize_records", { collection: key })).rows[0].values.count >= 1);
        }
        // The bridge's agents: the REST twin, and a context that names it by the key the tools take.
        const listed = await call(rest.POST, "/api/mcp/records/list_records", { method: "POST", headers: bearer(agentToken), body: { collection: key }, params: { tool: "list_records" } });
        assert.equal(listed.json.total, 3, listed.text);
        const after = await buildLeanContext({ companyId: w.companyId, agentId: w.seller.id });
        assert.ok(after.knowledgeIndex.includes(`(${key})`), after.knowledgeIndex);
        assert.notEqual(after.hash, before.hash, "a changed hash is what makes a bridge fetch it again");
    }
    assert.deepEqual(await clients.agent.toolNames(), toolsBefore, "the tools take the key, so a client's cached tool list stays right");
});

maybe("sort and search cover every record by what people read, and never by names the caller may not see", async () => {
    const w = await world();
    const { createRecords, defineCollection, listRecords, memberRecordCaller, setCollectionAccess } = await import("@/lib/records");
    const owner = memberRecordCaller({ userId: w.owner.userId, scope: null, role: "owner" });
    const text = { key: "name", label: "Name", type: "text" };
    await defineCollection(w.companyId, owner, { key: "vendor", name: "Vendor", fields: [text] } as never);
    const [zeta, alpha] = await createRecords(w.companyId, owner, "vendor", [{ data: { name: "Zeta" } }, { data: { name: "alpha" } }]);
    await defineCollection(w.companyId, owner, {
        key: "bill", name: "Bill", fields: [text,
            { key: "status", label: "Status", type: "stage", options: ["Received", "Approved", "Paid"] },
            { key: "total", label: "Total", type: "currency", currency: "EUR" },
            { key: "due", label: "Due", type: "date" },
            { key: "vendor", label: "Vendor", type: "record", target: "vendor" },
            { key: "customer", label: "Customer", type: "customer" },
            { key: "handler", label: "Handler", type: "person" }],
    } as never);
    const seller = { type: "agent", id: w.seller.id };
    await createRecords(w.companyId, owner, "bill", [
        { data: { name: "b", status: "paid", total: 900, due: "2027-01-10", vendor: zeta.id, customer: w.customerOut.id } },
        { data: { name: "A", status: "received", total: 10000, due: "2026-12-31", vendor: alpha.id, handler: seller } },
        { data: { name: "c", status: "approved", total: 85.5, customer: w.customerIn.id } },
        { data: { name: "d" } },
    ]);
    const names = async (input: Record<string, unknown>, caller = owner) => (await listRecords(w.companyId, caller, { collection: "bill", ...input })).records.map((r) => r.title).join("");
    const sorted = (field: string, dir: string) => names({ sort: [{ field, dir }] });
    assert.equal(await sorted("name", "asc"), "Abcd");
    assert.equal(await sorted("name", "desc"), "dcbA");
    assert.equal(await sorted("status", "asc"), "Acbd", "stages in their defined order, empty last");
    assert.equal(await sorted("status", "desc"), "bcAd");
    assert.equal(await sorted("total", "asc"), "cbAd", "by amount, not as text");
    assert.equal(await sorted("total", "desc"), "Abcd");
    assert.equal((await sorted("due", "asc")).slice(0, 2), "Ab");
    assert.equal((await sorted("due", "desc")).slice(0, 2), "bA");
    assert.equal((await sorted("vendor", "asc")).slice(0, 2), "Ab", "linked records by name");
    assert.equal((await sorted("vendor", "desc")).slice(0, 2), "bA");
    assert.equal((await sorted("customer", "asc")).slice(0, 2), "cb");
    assert.equal((await sorted("handler", "desc")).slice(0, 1), "A");

    const found = async (search: string, caller = owner) => [...await names({ search }, caller)].sort().join("");
    assert.equal(await found("zeta"), "b", "a linked record's name");
    assert.equal(await found("customer in"), "c");
    assert.equal(await found("Seller"), "A", "a person's name");
    assert.equal(await found("RECEIVED"), "A", "a stage's label");
    assert.equal(await found("10000"), "A");
    assert.equal(await found("amount"), "", "the JSON behind a value never matches");
    assert.equal(await found("nothing like this"), "");

    // Past the first page: the order runs through every record.
    await createRecords(w.companyId, owner, "bill", Array.from({ length: 9 }, (_, i) => ({ data: { name: `p${i}`, total: 100 + i } })));
    const first = await listRecords(w.companyId, owner, { collection: "bill", sort: [{ field: "total", dir: "desc" }], limit: 5 });
    const second = await listRecords(w.companyId, owner, { collection: "bill", sort: [{ field: "total", dir: "desc" }], limit: 5, cursor: first.nextCursor });
    assert.deepEqual([...first.records, ...second.records].map((r) => r.title), ["A", "b", "p8", "p7", "p6", "p5", "p4", "p3", "p2", "p1"]);

    // Vendors shared with nobody: a member can neither search nor order by their names.
    await setCollectionAccess(w.companyId, owner, "vendor", { users: [], agents: [], groups: [] });
    const member = await seedHuman(w.companyId, "member");
    const outsider = memberRecordCaller({ userId: member.userId, scope: null, role: "member" });
    assert.equal(await found("zeta", outsider), "");
    assert.equal(await names({ sort: [{ field: "vendor", dir: "asc" }] }, outsider), await names({ sort: [{ field: "vendor", dir: "desc" }] }, outsider));
    assert.equal(await found("zeta"), "b");
});
