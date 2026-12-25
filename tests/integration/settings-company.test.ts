import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { dbAvailable, getDb, getSchema, makeRequest, resetDb, seedAgent, seedCompanyWithToken } from "./_helper";
import { actAs, seedHuman } from "./_access-helper";

/** Settings → General (rename, what agents know) and the token list behind API tokens and connected apps. */
const maybe = dbAvailable ? test : test.skip;

async function world() {
    await resetDb();
    const { companyId } = await seedCompanyWithToken();
    return { companyId, owner: await seedHuman(companyId, "owner"), member: await seedHuman(companyId, "member") };
}

async function patch(body: unknown) {
    const { PATCH } = await import("@/app/api/settings/company/route");
    return PATCH(makeRequest("http://localhost/api/settings/company", { method: "PATCH", body }));
}

async function company(id: string) {
    const db = await getDb();
    const { companies } = await getSchema();
    const [row] = await db.select().from(companies).where(eq(companies.id, id));
    return row;
}

maybe("company: a rename also updates the name agents read, and leaves the rest alone", async () => {
    const w = await world();
    await actAs(w.owner);
    const notes = "Before\n\n## Company profile\n\n- **Company:** Old name\n- **What we do:** Bread\n\n### Business rules\n\n- Be kind";
    assert.equal((await patch({ contextNotes: notes })).status, 200);
    const res = await patch({ name: "  New $& name  " });
    assert.equal(res.status, 200);
    const row = await company(w.companyId);
    assert.equal(row.name, "New $& name");
    assert.equal(row.contextNotes, notes.replace("Old name", () => "New $& name"));
});

maybe("company: only the sent field changes; bad values and members are refused", async () => {
    const w = await world();
    await actAs(w.owner);
    const before = await company(w.companyId);
    await patch({ contextNotes: "We bake." });
    assert.equal((await company(w.companyId)).name, before.name);
    for (const body of [{ name: "" }, { name: "x" }, { name: "x".repeat(121) }, { name: 7 }, { contextNotes: 7 }, { contextNotes: "x".repeat(20_001) }]) {
        assert.equal((await patch(body)).status, 400, JSON.stringify(body).slice(0, 40));
    }
    await actAs(w.member);
    assert.equal((await patch({ name: "Taken over" })).status, 403);
    const after = await company(w.companyId);
    assert.equal(after.name, before.name);
    assert.equal(after.contextNotes, "We bake.");
});

maybe("tokens: signing in from an app lists it with who connected it; agents' tokens carry their agent", async () => {
    const w = await world();
    await actAs(w.owner);
    const { registerOAuthClient, createAuthorizationCode, exchangeCodeForToken } = await import("@/lib/oauth");
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const client = await registerOAuthClient({ clientName: "ChatGPT", redirectUris: [redirectUri] });
    const verifier = randomBytes(32).toString("base64url");
    const code = await createAuthorizationCode({
        clientId: client.clientId, userId: w.owner.userId, companyId: w.companyId, redirectUri,
        codeChallenge: createHash("sha256").update(verifier).digest("base64url"), codeChallengeMethod: "S256",
    });
    await exchangeCodeForToken({ code, clientId: client.clientId, redirectUri, codeVerifier: verifier });

    const agent = await seedAgent(w.companyId, { name: "Viktor", provider: "hermes" });
    const { mintAgentRuntimeToken } = await import("@/lib/agent-runtime-tokens");
    await mintAgentRuntimeToken({ companyId: w.companyId, agentId: (agent as any).id ?? agent, name: "runtime:viktor" });

    const { GET } = await import("@/app/api/settings/tokens/route");
    const res = await GET();
    assert.equal(res.status, 200);
    const { tokens } = await res.json();
    const { tokenKind } = await import("@/lib/token-kind");
    const app = tokens.find((t: any) => t.name === "oauth:ChatGPT");
    assert.equal(tokenKind(app), "app");
    assert.ok(app.createdBy, "says who connected it");
    const runtime = tokens.find((t: any) => t.name === "runtime:viktor");
    assert.equal(tokenKind(runtime), "agent");
    assert.equal(runtime.agentName, "Viktor");
    assert.equal(runtime.agentRemoved, false);
    assert.ok(tokens.every((t: any) => !("tokenHash" in t)), "never the hash");

    await actAs(w.member);
    assert.equal((await GET()).status, 403);
});
