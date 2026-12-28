/**
 * Areas (0.46): a private client is private on every surface, for people and
 * agents alike; the change is previewed; types the company names itself;
 * "own rows" lists; the context an agent gets; and the simple rules (for each
 * item, a date coming up), which never hand private work to someone kept out.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { and, eq, isNotNull } from "drizzle-orm";
import { dbAvailable, getDb, getSchema, resetDb, seedAgent, seedCompanyWithToken } from "./_helper";
import { actAs, call, mcpClientFor, seedHuman, seedTwoTenantsOfWork } from "./_access-helper";

const maybe = dbAvailable ? test : test.skip;
const SECRET = "ZEBRAFISH";
const parse = (r: { text: string }) => JSON.parse(r.text);

async function world() {
    await resetDb();
    const { companyId } = await seedCompanyWithToken();
    const db = await getDb();
    const { customers, projects, tasks, scopedResources, resourceMemberships } = await getSchema();
    const work = await seedTwoTenantsOfWork(companyId);
    // Everything about the closed client carries a word no open thing has.
    await db.update(customers).set({ name: `${SECRET} client` }).where(eq(customers.id, work.customerOut.id));
    await db.update(projects).set({ goal: `${SECRET} project` }).where(eq(projects.id, work.projectOut.id));
    await db.update(tasks).set({ inputJson: { title: `${SECRET} task` } }).where(eq(tasks.id, work.taskOut.id));
    await db.insert(scopedResources).values({ companyId, scopeType: "customer", scopeId: work.customerOut.id, resourceType: "knowledge_base", provider: "custom", name: `${SECRET} zebra note`, configText: `${SECRET} text` });
    const owner = await seedHuman(companyId, "owner");
    const outsider = await seedHuman(companyId, "member");
    const insider = await seedHuman(companyId, "member");
    await db.insert(resourceMemberships).values({ companyId, userId: insider.userId, resourceType: "customer", resourceId: work.customerOut.id, role: "editor" });
    const inside = await seedAgent(companyId, { name: "Inside" });
    const outside = await seedAgent(companyId, { name: "Outside" });
    const { applyPack } = await import("@/lib/packs");
    await applyPack(companyId, { userId: owner.userId, role: "owner" }, "crm");
    const { createRecords } = await import("@/lib/records");
    const ownerCaller = { kind: "member" as const, userId: owner.userId, role: "owner" as const, scope: null };
    await createRecords(companyId, ownerCaller, "deal", [{ data: { name: `${SECRET} deal`, customer: work.customerOut.id, stage: "lead" } }]);
    const access = await import("@/app/api/customers/[id]/access/route");
    const setAccess = async (body: Record<string, unknown>) => {
        actAs(owner);
        const res = await call(access.PUT, `/api/customers/${work.customerOut.id}/access`, { method: "PUT", params: { id: work.customerOut.id }, body });
        assert.equal(res.status, 200, res.text);
        return res.json as { change: { gain: { people: string[]; agents: string[] }; lose: { people: string[]; agents: string[] } } };
    };
    return { companyId, ...work, owner, ownerCaller, outsider, insider, inside, outside, setAccess };
}
type World = Awaited<ReturnType<typeof world>>;

/** Everything one person can read about the company's work, as text by surface. */
async function personReads(w: World): Promise<Record<string, string>> {
    const [customers, customer, projects, story, live, search, resources, records, pipelines, options] = await Promise.all([
        import("@/app/api/customers/route"), import("@/app/api/customers/[id]/route"), import("@/app/api/projects/route"), import("@/app/api/tasks/[id]/story/route"), import("@/app/api/tasks/[id]/live/route"),
        import("@/app/api/search/route"), import("@/app/api/resources/route"), import("@/app/api/collections/[key]/records/route"), import("@/app/api/pipelines/route"), import("@/app/api/pipelines/rule-options/route"),
    ]);
    const { loadProjectsBoard } = await import("@/lib/projects-board-reads");
    const { requireRole } = await import("@/lib/roles");
    const read = async (handler: unknown, url: string, params?: Record<string, string>) => (await call(handler as Parameters<typeof call>[0], url, { params })).text;
    return {
        customers: await read(customers.GET, "/api/customers"),
        customer: await read(customer.GET, `/api/customers/${w.customerOut.id}`, { id: w.customerOut.id }),
        projects: await read(projects.GET, "/api/projects"),
        story: String((await call(story.GET as Parameters<typeof call>[0], `/api/tasks/${w.taskOut.id}/story`, { params: { id: w.taskOut.id } })).status === 200 ? SECRET : ""),
        live: String((await call(live.GET as Parameters<typeof call>[0], `/api/tasks/${w.taskOut.id}/live`, { params: { id: w.taskOut.id } })).status === 200 ? SECRET : ""),
        board: JSON.stringify(await loadProjectsBoard(await requireRole("viewer")())),
        search: await read(search.GET, `/api/search?q=${SECRET.toLowerCase()}`),
        resources: await read(resources.GET, "/api/resources"),
        records: await read(records.GET, "/api/collections/deal/records", { key: "deal" }),
        pipelines: await read(pipelines.GET, "/api/pipelines"),
        options: await read(options.GET, "/api/pipelines/rule-options"),
    };
}

async function agentReads(w: World, agentId: string): Promise<Record<string, string>> {
    const mcp = await mcpClientFor(w.companyId, agentId);
    const out: Record<string, string> = {};
    for (const [name, args] of [
        ["list_areas", {}], ["get_area", { areaId: w.customerOut.id }], ["list_projects", {}], ["list_tasks", {}], ["get_task", { taskId: w.taskOut.id }],
        ["get_work_context", { taskId: w.taskOut.id }], ["list_records", { collection: "deal" }], ["list_knowledge", {}], ["search_knowledge", { query: "zebra" }],
    ] as [string, Record<string, unknown>][]) out[name] = (await mcp.tool(name, args)).text;
    return out;
}
const showing = (reads: Record<string, string>) => Object.entries(reads).filter(([, text]) => text.includes(SECRET)).map(([name]) => name);

maybe("a private client is invisible on every surface to people and agents who were not chosen", async () => {
    const w = await world();
    actAs(w.outsider);
    const before = showing(await personReads(w));
    for (const surface of ["customers", "customer", "projects", "story", "live", "board", "search", "records", "options"]) assert.ok(before.includes(surface), `open: a member reads it in ${surface}`);
    const agentBefore = showing(await agentReads(w, w.outside.id));
    for (const surface of ["list_areas", "get_area", "list_projects", "list_tasks", "get_task", "get_work_context", "list_records", "list_knowledge", "search_knowledge"]) assert.ok(agentBefore.includes(surface), `open: an agent reads it in ${surface}`);

    await w.setAccess({ access: "only", agents: [w.inside.id], groups: [] });
    actAs(w.outsider);
    assert.deepEqual(showing(await personReads(w)), []);
    assert.deepEqual(showing(await agentReads(w, w.outside.id)), []);
    // The chosen ones, and owners, keep all of it.
    actAs(w.insider);
    assert.deepEqual(showing(await personReads(w)).filter((s) => before.includes(s)), before);
    actAs(w.owner);
    assert.deepEqual(showing(await personReads(w)).filter((s) => before.includes(s)), before);
    assert.deepEqual(showing(await agentReads(w, w.inside.id)).filter((s) => agentBefore.includes(s)), agentBefore);
    // The rest of the company's work stays as it was.
    actAs(w.outsider);
    assert.match((await personReads(w)).projects, /Project In/);
});

maybe("the change says first who would lose it, and only admins can make it", async () => {
    const w = await world();
    const preview = await w.setAccess({ access: "only", agents: [w.inside.id], groups: [], preview: true });
    assert.deepEqual(preview.change.lose.agents, ["Outside"]);
    assert.equal(preview.change.lose.people.length, 1);
    assert.deepEqual(preview.change.gain, { people: [], agents: [] });
    actAs(w.outsider);
    assert.ok(showing(await personReads(w)).includes("customer"), "a preview changes nothing");
    const access = await import("@/app/api/customers/[id]/access/route");
    const refused = await call(access.PUT, `/api/customers/${w.customerOut.id}/access`, { method: "PUT", params: { id: w.customerOut.id }, body: { access: "everyone" } });
    assert.equal(refused.status, 403);
});

maybe("a company names its own type; new ones follow its default access", async () => {
    const w = await world();
    const types = await import("@/app/api/area-types/route");
    actAs(w.outsider);
    assert.equal((await call(types.POST, "/api/area-types", { method: "POST", body: { name: "Location", pluralName: "Locations" } })).status, 403);
    actAs(w.owner);
    const made = await call(types.POST, "/api/area-types", { method: "POST", body: { name: "Location", pluralName: "Locations", defaultAccess: "only" } });
    assert.ok(made.status < 300, made.text);
    const customers = await import("@/app/api/customers/route");
    const shop = await call(customers.POST, "/api/customers", { method: "POST", body: { name: "Harbour shop", type: "location", about: "Opens at 8." } });
    assert.ok(shop.status < 300, shop.text);
    // Its own type alone keeps the same routes open, for people and agents.
    const { updateCompanyModules } = await import("@/lib/modules-server");
    await updateCompanyModules({ companyId: w.companyId, userId: w.owner.userId, changes: { customers: false, products: false } });
    assert.match((await call(customers.GET, "/api/customers?type=location")).text, /Harbour/);
    actAs(w.outsider);
    assert.doesNotMatch((await call(customers.GET, "/api/customers?type=location")).text, /Harbour/);
    assert.doesNotMatch((await agentReads(w, w.outside.id)).list_areas, /Harbour/);
});

maybe("an agent starting a task gets what its client and the projects' other areas are about, but only what it may see", async () => {
    const w = await world();
    const { memberAreaCaller, setAlsoAbout, updateArea } = await import("@/lib/areas");
    const caller = memberAreaCaller({ userId: w.owner.userId, role: "owner", scope: null });
    await updateArea(w.companyId, caller, w.customerIn.id, { about: "Always write in Spanish." });
    await updateArea(w.companyId, caller, w.customerOut.id, { about: `${SECRET} pays late.` });
    await setAlsoAbout(w.companyId, caller, w.projectIn.id, [w.customerOut.id]);
    const context = async (agentId: string) => (await (await mcpClientFor(w.companyId, agentId)).tool("get_work_context", { taskId: w.taskIn.id })).text;
    assert.match(await context(w.outside.id), /Always write in Spanish/);
    assert.match(await context(w.outside.id), new RegExp(SECRET));
    await w.setAccess({ access: "only", agents: [w.inside.id], groups: [] });
    assert.match(await context(w.outside.id), /Always write in Spanish/);
    assert.doesNotMatch(await context(w.outside.id), new RegExp(SECRET));
    assert.match(await context(w.inside.id), new RegExp(SECRET));
});

maybe("holidays are personal: each person sees their own, and a task made from a row is linked to it", async () => {
    const w = await world();
    const { applyPack } = await import("@/lib/packs");
    await applyPack(w.companyId, { userId: w.owner.userId, role: "owner" }, "time");
    const { createRecords } = await import("@/lib/records");
    const leave = (userId: string, name: string) => createRecords(w.companyId, w.ownerCaller, "leave", [{ data: { name, person: { type: "user", id: userId }, type: "Holiday", start_date: "2027-01-04", end_date: "2027-01-08" } }]);
    const [mine] = await leave(w.outsider.userId, "Mine");
    const [theirs] = await leave(w.insider.userId, "Theirs");
    const list = await import("@/app/api/collections/[key]/records/route");
    const one = await import("@/app/api/records/[id]/route");
    actAs(w.outsider);
    const seen = (await call(list.GET, "/api/collections/leave/records", { params: { key: "leave" } })).text;
    assert.match(seen, /Mine/);
    assert.doesNotMatch(seen, /Theirs/);
    assert.equal((await call(one.GET, `/api/records/${theirs.id}`, { params: { id: theirs.id } })).status, 404);
    const search = await import("@/app/api/search/route");
    assert.match((await call(search.GET, "/api/search?q=mine")).text, /\/collections\/leave/);
    assert.doesNotMatch((await call(search.GET, "/api/search?q=theirs")).text, /\/collections\/leave/);
    // Someone else's row cannot be turned into a task, nor handed out by a rule.
    const tasks = await import("@/app/api/tasks/route");
    assert.equal((await call(tasks.POST, "/api/tasks", { method: "POST", body: { title: "Peek", recordId: theirs.id } })).status, 404);
    const pipelines = await import("@/app/api/pipelines/route");
    const rule = await call(pipelines.POST, "/api/pipelines", { method: "POST", body: { name: "Peek", instructions: "Tell me", when: { type: "record", list: "leave" }, agentId: w.outside.id } });
    assert.equal(rule.status, 400, rule.text);

    const made = await call(tasks.POST, "/api/tasks", { method: "POST", body: { title: "Cover for me", recordId: mine.id } });
    assert.ok(made.status < 300, made.text);
    const detail = await call(one.GET, `/api/records/${mine.id}`, { params: { id: mine.id } });
    const link = (detail.json.links as { targetType: string; label: string; state?: string }[]).find((l) => l.targetType === "task");
    assert.equal(link?.label, "Cover for me");
    assert.ok(link?.state);
});

maybe("a task made from a private client's row lands in that client's project", async () => {
    const w = await world();
    await w.setAccess({ access: "only", agents: [], groups: [] });
    const db = await getDb();
    const { records, tasks: taskTable, projects } = await getSchema();
    const [deal] = await db.select().from(records).where(and(eq(records.companyId, w.companyId), eq(records.customerId, w.customerOut.id)));
    const tasks = await import("@/app/api/tasks/route");
    actAs(w.insider);
    // Even when an open project was picked.
    const made = await call(tasks.POST, "/api/tasks", { method: "POST", body: { title: "Call them", recordId: deal.id, projectId: w.projectIn.id } });
    assert.ok(made.status < 300, made.text);
    const [row] = await db.select({ customerId: projects.customerId }).from(taskTable).innerJoin(projects, eq(projects.id, taskTable.projectId)).where(eq(taskTable.id, (made.json.task as { id: string }).id));
    assert.equal(row.customerId, w.customerOut.id);
});

/** Titles of the tasks a rule made. */
async function ruleTasks(companyId: string, pipelineId: string) {
    const db = await getDb();
    const { pipelineRuns, tasks } = await getSchema();
    const rows = await db.select({ title: tasks.inputJson, agent: tasks.assignedAgentId }).from(pipelineRuns).innerJoin(tasks, eq(tasks.id, pipelineRuns.taskId)).where(and(eq(pipelineRuns.companyId, companyId), eq(pipelineRuns.pipelineId, pipelineId), isNotNull(pipelineRuns.taskId)));
    return rows.map((r) => (r.title as { title: string }).title).sort();
}

maybe("one task for each client, and none about a private one for an agent kept out of it", async () => {
    const w = await world();
    const pipelines = await import("@/app/api/pipelines/route");
    const { startForEach } = await import("@/lib/automation-rules");
    actAs(w.owner);
    const make = async (name: string, agentId: string) => {
        const res = await call(pipelines.POST, "/api/pipelines", { method: "POST", body: { name, instructions: "Write the monthly report", when: { type: "schedule", cron: "0 9 1 * *", forEach: { areaType: "client" } }, agentId } });
        assert.equal(res.status, 201, res.text);
        const db = await getDb();
        const { pipelines: table } = await getSchema();
        return (await db.select().from(table).where(eq(table.id, (res.json.pipeline as { id: string }).id)))[0];
    };
    await w.setAccess({ access: "only", agents: [w.inside.id], groups: [] });
    const slot = new Date("2026-12-01T09:00:00Z");
    const open = await make("Report outside", w.outside.id);
    assert.equal(await startForEach(open, slot, new Date()), 1);
    assert.doesNotMatch((await ruleTasks(w.companyId, open.id)).join(), new RegExp(SECRET));
    const chosen = await make("Report inside", w.inside.id);
    assert.equal(await startForEach(chosen, slot, new Date()), 2);
    assert.match((await ruleTasks(w.companyId, chosen.id)).join(), new RegExp(SECRET));
    assert.equal(await startForEach(chosen, slot, new Date()), 0, "the same slot never fires twice for an item");
});

maybe("a date coming up reminds once, and again only when the date moves", async () => {
    const w = await world();
    const { applyPack } = await import("@/lib/packs");
    await applyPack(w.companyId, { userId: w.owner.userId, role: "owner" }, "time");
    const { createRecords, updateRecord } = await import("@/lib/records");
    const { runDateRules } = await import("@/lib/automation-rules");
    const pipelines = await import("@/app/api/pipelines/route");
    actAs(w.owner);
    const rule = await call(pipelines.POST, "/api/pipelines", { method: "POST", body: { name: "Holiday coming", instructions: "Plan the cover", when: { type: "date", list: "leave", field: "start_date", daysBefore: 7 }, userId: w.owner.userId } });
    assert.equal(rule.status, 201, rule.text);
    const id = (rule.json.pipeline as { id: string }).id;
    const leave = (name: string, start: string) => createRecords(w.companyId, w.ownerCaller, "leave", [{ data: { name, person: { type: "user", id: w.outsider.userId }, type: "Holiday", start_date: start, end_date: "2027-02-28" } }]);
    const [soon] = await leave("Soon", "2027-01-05");
    await leave("Later", "2027-02-20");
    const now = new Date("2027-01-01T12:00:00Z");
    assert.equal(await runDateRules(now, w.companyId), 1);
    assert.equal(await runDateRules(now, w.companyId), 0);
    assert.match((await ruleTasks(w.companyId, id)).join(), /Soon/);
    await updateRecord(w.companyId, w.ownerCaller, { id: soon.id, data: { start_date: "2027-01-06" } });
    assert.equal(await runDateRules(now, w.companyId), 1);
});

maybe("a person asks and someone else decides in an own-rows list; the server's admin sees limited lists", async () => {
    const w = await world();
    const { applyPack } = await import("@/lib/packs");
    const { createRecords, updateRecord, listCollections, setCollectionAccess } = await import("@/lib/records");
    await applyPack(w.companyId, { userId: w.owner.userId, role: "owner" }, "time");
    const dev = { kind: "member" as const, userId: w.outsider.userId, role: "member" as const, scope: null };
    const data = { name: "Holiday", person: { type: "user", id: w.outsider.userId }, type: "holiday", start_date: "2027-01-04", end_date: "2027-01-05" };
    await assert.rejects(createRecords(w.companyId, dev, "leave", [{ data: { ...data, status: "approved" } }]), /Only an owner/);
    const [leave] = await createRecords(w.companyId, dev, "leave", [{ data: { ...data, status: "requested" } }]);
    await assert.rejects(updateRecord(w.companyId, dev, { id: leave.id, data: { status: "approved" } }), /Only an owner/);
    assert.equal((await updateRecord(w.companyId, w.ownerCaller, { id: leave.id, data: { status: "approved" } })).record.stage, "approved");
    // A manager named on the list decides too.
    await setCollectionAccess(w.companyId, w.ownerCaller, "leave", { own: true, users: [w.insider.userId] });
    const [second] = await createRecords(w.companyId, dev, "leave", [{ data: { ...data, status: "requested" } }]);
    const manager = { ...dev, userId: w.insider.userId };
    assert.equal((await updateRecord(w.companyId, manager, { id: second.id, data: { status: "approved" } })).record.stage, "approved");

    await setCollectionAccess(w.companyId, w.ownerCaller, "deal", { users: [] });
    const keys = async (caller: Parameters<typeof listCollections>[1]) => (await listCollections(w.companyId, caller)).map((c) => c.key);
    assert.ok((await keys({ ...w.ownerCaller, role: "instance_admin" })).includes("deal"), "the server's admin keeps limited lists");
    assert.ok(!(await keys(dev)).includes("deal"));
});
