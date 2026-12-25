/**
 * Email setup from Settings → Notifications (/api/instance/email): only the
 * installation's admin, checked against the server before it is saved, the
 * password stored encrypted and never returned. Uses a small SMTP server here.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { dbAvailable, getDb, getSchema, resetDb, seedCompanyWithToken } from "./_helper";
import { actAs, call, seedHuman } from "./_access-helper";

process.env.EMPEROR_CLAW_MASTER_KEY ??= randomBytes(32).toString("base64");
const maybe = dbAvailable ? test : test.skip;
const PASSWORD = `pw-${randomBytes(6).toString("hex")}`;

/** Enough SMTP for one sender: AUTH PLAIN with one right password, then MAIL/RCPT/DATA. */
async function fakeSmtp() {
    const mails: { to: string[]; data: string }[] = [];
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => {});
        let mail = { to: [] as string[], data: "" };
        let inData = false;
        let buffer = "";
        socket.write("220 fake\r\n");
        socket.on("data", (chunk) => {
            buffer += chunk.toString("utf8");
            for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
                const line = buffer.slice(0, end);
                buffer = buffer.slice(end + 2);
                if (inData) {
                    if (line === ".") { inData = false; mails.push(mail); mail = { to: [], data: "" }; socket.write("250 ok\r\n"); }
                    else mail.data += `${line}\n`;
                } else if (/^EHLO/i.test(line)) socket.write("250-fake\r\n250 AUTH PLAIN\r\n");
                else if (/^AUTH PLAIN /i.test(line)) socket.write(Buffer.from(line.slice(11), "base64").toString().split("\0")[2] === PASSWORD ? "235 ok\r\n" : "535 no\r\n");
                else if (/^RCPT TO:/i.test(line)) { mail.to.push(line.slice(8)); socket.write("250 ok\r\n"); }
                else if (/^DATA/i.test(line)) { inData = true; socket.write("354 go\r\n"); }
                else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
                else socket.write("250 ok\r\n");
            }
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
        mails, port: (server.address() as AddressInfo).port,
        close: () => new Promise<void>((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }),
    };
}

async function people() {
    const { companyId } = await seedCompanyWithToken();
    const admin = await seedHuman(companyId, "owner");
    const other = await seedHuman(companyId, "owner");
    const db = await getDb();
    const { users } = await getSchema();
    const { eq } = await import("drizzle-orm");
    await db.update(users).set({ instanceRole: "instance_admin" }).where(eq(users.id, admin.userId));
    await db.update(users).set({ instanceRole: "member" }).where(eq(users.id, other.userId));
    return { admin, other };
}

const route = () => import("@/app/api/instance/email/route");
const request = async (method: "GET" | "PUT" | "POST" | "DELETE", body?: unknown) => call((await route())[method] as never, "/api/instance/email", { method, body });

maybe("the installation's admin sets up email: checked, saved encrypted, used for sending, removable", async () => {
    await resetDb();
    const smtp = await fakeSmtp();
    try {
        const { admin } = await people();
        const { isEmailConfigured } = await import("@/lib/email");
        actAs(admin);
        assert.equal((await request("GET")).json.configured, false);
        assert.equal(await isEmailConfigured(), false);
        const details = { host: "127.0.0.1", port: smtp.port, user: "acme", from: "Acme <hello@acme.test>" };

        const wrong = await request("PUT", { ...details, password: "nope" });
        assert.equal(wrong.status, 400);
        assert.equal(wrong.json.code, "auth");
        assert.equal(await isEmailConfigured(), false, "nothing is saved when the server refuses");

        const saved = await request("PUT", { ...details, password: PASSWORD });
        assert.equal(saved.status, 200, JSON.stringify(saved.json));
        assert.equal(saved.json.source, "settings");
        assert.equal(saved.json.hasPassword, true);
        assert.ok(!JSON.stringify(saved.json).includes(PASSWORD));
        assert.equal(await isEmailConfigured(), true);

        const db = await getDb();
        const { instanceSettings, auditLogs } = await getSchema() as unknown as Record<string, never>;
        assert.ok(!JSON.stringify(await db.select().from(instanceSettings)).includes(PASSWORD), "stored encrypted");
        if (auditLogs) assert.ok(!JSON.stringify(await db.select().from(auditLogs)).includes(PASSWORD));
        const general = await import("@/app/api/instance/settings/route");
        assert.ok(!JSON.stringify((await call(general.GET as never, "/api/instance/settings")).json).includes("smtp_config"));

        const sent = await request("POST");
        assert.equal(sent.status, 200, JSON.stringify(sent.json));
        assert.equal(smtp.mails.length, 1);
        assert.equal(smtp.mails[0].to.length, 1);
        assert.ok(smtp.mails[0].to[0].includes(String(sent.json.to)), "only to the person asking");

        assert.equal((await request("PUT", { ...details, from: "New <new@acme.test>", password: "" })).status, 200, "a blank password keeps the saved one");
        assert.equal((await request("PUT", { ...details, user: "someone-else", password: "" })).json.code, "password");
        assert.equal((await request("DELETE")).json.configured, false);
        assert.equal(await isEmailConfigured(), false);
    } finally { await smtp.close(); }
});

maybe("a company owner who does not run the installation can neither see nor change it", async () => {
    await resetDb();
    const { other } = await people();
    actAs(other);
    for (const method of ["GET", "POST", "DELETE"] as const) assert.equal((await request(method)).status, 403, method);
    assert.equal((await request("PUT", { host: "smtp.example.com", port: 587, user: "a", password: "b", from: "a@b.co" })).status, 403);
});
