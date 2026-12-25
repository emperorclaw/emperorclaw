/**
 * Notification webhooks: the server makes the outbound request, so a company
 * admin must not be able to point one at loopback, the LAN, cloud metadata or
 * the app's own services — not when saving the URL and not when delivering.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dbAvailable, getDb, getSchema, resetDb } from "./_helper";
import { actAs, call, seedHuman } from "./_access-helper";

const maybe = dbAvailable ? test : test.skip;

async function world() {
    process.env.EMPEROR_CLAW_MASTER_KEY ??= "test-master-key-for-webhooks";
    await resetDb();
    const db = await getDb();
    const { users, companies } = await getSchema();
    const [creator] = await db.insert(users).values({ email: `c-${randomUUID()}@example.com`, passwordHash: "x" }).returning();
    const [company] = await db.insert(companies).values({ name: "Webhook Co", createdByUserId: creator.id }).returning();
    const admin = await seedHuman(company.id, "admin");
    return { companyId: company.id, admin };
}

maybe("webhook PUT refuses loopback, LAN, metadata, own services and plain http; stores nothing", async () => {
    const w = await world();
    const db = await getDb();
    const { companyNotificationWebhooks } = await getSchema();
    const { PUT } = await import("@/app/api/notifications/webhook/route");
    actAs(w.admin);
    try {
        const refused = [
            "http://127.0.0.1:3000/api/health",
            "http://localhost:3000/api/health",
            "https://127.0.0.1/hook",
            "https://localhost/hook",
            "https://10.0.0.5/hook",
            "https://192.168.1.20/hook",
            "https://169.254.169.254/latest/meta-data/",
            "https://metadata.google.internal/hook",
            "https://postgres:5432/hook",
            "https://app:3000/hook",
            "https://host.docker.internal/hook",
            "http://hooks.example.test/hook",
        ];
        for (const url of refused) {
            const res = await call(PUT, "/api/notifications/webhook", { method: "PUT", body: { url } });
            assert.equal(res.status, 400, `${url}: ${res.text}`);
            assert.match(String(res.json?.error), /https|public internet address/);
        }
        assert.equal((await db.select().from(companyNotificationWebhooks)).length, 0, "no refused URL is stored");

        const ok = await call(PUT, "/api/notifications/webhook", { method: "PUT", body: { url: "https://8.8.8.8/hook" } });
        assert.equal(ok.status, 200, ok.text);
        assert.equal(ok.json.ok, true);
        assert.equal((await db.select().from(companyNotificationWebhooks)).length, 1, "the public https URL is stored");
    } finally {
        actAs(null);
    }
});

maybe("webhook delivery re-checks a stored URL and refuses a private address without any request", async () => {
    const w = await world();
    const db = await getDb();
    const { companyNotificationWebhooks } = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { encryptSecretPayload } = await import("@/lib/secrets");
    const { postWebhook, setWebhookDeliveryForTests } = await import("@/lib/notifications");
    // A row written before the guard existed (or by direct DB access).
    const [hook] = await db.insert(companyNotificationWebhooks).values({
        companyId: w.companyId, encryptedUrl: encryptSecretPayload({ url: "http://127.0.0.1:3000/api/health" })!.encryptedSecret,
        urlHint: "127.0.0.1", format: "generic", kinds: ["decision"], enabled: true,
    }).returning();

    let sent = 0;
    setWebhookDeliveryForTests(async () => { sent += 1; return { status: 200, body: "ok" }; });
    try {
        const result = await postWebhook(hook, { kind: "decision", title: "probe" });
        assert.equal(result.ok, false);
        assert.match(String(result.error), /public internet address/);
        assert.equal(sent, 0, "no request was made");
        const [row] = await db.select().from(companyNotificationWebhooks).where(eq(companyNotificationWebhooks.id, hook.id));
        assert.match(String(row.lastError), /public internet address/);
    } finally {
        setWebhookDeliveryForTests(null);
    }
});
