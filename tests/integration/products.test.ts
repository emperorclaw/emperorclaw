/** Products (modules.products): the same record as a client, of another kind, for companies that build things instead of serving clients. */
import test from "node:test";
import assert from "node:assert/strict";
import { dbAvailable, resetDb, seedCompanyWithToken } from "./_helper";
import { actAs, call, seedHuman } from "./_access-helper";

const maybe = dbAvailable ? test : test.skip;

maybe("a company that only makes products adds products, and its lists say which is which", async () => {
    await resetDb();
    const { companyId } = await seedCompanyWithToken();
    actAs(await seedHuman(companyId, "owner"));
    const modules = await import("@/app/api/settings/modules/route");
    const customers = await import("@/app/api/customers/route");
    const add = (body: unknown) => call(customers.POST as never, "/api/customers", { method: "POST", body });
    const kindOf = (json: Record<string, unknown>) => (json.customer as { kind: string }).kind;

    const client = await add({ name: "Harbor Dental" });
    assert.ok(client.status < 300, JSON.stringify(client.json));
    assert.equal(kindOf(client.json), "client");

    assert.equal((await call(modules.PUT as never, "/api/settings/modules", { method: "PUT", body: { modules: { customers: false, products: true } } })).status, 200);
    const product = await add({ name: "Orbit" });
    assert.ok(product.status < 300, JSON.stringify(product.json));
    assert.equal(kindOf(product.json), "product", "with only Products on, a new one is a product");

    const list = await call(customers.GET as never, "/api/customers");
    assert.equal(list.status, 200, "Products alone keeps the list reachable");
    assert.deepEqual((list.json.customers as { name: string; kind: string }[]).map((c) => `${c.name}:${c.kind}`).sort(), ["Harbor Dental:client", "Orbit:product"]);

    assert.equal((await call(modules.PUT as never, "/api/settings/modules", { method: "PUT", body: { modules: { products: false } } })).status, 200);
    assert.equal((await call(customers.GET as never, "/api/customers")).status, 403, "both off: gone");
});
