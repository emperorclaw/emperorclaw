/**
 * A person's assistant (Claude, ChatGPT… on a company-wide token that records
 * the person) talks to agents as that person: its messages are human messages
 * "via <assistant>", so a direct chat wakes its agent and the agent-loop guard
 * treats them as a person writing. Naming an agent keeps the agent post.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { dbAvailable, getDb, getSchema, resetDb, seedAgent, seedCompanyWithToken } from "./_helper";
import { mcpClientFor, seedHuman } from "./_access-helper";

const maybe = dbAvailable ? test : test.skip;

maybe("an operator connection with a person posts as that person, and the agent is addressed", async () => {
    await resetDb();
    const { companyId } = await seedCompanyWithToken();
    const builder = await seedAgent(companyId, { name: "Builder", provider: "hermes" });
    const ada = await seedHuman(companyId, "admin");
    const db = await getDb();
    const { threadMessages, messageThreads } = await getSchema();
    const { eq } = await import("drizzle-orm");
    const { decideDelivery } = await import("@/lib/message-routing");

    const operator = await mcpClientFor(companyId, null, ada.userId);
    const sent = await operator.tool("send_message", { text: "Hi Builder, what is blocking the release?", targetAgentId: builder.id });
    assert.equal(sent.isError, false, sent.text);
    const out = JSON.parse(sent.text) as { messageId: string; threadId: string; postedAs?: string };
    assert.equal(out.postedAs, "person");

    const [message] = await db.select().from(threadMessages).where(eq(threadMessages.id, out.messageId));
    assert.equal(message.senderType, "human");
    assert.equal(message.senderId, ada.userId);
    const metadata = message.metadataJson as Record<string, unknown>;
    assert.equal(metadata.viaAssistant, "AI assistant");
    assert.match(String(metadata.senderName), / via AI assistant$/);

    const [thread] = await db.select().from(messageThreads).where(eq(messageThreads.id, out.threadId));
    const verdict = decideDelivery({ agentId: builder.id, message, threadType: thread.type, roster: [{ id: builder.id, name: "Builder" }], agentStreak: 0 });
    assert.equal(verdict.addressedToYou, true);

    // A reply into that thread by id, with no target, still reaches the agent.
    const followUp = await operator.tool("send_message", { text: "And when can it ship?", threadId: out.threadId });
    assert.equal(followUp.isError, false, followUp.text);
    const [second] = await db.select().from(threadMessages).where(eq(threadMessages.id, (JSON.parse(followUp.text) as { messageId: string }).messageId));
    const secondVerdict = decideDelivery({ agentId: builder.id, message: second, threadType: thread.type, roster: [{ id: builder.id, name: "Builder" }], agentStreak: 0 });
    assert.equal(secondVerdict.addressedToYou, true, `routed as ${secondVerdict.routeReason}`);

    // Naming an agent (or no person on the token) keeps the agent post.
    const asAgent = await operator.tool("send_message", { text: "status: fine", targetAgentId: builder.id, agentId: builder.id });
    assert.equal(asAgent.isError, false, asAgent.text);
    const [agentPost] = await db.select().from(threadMessages).where(eq(threadMessages.id, (JSON.parse(asAgent.text) as { messageId: string }).messageId));
    assert.equal(agentPost.senderType, "agent");
    const anonymous = await mcpClientFor(companyId, null, null);
    const anon = await anonymous.tool("send_message", { text: "hello", targetAgentId: builder.id });
    const [anonPost] = await db.select().from(threadMessages).where(eq(threadMessages.id, (JSON.parse(anon.text) as { messageId: string }).messageId));
    assert.equal(anonPost.senderType, "agent");
});
