/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const { readFileSync, existsSync } = require("node:fs");
const { resolve } = require("node:path");
const test = require("node:test");

const root = resolve(__dirname, "..");

function read(relativePath) {
  return readFileSync(resolve(root, relativePath), "utf8");
}

test("Boss template is pinned and listed first", () => {
  const templates = read("src/lib/agent-templates.ts");
  const bossIdx = templates.indexOf('id: "boss"');
  const seoIdx = templates.indexOf('id: "seo"');
  assert.ok(bossIdx !== -1, "a Boss template should exist");
  assert.ok(seoIdx !== -1, "the specialist templates should still exist");
  assert.ok(bossIdx < seoIdx, "Boss should be the first template so first-time users see it");
  assert.ok(templates.includes("pinned: true"), "Boss should be pinned");
  assert.ok(templates.includes("getPinnedAgentTemplates"), "pinned templates should be exposed to the picker");
});

test("Role picker renders pinned roles above the scrollable specialist grid", () => {
  const picker = read("src/app/(app)/agents/role-template-picker.tsx");
  const pinnedIdx = picker.indexOf("getPinnedAgentTemplates");
  const scrollIdx = picker.indexOf("overflow-y-auto");
  assert.ok(pinnedIdx !== -1, "the picker should render pinned roles");
  assert.ok(scrollIdx !== -1, "the picker should keep a scrollable grid");
  assert.ok(pinnedIdx < scrollIdx, "pinned roles should render before the scroll grid");
});

test("Default Hermes doctrine states the assignment and closure rules", () => {
  const guide = read("integrations/hermes/emperor-claw/operating-guide.md");
  assert.match(guide, /assignee/i, "the operating guide should mention the assignee");
  assert.match(guide, /set its assignee to the specific agent or person/i, "the guide should require an explicit owner");
  assert.match(guide, /assignee is accountable for closing/i, "the guide should make the assignee responsible for closure");
});

test("The Emperor manual states the assignment and closure rules", () => {
  // The rule moved out of the lean MCP instructions into the single manual
  // (served on demand), so the contract now lives there.
  const manual = read("src/lib/emperor-manual.ts");
  assert.match(manual, /exactly one owner/i, "the manual should require a single owner");
  assert.match(manual, /assignee closes it/i, "the manual should make the assignee responsible for closure");
});

test("MCP task tools expose the hybrid assignee field", () => {
  const tools = read("src/lib/mcp-server/tools/tasks.ts");
  assert.ok(tools.includes('type: z.enum(["agent", "human"])'), "create/update task should accept agent or human assignees");
});

test("Provisioning passes role doctrine to the Hermes runtime", () => {
  const provisioning = read("src/lib/hermes-provisioning.ts");
  assert.ok(
    provisioning.includes("EMPEROR_CLAW_AGENT_INSTRUCTIONS"),
    "provisioning should set the role-doctrine env var for the container",
  );
  const bridge = read("integrations/hermes/emperor-claw/bridge/emperor_bridge/config.py");
  assert.ok(
    bridge.includes("EMPEROR_CLAW_AGENT_INSTRUCTIONS"),
    "the bridge should read the role-doctrine env var",
  );
});

test("Onboarding confirms the created agent and opens its direct chat", () => {
  // The wizard's copy lives in messages/en.json (i18n).
  const tour = `${read("src/components/setup-wizard.tsx")}\n${read("messages/en.json")}`;
  assert.match(`${tour}\n${read("src/components/setup-launch-stage.tsx")}`, /awake/, "the setup wizard should show each agent coming online");
  assert.ok(tour.includes("Say hello"), "the setup wizard should offer to open the direct chat");
  assert.ok(tour.includes("/messages?agent="), "the setup wizard should deep-link into the agent's direct thread");

  const hub = read("src/components/messaging-hub.tsx");
  assert.ok(hub.includes('get("agent")'), "the messaging hub should read the ?agent= deep link");
});

test("Failed provisioning does not advance and can be retried", () => {
  const dialog = read("src/app/(app)/agents/easy-setup-dialog.tsx");
  // The dialog's copy lives in messages/en.json (i18n).
  assert.ok(dialog.includes('t("retryProvisioning")') && read("messages/en.json").includes('"retryProvisioning": "Retry provisioning"'), "a failed batch should offer a retry");
  // The key is only cleared once a worker actually came up.
  assert.match(
    dialog,
    /if \(created\?\.agentId\) \{[\s\S]*?setLlmApiKey\(""\)/,
    "the API key should only be cleared on a successful creation",
  );
});

test("Agents are told not to double-post via emperor_send_message", () => {
  const guide = read("integrations/hermes/emperor-claw/operating-guide.md");
  assert.match(
    guide,
    /Never call emperor_send_message to deliver your own reply/i,
    "the operating guide should forbid self-reply via the tool",
  );
  const bridge = read("integrations/hermes/emperor-claw/bridge/emperor_bridge/context.py");
  assert.match(
    bridge,
    /Do NOT call emperor_send_message to reply/i,
    "the bridge prompt should forbid self-reply via the tool",
  );
});

test("Hermes entrypoint points the bridge at the profile home", () => {
  const entrypoint = read("integrations/hermes/entrypoint.sh");
  assert.ok(
    entrypoint.includes('PROFILE_HOME="$HOME/.hermes/profiles/$PROFILE_NAME"') &&
      entrypoint.includes('HERMES_HOME="$PROFILE_HOME"'),
    "profile config must be applied against the agent's own profile home",
  );
});

test("Hermes entrypoint enables the tool-loop guardrail hard stop", () => {
  const entrypoint = read("integrations/hermes/entrypoint.sh");
  assert.ok(
    entrypoint.includes("tool_loop_guardrails.hard_stop_enabled true"),
    "the entrypoint should hard-stop tool loops so an agent cannot spin forever",
  );
});

test("Hermes entrypoint backs up the session store before the v0.22 upgrade", () => {
  const entrypoint = read("integrations/hermes/entrypoint.sh");
  assert.ok(entrypoint.includes("state.db.pre-v0.22"), "the entrypoint should keep a pre-upgrade copy of state.db");
  assert.ok(entrypoint.includes('PLUGIN_DIR="$PROFILE_HOME/plugins/emperor-claw"'), "the plugin should live in the profile");
});

test("Onboarding gates the direct chat on the agent coming online", () => {
  const tour = read("src/components/setup-wizard.tsx");
  assert.ok(tour.includes("disabled={!online}"), "the chat button should be disabled until the agent is online");
  assert.ok(tour.includes("recreate-runtime"), "the setup wizard should be able to retry provisioning");
  assert.ok(tour.includes("offlineTooLong"), "the setup wizard should only offer a retry after a grace period");
});

test("Agents directory routes to the direct chat after hiring", () => {
  const client = read("src/app/(app)/agents/agents-client.tsx");
  assert.ok(client.includes("/messages?agent="), "hiring from /agents should open the direct chat once online");
  assert.ok(client.includes("handleAgentCreated"), "the directory should use the readiness-aware created handler");
  assert.ok(client.includes("recreate-runtime"), "the directory should offer a runtime retry if it stalls");
});

test("Onboarding is server-owned, not hidden by stale localStorage", () => {
  const tour = read("src/components/setup-wizard.tsx");
  assert.ok(
    !tour.includes("window.localStorage"),
    "the setup wizard must not gate on localStorage, or a server-side reset can never re-show it",
  );
  const page = read("src/app/(app)/page.tsx");
  assert.ok(
    page.includes("onboardingCompletedAt") && page.includes("onboardingDismissedAt"),
    "the dashboard should gate the setup wizard on the server onboarding state",
  );
});

test("Local agent provisioning allows long turns and bounds inactive ones", () => {
  const provisioning = read("src/lib/hermes-provisioning.ts");
  assert.ok(
    provisioning.includes("EMPEROR_CLAW_HERMES_TURN_TIMEOUT_SECONDS=0") &&
      provisioning.includes("EMPEROR_CLAW_HERMES_TURN_IDLE_TIMEOUT_SECONDS=900"),
    "provisioning must allow long work while stopping turns with no progress",
  );
  const bridgeConfig = read("integrations/hermes/emperor-claw/bridge/emperor_bridge/config.py");
  assert.ok(bridgeConfig.includes('"EMPEROR_CLAW_HERMES_MAX_RETRY_ATTEMPTS", 3'), "failed turns are retried a bounded number of times");
});

test("Provisioning hands the Hermes profile config defaults to the runtime", () => {
  const provisioning = read("src/lib/hermes-provisioning.ts");
  assert.ok(
    provisioning.includes("${HERMES_CONFIG_DEFAULTS_ENV}=${hermesConfigDefaultsEnvValue()}"),
    "every provisioned container should receive the profile config defaults env var",
  );
  const defaults = read("src/lib/hermes-profile-defaults.ts");
  for (const pair of [
    '["compression.threshold_tokens", "80000"]',
    '["compression.proactive_prune_tokens", "48000"]',
    '["compression.idle_compact_after_seconds", "0"]',
    '["approvals.timeout", "60"]',
    '["agent.clarify_timeout", "60"]',
    '["agent.restart_drain_timeout", "30"]',
    '["tools.tool_search.enabled", "off"]',
  ]) {
    assert.ok(defaults.includes(pair), `missing profile default ${pair}`);
  }
});

test("The Hermes image pull gets a generous timeout", () => {
  const docker = read("src/lib/docker.ts");
  assert.ok(docker.includes("IMAGE_PULL_TIMEOUT_MS"), "the pull timeout should be a named constant");
  assert.ok(/IMAGE_PULL_TIMEOUT_MS\s*=\s*30\s*\*\s*60\s*\*\s*1000/.test(docker), "the pull timeout should be 30 minutes");
});

test("Company profile onboarding seeds the starter Knowledge & Rules scaffold", () => {
  const routePath = "src/app/api/onboarding/profile/route.ts";
  assert.ok(existsSync(resolve(root, routePath)), "the company profile route should exist");
  const route = read(routePath);
  assert.ok(route.includes("seedStarterKnowledge"), "the profile route should seed starter knowledge");
  assert.ok(route.includes("contextNotes"), "the profile route should persist company context");

  const starter = read("src/lib/starter-knowledge.ts");
  ["Company", "Agents", "Projects", "Clients"].forEach((folder) => {
    assert.ok(starter.includes(`"${folder}"`), `the scaffold should define the ${folder} folder`);
  });
});

test("First-run setup requires a working model key and offers company documentation", () => {
  const wizard = read("src/components/setup-wizard.tsx");
  assert.ok(wizard.includes("/api/onboarding/validate-key"), "the key is checked with the provider before agents start");
  assert.ok(wizard.includes("disabled={!modelReady"), "the model step cannot continue without a connection");
  // Hosted providers need a key; a custom OpenAI-compatible endpoint needs its URL and model (its key is optional).
  assert.ok(wizard.includes("Boolean(baseUrlCheck?.ok) && Boolean(model.trim()) : Boolean(apiKey.trim())"), "a hosted provider still requires a key");
  assert.ok(wizard.includes("/api/onboarding/document"), "the lead agent can be asked to document the company");
  const onboarding = read("src/lib/onboarding.ts");
  assert.ok(onboarding.includes('deliveryState: "queued"'), "the documentation job is queued so runtimes pick it up");
  const page = read("src/app/(app)/page.tsx");
  assert.ok(page.includes('["owner", "admin"]'), "only owners and admins see first-run setup");
});
