import { test, expect, type BrowserContext, type Page } from "@playwright/test";

/**
 * Writing to an agent while it works: "Add to current work" is the default only
 * when the agent's runtime supports it, and choosing "Queue after current" tells
 * the server so. The runtime and the message in progress are simulated on the
 * GET /api/chat answer; the sends go to the real server.
 */

const EMAIL = process.env.E2E_EMAIL ?? "admin@acme.com";
const PASSWORD = process.env.E2E_PASSWORD ?? "password123";

// One sign-in for the file: the server allows 10 a minute per account.
let session: Awaited<ReturnType<BrowserContext["cookies"]>> | null = null;

async function login(page: Page) {
    if (session) return page.context().addCookies(session);
    await page.goto("/login");
    await page.locator('input[type="email"]').fill(EMAIL);
    await page.locator('input[type="password"]').fill(PASSWORD);
    await page.locator('form button[type="submit"]').click();
    await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 45_000 });
    session = await page.context().cookies();
}

async function openBusyChat(page: Page, midTurnFollowUps: boolean) {
    await login(page);

    const { agents } = (await (await page.request.get("/api/agents")).json()) as { agents: { id: string; name: string; use: string }[] };
    const agent = agents.find((a) => a.use === "full");
    if (!agent) throw new Error(`${EMAIL} has no agent they may fully use`);

    const sent: Record<string, unknown>[] = [];
    await page.route(/\/api\/chat(\?|$)/, async (route) => {
        if (route.request().method() === "POST") {
            sent.push(route.request().postDataJSON() as Record<string, unknown>);
            return route.continue();
        }
        const response = await route.fetch();
        const body = await response.json();
        if (body.runtime) body.runtime = { ...body.runtime, midTurnFollowUps };
        const people = (body.messages ?? []).filter((m: { senderType: string }) => m.senderType === "human");
        if (people.length > 0) people[0].deliveryState = "acting";
        return route.fulfill({ response, json: body });
    });
    const first = await page.request.post("/api/chat", { data: { text: `Write the report ${Date.now()}`, targetAgentId: agent.id } });
    expect(first.status(), await first.text()).toBe(200);
    await page.goto(`/messages?agent=${agent.id}`);
    const composer = page.getByRole("textbox", { name: `Message ${agent.name}` });
    const behavior = page.getByLabel("Next prompt behavior");
    await expect(behavior).toBeVisible();
    const send = async (text: string) => {
        const count = sent.length;
        await composer.fill(text);
        await composer.press("Enter");
        await expect.poll(() => sent.length).toBe(count + 1);
        await expect(composer).toHaveValue("");
        return sent[count];
    };
    return { behavior, send };
}

// The chat keeps polling: drop the simulated route before the page closes.
test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a message joins the current work by default, and Queue after current says so", async ({ page }) => {
    const { behavior, send } = await openBusyChat(page, true);
    await expect(behavior).toContainText("Add to current work");
    expect((await send(`and pears ${Date.now()}`)).followup).toBeUndefined();

    await behavior.click();
    await page.getByRole("option", { name: "Queue after current" }).click();
    expect((await send(`then the invoice ${Date.now()}`)).followup).toBe("queue");
    await expect(behavior).toContainText("Add to current work");
});

test("an older runtime keeps queueing", async ({ page }) => {
    const { behavior, send } = await openBusyChat(page, false);
    await expect(behavior).toContainText("Queue after current");
    await behavior.click();
    await expect(page.getByRole("option", { name: "Add to current work" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    expect((await send(`later ${Date.now()}`)).followup).toBeUndefined();
});
