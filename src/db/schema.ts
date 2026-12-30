import { sql } from "drizzle-orm";
import { pgTable, text, timestamp, boolean, jsonb, uuid, integer, bigint, uniqueIndex, index, check, doublePrecision, date, primaryKey, type AnyPgColumn } from "drizzle-orm/pg-core";

// --- Auth Tables ---
export const users = pgTable("users", {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    displayName: text("display_name"),
    roleTitle: text("role_title"),
    emailVerifiedAt: timestamp("email_verified_at"),
    instanceRole: text("instance_role").notNull().default("member"), // 'instance_admin' | 'member'
    onboardingCompletedAt: timestamp("onboarding_completed_at"),
    onboardingDismissedAt: timestamp("onboarding_dismissed_at"),
    // UI language preference: 'en' | 'zh-CN'; null = Automatic (the browser's language). Never shown to agents.
    locale: text("locale"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

// Separate from users so profile/account queries never return MFA credentials.
export const userMfa = pgTable("user_mfa", {
    userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
    secretEncrypted: text("secret_encrypted").notNull(),
    enabled: boolean("enabled").default(false).notNull(),
    setupExpiresAt: timestamp("setup_expires_at").notNull(),
    lastStep: integer("last_step").default(-1).notNull(),
    recoveryHashes: jsonb("recovery_hashes").$type<string[]>().default([]).notNull(),
});

export const sessions = pgTable("sessions", {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
    userAgent: text("user_agent"),
});

// Native user sessions are not company-wide MCP tokens. Deleting a normal
// account session (password reset / revoke sessions) also revokes these tokens.
export const mobileSessions = pgTable("mobile_sessions", {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id").notNull().unique().references(() => sessions.id, { onDelete: "cascade" }),
    deviceName: text("device_name").notNull(),
    deviceKind: text("device_kind").notNull(),
    accessHash: text("access_hash").notNull().unique(),
    refreshHash: text("refresh_hash").notNull().unique(),
    accessExpiresAt: timestamp("access_expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const mobileAuthorizationCodes = pgTable("mobile_authorization_codes", {
    id: uuid("id").primaryKey().defaultRandom(),
    codeHash: text("code_hash").notNull().unique(),
    browserSessionId: uuid("browser_session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
    challenge: text("challenge").notNull(),
    deviceName: text("device_name").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    consumedAt: timestamp("consumed_at"),
});

export const mobileCommands = pgTable("mobile_commands", {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    requestHash: text("request_hash").notNull(),
    status: integer("status"),
    response: jsonb("response"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const mobilePushDevices = pgTable("mobile_push_devices", {
    id: uuid("id").primaryKey().defaultRandom(),
    deviceId: uuid("device_id").notNull().unique().references(() => mobileSessions.id, { onDelete: "cascade" }),
    tokenEncrypted: text("token_encrypted").notNull(),
    environment: text("environment").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    kinds: jsonb("kinds").$type<string[]>().notNull().default(["approval", "agent_failed", "agent_down", "mention"]),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Account security history belongs to the person, never to agent-visible chat.
export const userSecurityEvents = pgTable("user_security_events", {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    event: text("event").notNull(),
    sessionCount: integer("session_count"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [index("user_security_events_user_created_idx").on(table.userId, table.createdAt)]);

export const passwordResets = pgTable("password_resets", {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const emailVerifications = pgTable("email_verifications", {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

// --- Core SaaS Tables ---
export const companies = pgTable("companies", {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    createdByUserId: uuid("created_by_user_id").notNull().references(() => users.id),
    retentionPolicyJson: jsonb("retention_policy_json").default('{}'),
    contextNotes: text("context_notes"),
    // Organization is opt-in; branches reuse existing group chats.
    organizationJson: jsonb("organization_json").$type<{ leader: { kind: "agent" | "human"; id: string } | null; teamIds: string[]; nodes?: import("@/lib/organization-tree").OrganizationNode[]; flatTeamIds?: string[] }>(),
    // Daily agent review (lib/agent-routines.ts). NULL = defaults: on, 09:00 UTC, weekdays.
    agentRoutineJson: jsonb("agent_routine_json").$type<{ enabled?: boolean; time?: string; timezone?: string; weekdaysOnly?: boolean; stallRemindersEnabled?: boolean }>(),
    // Local date (YYYY-MM-DD, in the routine's timezone) of the last daily review run.
    agentRoutineLastRunOn: text("agent_routine_last_run_on"),
    // Starter-doctrine rollout state: the seeded version plus a hash of each
    // starter note's text (lib/starter-knowledge.ts), so an upgrade can tell an
    // untouched note from one the company edited.
    starterDoctrineJson: jsonb("starter_doctrine_json").$type<{ version?: number; hashes?: Record<string, string>; name?: string }>(),
    // Direct chats with agents (lib/direct-chat-mode.ts): 'shared' = one thread
    // per agent for the whole company; 'private' = one thread per (person,
    // agent), plus one shared "Operations" thread per agent for system traffic.
    // New companies start private; companies that existed before the setting
    // were backfilled to 'shared' so nothing changed for them.
    directChatMode: text("direct_chat_mode").default("private").notNull(),
    // Company-wide action permissions (lib/action-policy.ts): { actionKey: "off" | "ask" | "allowed" }.
    // Overrides the built-in defaults; an agent's own map overrides this.
    actionPoliciesJson: jsonb("action_policies_json").default("{}").$type<Record<string, string>>().notNull(),
    // Modules switched off for this company (lib/modules.ts): { moduleKey: boolean }.
    // A missing key means on, so existing companies keep everything.
    modulesJson: jsonb("modules_json").default("{}").$type<Record<string, boolean>>().notNull(),
    // Approval routing (lib/approval-routing.ts): escalation timeout and team
    // approvers. {} = defaults (30 minutes, no team approvers).
    approvalSettingsJson: jsonb("approval_settings_json").default("{}").$type<Record<string, unknown>>().notNull(),
    // Several private chats per (person, agent) (lib/multi-chat.ts): on by
    // default, a cap on open chats, and the idle auto-archive window in days
    // (NULL = never).
    multiChatEnabled: boolean("multi_chat_enabled").default(true).notNull(),
    multiChatMaxOpen: integer("multi_chat_max_open").default(20).notNull(),
    multiChatIdleArchiveDays: integer("multi_chat_idle_archive_days").default(30),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

export const companyMembers = pgTable("company_members", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    role: text("role").notNull().default("member"), // 'owner' | 'admin' | 'member' | 'viewer'
    scopeJson: jsonb("scope_json").default('{}'), // { agentIds?: string[], customerIds?: string[], mode?: 'all' | 'restricted' }
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const companyTokens = pgTable("company_tokens", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    // When set, the token is bound to a single agent: callers presenting it may
    // only act as that agent, so a leaked runtime token cannot impersonate
    // sibling agents or lease their secrets. Null = company-wide (operator /
    // OAuth client).
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: 'cascade' }),
    tokenHash: text("token_hash").notNull(),
    name: text("name").notNull(),
    scope: text("scope").notNull(), // 'mcp_full', 'mcp_danger', 'requests', 'read_only'
    // 'requests' tokens (an external platform sending work to agents) may
    // carry a callback for status updates. The URL is a credential: encrypted.
    callbackUrlEncrypted: text("callback_url_encrypted"),
    callbackUrlHint: text("callback_url_hint"),
    // The signed-in user who minted the token (null for tokens minted before
    // this was recorded, OAuth-issued tokens, and after that user is deleted).
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: 'set null' }),
    // read_only only: the live feed also carries the creator's own direct
    // conversations with each agent (the `dm` key), while they remain a member.
    includePrivateChats: boolean("include_private_chats").default(false).notNull(),
    // read_only only: the live feed also carries each agent's latest redacted
    // reasoning snippet (`thought`). Off unless chosen at creation; the
    // Displays page turns it on by default for new display tokens.
    includeAgentThoughts: boolean("include_agent_thoughts").default(false).notNull(),
    lastUsedAt: timestamp("last_used_at"),
    revokedAt: timestamp("revoked_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    // Auth hot path looks tokens up by hash; uniqueness also guarantees a
    // presented token can never resolve to more than one company.
    tokenHashUnique: uniqueIndex("company_tokens_token_hash_unique").on(table.tokenHash),
}));

// OAuth 2.1 + PKCE authorization server for /mcp — lets a remote MCP client
// (e.g. claude.ai's web Connectors screen) register itself and complete a
// standard auth-code flow. The end product is always a normal companyTokens
// row (see exchangeCodeForToken in src/lib/oauth.ts) — these two tables only
// exist to get there; /mcp itself never reads them.
export const oauthClients = pgTable("oauth_clients", {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: text("client_id").notNull(),
    clientName: text("client_name"),
    // Public/PKCE-only clients (RFC 7591 dynamic registration, no secret) —
    // redirect_uri is the actual security boundary, so it must be an exact
    // match at both /authorize and /token, not a prefix/pattern match.
    redirectUris: jsonb("redirect_uris").notNull().$type<string[]>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    clientIdUnique: uniqueIndex("oauth_clients_client_id_unique").on(table.clientId),
}));

export const oauthAuthorizationCodes = pgTable("oauth_authorization_codes", {
    id: uuid("id").primaryKey().defaultRandom(),
    codeHash: text("code_hash").notNull(),
    clientId: text("client_id").notNull(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    codeChallengeMethod: text("code_challenge_method").notNull().default("S256"),
    expiresAt: timestamp("expires_at").notNull(),
    consumedAt: timestamp("consumed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    codeHashUnique: uniqueIndex("oauth_authorization_codes_code_hash_unique").on(table.codeHash),
}));

export const customers = pgTable("customers", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    /** What the company works for: a client, or a product of its own (a SaaS, an app). Projects, knowledge, files, views and access hang off either the same way. */
    kind: text("kind").notNull().default("client"),
    name: text("name").notNull(),
    notes: text("notes"),
    /**
     * Who may see it and everything filed under it (lib/area-access.ts):
     * 'everyone' in the company, or 'only' the people with a
     * resource_memberships row, the agents and teams in access_json, and
     * owners/admins. Nothing inside it carries its own permissions.
     */
    access: text("access").notNull().default("everyone"),
    /** {agents: [ids], groups: [team thread ids]} that may see it while access is 'only'. */
    accessJson: jsonb("access_json").notNull().default("{}"),
    /** Its "About" text: a Knowledge Base note filed under it (`notes` above is the pre-0.46 copy, no longer read). */
    aboutNoteId: uuid("about_note_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    /** Archived: hidden everywhere until it is restored. */
    deletedAt: timestamp("deleted_at"),
}, (table) => ({
    accessCheck: check("customers_access_check", sql`${table.access} IN ('everyone', 'only')`),
}));

/**
 * What a company organizes its work around, in its own words (Clients, Apps,
 * Services, Locations…). `key` is customers.kind. The built-in 'client' and
 * 'product' need no row: one here only renames them (lib/area-types.ts), and
 * the Clients/Products modules switch them on and off.
 */
export const areaTypes = pgTable("area_types", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    pluralName: text("plural_name").notNull(),
    icon: text("icon"),
    /** What a new item starts with: 'everyone' or 'only' (just its creator and the admins). */
    defaultAccess: text("default_access").notNull().default("everyone"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    archivedAt: timestamp("archived_at"),
}, (table) => ({
    companyKeyUnique: uniqueIndex("area_types_company_key_unique").on(table.companyId, table.key),
}));

export const workflowTemplates = pgTable("workflow_templates", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    name: text("name").notNull(),
    version: text("version").notNull(),
    description: text("description"),
    contractJson: jsonb("contract_json"),
    defaultsJson: jsonb("defaults_json"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

export const playbooks = pgTable("playbooks", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    name: text("name").notNull(),
    description: text("description"),
    requiredSkillsJson: jsonb("required_skills_json").default('[]'),
    instructionsJson: jsonb("instructions_json").default('[]'),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

export const schedules = pgTable("schedules", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    name: text("name").notNull(),
    playbookId: uuid("playbook_id").references(() => playbooks.id, { onDelete: 'set null' }),
    cronExpression: text("cron_expression").notNull(),
    targetProjectId: uuid("target_project_id").references(() => projects.id, { onDelete: 'set null' }),
    targetCustomerId: uuid("target_customer_id").references(() => customers.id, { onDelete: 'set null' }),
    nextRunAt: timestamp("next_run_at"),
    agentPattern: text("agent_pattern"),
    status: text("status").default('active').notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

export const projects = pgTable("projects", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    customerId: uuid("customer_id").references(() => customers.id),
    goal: text("goal").notNull(),
    templateId: uuid("template_id").references(() => workflowTemplates.id),
    leadAgentId: uuid("lead_agent_id").references(() => agents.id, { onDelete: 'set null' }),
    status: text("status").notNull(),
    kpiTargetsJson: jsonb("kpi_targets_json"),
    requireApprovalForDone: boolean("require_approval_for_done").default(false).notNull(),
    requireReviewBeforeDone: boolean("require_review_before_done").default(false).notNull(),
    commentRequiredForReview: boolean("comment_required_for_review").default(false).notNull(),
    blockStatusChangesWithPendingApproval: boolean("block_status_changes_with_pending_approval").default(false).notNull(),
    onlyLeadCanChangeStatus: boolean("only_lead_can_change_status").default(false).notNull(),
    maxActiveAgents: integer("max_active_agents").default(3).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

/**
 * What a project is also about, besides its home (projects.customer_id):
 * filters and context only. Access never reads this table.
 */
export const projectAreas = pgTable("project_areas", {
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: 'cascade' }),
    areaId: uuid("area_id").notNull().references(() => customers.id, { onDelete: 'cascade' }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    pk: primaryKey({ columns: [table.projectId, table.areaId] }),
    areaIdx: index("project_areas_area_idx").on(table.companyId, table.areaId),
}));

export const projectRuns = pgTable("project_runs", {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: 'cascade' }),
    templateId: uuid("template_id").references(() => workflowTemplates.id),
    templateVersion: text("template_version"),
    paramsJson: jsonb("params_json"),
    status: text("status").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

export const projectAgentProfiles = pgTable("project_agent_profiles", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: 'cascade' }),
    roleType: text("role_type").default('worker').notNull(),
    displayName: text("display_name"),
    signature: text("signature"),
    memorySeed: text("memory_seed"),
    resourcePolicyJson: jsonb("resource_policy_json").default('{}').notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

export const agents = pgTable("agents", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    name: text("name").notNull(),
    role: text("role"),
    avatarUrl: text("avatar_url"),
    // Drawn character override for the agent (see src/lib/character/model.ts).
    // Null means "derive a stable look from the agent id". Only kept in the DB
    // so an operator's explicit look survives a reseed of their id.
    avatarAppearance: jsonb("avatar_appearance").$type<import("@/lib/character/model").CharacterAppearance | null>(),
    skillsJson: jsonb("skills_json"),
    memory: text("memory"),
    modelPolicyJson: jsonb("model_policy_json"),
    concurrencyLimit: integer("concurrency_limit").default(1).notNull(),
    provider: text("provider").notNull().default("mcp"),
    deploymentMode: text("deployment_mode").notNull().default("remote"),
    llmProvider: text("llm_provider"),
    llmModel: text("llm_model"), // specific model name (e.g. "deepseek-chat", "gpt-4o")
    containerId: text("container_id"), // Docker container ID backing this agent's Hermes sibling container (Easy Setup)
    containerName: text("container_name"), // Docker container name backing this agent's Hermes sibling container
    llmApiKeyEncrypted: text("llm_api_key_encrypted"), // AES-256-GCM ciphertext, encryptSecretPayload() (src/lib/secrets.ts)
    llmApiKeyVersion: text("llm_api_key_version"), // key-rotation version tag paired with llmApiKeyEncrypted
    doctrineJson: jsonb("doctrine_json").default("{}").$type<Record<string, string>>().notNull(),
    // Machine-managed bookkeeping (e.g. the wake-on-assignment coalescing queue
    // in src/lib/task-wake.ts), separate from doctrine and scope.
    metadataJson: jsonb("metadata_json").default("{}").notNull(),
    // Data-visibility scope: restricts which customers/projects (and everything under
    // them — tasks, artifacts, Knowledge & Rules) this agent can read/write via MCP.
    // mode !== 'restricted' (including the default {}) means fully unrestricted —
    // see src/lib/agent-scope.ts for the enforcement helpers that read this.
    scopeJson: jsonb("scope_json").default("{}").$type<{
        mode?: "all" | "restricted";
        customerIds?: string[];
        projectIds?: string[];
    }>().notNull(),
    // Per-agent action permissions (lib/action-policy.ts); a key left out uses the company default.
    actionPoliciesJson: jsonb("action_policies_json").default("{}").$type<Record<string, string>>().notNull(),
    // Who approves this agent's requests (lib/approval-routing.ts). {} = automatic (org chart).
    approvalSettingsJson: jsonb("approval_settings_json").default("{}").$type<Record<string, unknown>>().notNull(),
    // Production shape: null or 0 = unlimited. Nullable and without a default because 94 of 97
    // agents in production carry NULL; every reader already coerces with `?? 0`.
    monthlyBudgetCents: integer("monthly_budget_cents"), // null or 0 = unlimited
    // bigint: the counter passes 2^31. mode "number" keeps the TS type a number (safe to 2^53).
    monthlyTokenUsage: bigint("monthly_token_usage", { mode: "number" }).default(0).notNull(),
    monthlyCostCents: doublePrecision("monthly_cost_cents").default(0).notNull(), // calculated spend in cents
    lastResetMonth: text("last_reset_month"), // "2026-07" — resets counters when month changes
    budgetStatus: text("budget_status").default("active").notNull(), // active | warning | paused
    /** Budget meter version that paused this agent (null = the meter has not paused it). */
    budgetPausedMeterVersion: integer("budget_paused_meter_version"),
    // A person's pause, kept apart from the budget meter (lib/agent-lifecycle.ts).
    // deactivated is allowed now and driven by the next slice.
    operatingState: text("operating_state").default("active").notNull(), // active | paused | deactivated
    operatingStateChangedAt: timestamp("operating_state_changed_at"),
    operatingStateChangedBy: uuid("operating_state_changed_by").references(() => users.id, { onDelete: 'set null' }),
    operatingStateReason: text("operating_state_reason"),
    status: text("status").notNull().default('offline'),
    lastSeenAt: timestamp("last_seen_at"),
    currentLoad: integer("current_load").default(0).notNull(),
    // Who may use the agent (0.20, lib/agent-access.ts): 'everyone' (the
    // behavior before 0.20), 'people' (the owner plus agent_access) or 'owner'.
    // An 'owner' agent never sees more data than its owner (lib/agent-scope.ts).
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: 'set null' }),
    access: text("access").default("everyone").notNull(),
    // The paired runtime host this agent runs on (0.21, lib/runtime-hosts), and
    // its Hermes profile there. Set by adoption from the host's inventory.
    runtimeHostId: uuid("runtime_host_id").references((): AnyPgColumn => runtimeHosts.id, { onDelete: 'set null' }),
    runtimeProfile: text("runtime_profile"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
}, (table) => ({
    accessCheck: check("agents_access_check", sql`${table.access} IN ('everyone', 'people', 'owner')`),
    operatingStateCheck: check("agents_operating_state_check", sql`${table.operatingState} IN ('active', 'paused', 'deactivated')`),
}));

// ---- LLM Pricing & Usage Tracking ----

export const llmPricing = pgTable("llm_pricing", {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: text("provider").notNull(), // openai, anthropic, google, deepseek, openrouter, grok, copilot
    model: text("model").notNull(),       // e.g. "deepseek-chat", "gpt-4o", "claude-sonnet-4-20250514"
    label: text("label").notNull(),       // human-friendly name
    inputPricePer1k: integer("input_price_per_1k").notNull(),   // cents per 1M input tokens (14 = $0.14/1M)
    outputPricePer1k: integer("output_price_per_1k").notNull(), // cents per 1M output tokens
    // Cents per 1M prompt-cache tokens. Null = no cache tariff configured for this
    // row, so the meter prices cached tokens at the input rate and records that it
    // did (never silently, never as fresh input).
    cacheReadPricePer1k: integer("cache_read_price_per_1k"),
    cacheWritePricePer1k: integer("cache_write_price_per_1k"),
    active: boolean("active").default(true).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
    uniqueIndex("llm_pricing_provider_model_idx").on(t.provider, t.model),
]);

export const tokenUsageLog = pgTable("token_usage_log", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: 'cascade' }),
    model: text("model").notNull(),           // which model was used
    inputTokens: integer("input_tokens").default(0).notNull(),
    outputTokens: integer("output_tokens").default(0).notNull(),
    // Prompt-cache reads are recorded apart from the prompt total in input_tokens,
    // so they are never billed at the fresh-input rate (meter v2, migration 0095).
    cacheReadTokens: integer("cache_read_tokens").default(0).notNull(),
    cacheWriteTokens: integer("cache_write_tokens").default(0).notNull(),
    /** Meter version that produced cost_cents: 1 = cache reads billed as fresh input. */
    meterVersion: integer("meter_version").default(2).notNull(),
    costCents: doublePrecision("cost_cents").default(0).notNull(), // calculated cost in cents
    reportedAt: timestamp("reported_at").defaultNow().notNull(),
}, (t) => [
    index("token_usage_agent_date_idx").on(t.agentId, t.reportedAt),
    index("token_usage_company_date_idx").on(t.companyId, t.reportedAt),
]);

// @ts-expect-error self-referential column referencing the same table causes circular type inference.
export const artifactFolders = pgTable("artifact_folders", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    customerId: uuid("customer_id").references(() => customers.id, { onDelete: 'set null' }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: 'set null' }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: 'set null' }),
    // @ts-expect-error Self-reference for parent folder requires ignoring implicit any.
    parentFolderId: uuid("parent_folder_id").references(() => artifactFolders.id, { onDelete: 'cascade' }),
    name: text("name").notNull(),
    path: text("path").notNull(),
    kind: text("kind").notNull().default("folder"),
    metadataJson: jsonb("metadata_json").default('{}').notNull(),
    createdByType: text("created_by_type").notNull(),
    createdById: uuid("created_by_id").references(() => users.id, { onDelete: 'set null' }),
    // The person a `user_uploads` folder belongs to (lib/artifact-folders.ts
    // ensureUserUploadsFolder); null for every other folder.
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
}, (table) => [
    // One live uploads folder per person per company.
    uniqueIndex("artifact_folders_user_uploads_unique").on(table.companyId, table.ownerUserId)
        .where(sql`${table.kind} = 'user_uploads' AND ${table.deletedAt} IS NULL`),
    // One live shared `uploads` root per company.
    uniqueIndex("artifact_folders_uploads_root_unique").on(table.companyId)
        .where(sql`${table.kind} = 'uploads_root' AND ${table.deletedAt} IS NULL`),
]);

export const runtimeNodes = pgTable("runtime_nodes", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    runtimeId: text("runtime_id").notNull(),
    name: text("name").notNull(),
    hostname: text("hostname"),
    gatewayVersion: text("gateway_version"),
    capabilitiesJson: jsonb("capabilities_json").default('[]').notNull(),
    status: text("status").default('active').notNull(),
    lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
    startedAt: timestamp("started_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
    // 0.9: the agent the registering token is bound to (null for company-wide
    // tokens), so one-runtime-per-agent (duplicateRuntime) and the version
    // badges can find an agent's runtime. Bridge 0.3.x never sends versions.
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: 'set null' }),
    bridgeVersion: text("bridge_version"),
    bridgeProtocol: integer("bridge_protocol"),
    hermesVersion: text("hermes_version"),
    transport: text("transport"), // gateway-ws | …
    deployMode: text("deploy_mode"), // remote | managed
    gatewayTopology: text("gateway_topology"), // standalone | shared | managed
    // Opaque runtime-supplied host id (e.g. sha256 of /etc/machine-id). Only
    // used to find shared gateways on the same machine (D21), never displayed.
    hostFingerprint: text("host_fingerprint"),
});

export const agentSessions = pgTable("agent_sessions", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: 'cascade' }),
    runtimeNodeId: uuid("runtime_node_id").references(() => runtimeNodes.id, { onDelete: 'set null' }),
    openclawSessionId: text("openclaw_session_id").notNull(),
    sessionType: text("session_type").default('main').notNull(),
    channel: text("channel"),
    checkpointJson: jsonb("checkpoint_json"),
    syncStatus: text("sync_status").default('synced').notNull(),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    lastCheckpointAt: timestamp("last_checkpoint_at"),
    lastHeartbeatAt: timestamp("last_heartbeat_at"),
    checkinDeadlineAt: timestamp("checkin_deadline_at"),
    lastWakeAt: timestamp("last_wake_at"),
    wakeAttempts: integer("wake_attempts").default(0).notNull(),
    maxWakeAttempts: integer("max_wake_attempts").default(3).notNull(),
    lifecycleGeneration: integer("lifecycle_generation").default(1).notNull(),
    lastProvisionError: text("last_provision_error"),
    endedAt: timestamp("ended_at"),
    status: text("status").default('starting').notNull(),
    summary: text("summary"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const agentMemorySnapshots = pgTable("agent_memory_snapshots", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: 'cascade' }),
    sessionId: uuid("session_id").references(() => agentSessions.id, { onDelete: 'set null' }),
    content: text("content").notNull(),
    summary: text("summary"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const projectMemory = pgTable("project_memory", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: 'cascade' }),
    content: text("content").notNull(),
    tags: jsonb("tags"),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: 'set null' }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

// --- Pipelines Registry ---
// Agent-first: pipelines are built and executed in the agent's local runtime
// (OpenClaw / Lobster / cron). Emperor is the registry: agents register what
// they run, the system auto-generates the diagram, and runs are reported back.
export const pipelines = pgTable("pipelines", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: 'set null' }),
    customerId: uuid("customer_id").references(() => customers.id, { onDelete: 'set null' }),
    ownerAgentId: uuid("owner_agent_id").references(() => agents.id, { onDelete: 'set null' }),
    name: text("name").notNull(),
    purpose: text("purpose"), // one-sentence "what this does and why" — required before activation
    docMarkdown: text("doc_markdown"), // agent-written explanation — required before activation
    trigger: text("trigger").default('manual').notNull(), // 'cron' | 'event' | 'manual'
    triggerConfig: jsonb("trigger_config").default('{}').notNull(), // { cron: "0 6 * * *" } | { event: "..." }
    stepsJson: jsonb("steps_json").default('[]').notNull(), // [{ name, agentRef?, taskType?, description?, gate? }]
    diagramMermaid: text("diagram_mermaid"), // always regenerated server-side from stepsJson — never hand-written
    contextQuery: text("context_query"), // short query describing what Company Brain context this pipeline needs
    contextResourceIds: jsonb("context_resource_ids").default('[]').notNull(), // explicit Company Brain resource IDs to load
    contextTagFilters: jsonb("context_tag_filters").default('[]').notNull(), // optional normalized tags such as storage/customer/acme
    contextMaxChars: integer("context_max_chars").default(8000).notNull(),
    runtimeRef: text("runtime_ref"), // local workflow id/path in the agent's own runtime
    status: text("status").default('draft').notNull(), // 'draft' | 'active' | 'paused' | 'retired'
    runCount: integer("run_count").default(0).notNull(),
    lastRunAt: timestamp("last_run_at"),
    lastRunStatus: text("last_run_status"),
    // When the next run is due, computed by the server from triggerConfig.cron
    // (lib/pipeline-schedule.ts). For scheduledBy 'emperor' it is also the
    // scheduler's claim token (lib/pipeline-runs.ts runScheduledPipelines).
    nextRunAt: timestamp("next_run_at"),
    // Who fires a cron automation: 'agent' (its own runtime, the behaviour
    // before 0.27) or 'emperor' (the lifecycle monitor starts each run).
    scheduledBy: text("scheduled_by").default('agent').notNull(),
    // Why Emperor paused it (an unreadable schedule, no agent able to run it);
    // cleared when it is turned on again. NULL when a person or agent paused it.
    pausedReason: text("paused_reason"),
    // Fields a person edited in the app (lib/pipeline-operator-edits.ts:
    // schedule, purpose, docMarkdown, steps, context). Agent re-registration
    // and MCP PATCH keep the operator's values for these.
    operatorFields: jsonb("operator_fields").default('[]').notNull(),
    operatorEditedAt: timestamp("operator_edited_at"),
    operatorEditedBy: uuid("operator_edited_by"), // users.id of the last operator edit
    createdByType: text("created_by_type").default('agent').notNull(), // 'agent' | 'human'
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

/**
 * What a date or "for each item" automation already fired for, so a retry, a
 * second server or a restart never starts the same thing twice. The key names
 * the item and the occasion (lib/automation-rules.ts).
 */
export const pipelineFirings = pgTable("pipeline_firings", {
    pipelineId: uuid("pipeline_id").notNull().references(() => pipelines.id, { onDelete: 'cascade' }),
    key: text("key").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({ pk: primaryKey({ columns: [table.pipelineId, table.key] }) }));

export const pipelineRuns = pgTable("pipeline_runs", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    pipelineId: uuid("pipeline_id").notNull().references(() => pipelines.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: 'set null' }),
    status: text("status").default('running').notNull(), // 'running' | 'succeeded' | 'failed' | 'partial' | 'skipped'
    // What started the run: 'manual' (Run now), 'agent' (reported by the agent),
    // 'schedule' (the agent's or Emperor's schedule), 'api'. NULL = before 0.27.
    source: text("source"),
    // Who started it: 'user' | 'agent' with the id; NULL for a schedule or a legacy run.
    triggeredByType: text("triggered_by_type"),
    triggeredById: uuid("triggered_by_id"),
    // The task Emperor handed out for this run (Run now, run_automation, the
    // scheduler). Its done/failed state closes the run (lib/pipeline-runs.ts).
    taskId: uuid("task_id").references((): AnyPgColumn => tasks.id, { onDelete: 'set null' }),
    summary: text("summary"),
    statsJson: jsonb("stats_json").default('{}').notNull(), // { taskIds: [], artifactIds: [], counts: {} }
    contextSourceIds: jsonb("context_source_ids").default('[]').notNull(), // Company Brain source IDs used by this run
    contextSnapshot: jsonb("context_snapshot").default('{}').notNull(), // compact context metadata; not full chain-of-thought
    startedAt: timestamp("started_at").defaultNow().notNull(),
    endedAt: timestamp("ended_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
    index("pipeline_runs_pipeline_status_idx").on(table.pipelineId, table.status),
    index("pipeline_runs_task_idx").on(table.taskId),
]);

export const recurringTaskDefinitions = pgTable("recurring_task_definitions", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: 'cascade' }),
    pipelineId: uuid("pipeline_id").references(() => pipelines.id, { onDelete: 'set null' }),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: 'set null' }),
    name: text("name").notNull(),
    taskType: text("task_type").notNull(),
    cronExpression: text("cron_expression"),
    payloadJson: jsonb("payload_json").default('{}').notNull(),
    priority: integer("priority").default(0).notNull(),
    proofRequired: boolean("proof_required").default(false).notNull(),
    humanApprovalRequired: boolean("human_approval_required").default(false).notNull(),
    proofTypesJson: jsonb("proof_types_json").default('[]').notNull(),
    active: boolean("active").default(true).notNull(),
    lastSpawnedTaskId: uuid("last_spawned_task_id"),
    lastRunAt: timestamp("last_run_at"),
    nextRunAt: timestamp("next_run_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

// Global search: tasks, task_events, thread_messages, scoped_resources,
// artifacts, projects, customers and agents each carry a generated
// `search_vector` tsvector column with a GIN index (migration 0064). They are
// deliberately NOT declared here so select()/returning() never ship them; only
// src/lib/search.ts reads them, by raw SQL.
export const tasks = pgTable("tasks", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: 'cascade' }),
    recurringTaskDefinitionId: uuid("recurring_task_definition_id").references(() => recurringTaskDefinitions.id, { onDelete: 'set null' }),
    taskKind: text("task_kind").default('standard').notNull(),
    taskType: text("task_type").notNull(),
    templateVersion: text("template_version"),
    contractVersion: text("contract_version"),
    state: text("state").notNull().default('inbox'),
    priority: integer("priority").default(0).notNull(),
    processingStartedAt: timestamp("processing_started_at"),
    assignedAgentId: uuid("assigned_agent_id").references(() => agents.id),
    assignedMemberId: uuid("assigned_member_id").references(() => companyMembers.id, { onDelete: 'set null' }),
    leaseOwner: text("lease_owner"),
    // Which session of that agent holds the lease. lease_owner stores the agent,
    // so a second session cannot pass itself off as the holder (case c87002d6).
    leaseSession: text("lease_session"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    retries: integer("retries").default(0).notNull(),
    maxRetries: integer("max_retries").default(3).notNull(),
    slaDueAt: timestamp("sla_due_at"),
    proofRequired: boolean("proof_required").default(false).notNull(),
    humanApprovalRequired: boolean("human_approval_required").default(false).notNull(),
    proofTypesJson: jsonb("proof_types_json"),
    inputJson: jsonb("input_json"),
    outputJson: jsonb("output_json"),
    blockedByTaskIds: jsonb("blocked_by_task_ids").default('[]').notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
}, (table) => [
    check("tasks_single_assignee", sql`${table.assignedAgentId} IS NULL OR ${table.assignedMemberId} IS NULL`),
    index("tasks_assigned_member_idx").on(table.companyId, table.assignedMemberId),
]);

export const approvals = pgTable("approvals", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    // Null for an action-permission ask (lib/action-policy-server.ts), which belongs to no project.
    projectId: uuid("project_id").references(() => projects.id, { onDelete: 'cascade' }),
    requesterAgentId: uuid("requester_agent_id").references(() => agents.id, { onDelete: 'set null' }),
    resolverUserId: uuid("resolver_user_id").references(() => users.id, { onDelete: 'set null' }),
    status: text("status").default('pending').notNull(),
    actionType: text("action_type").default('task_done').notNull(),
    rationale: text("rationale"),
    resolutionNote: text("resolution_note"),
    confidence: integer("confidence").default(0).notNull(),
    metadataJson: jsonb("metadata_json").default('{}').notNull(),
    requestedAt: timestamp("requested_at").defaultNow().notNull(),
    resolvedAt: timestamp("resolved_at"),
    // An approved action-permission ask lets exactly one matching call through; set when it is used.
    consumedAt: timestamp("consumed_at"),
    // The exact caller + action + arguments an action-permission ask covers (lib/action-policy-rules.ts).
    argsHash: text("args_hash"),
    // The chat thread the ask was posted in and its approval card message
    // (lib/approval-card.ts). Null for asks with no requesting agent and for
    // asks made before cards existed: their decision goes to the direct thread.
    threadId: uuid("thread_id").references(() => messageThreads.id, { onDelete: 'set null' }),
    cardMessageId: uuid("card_message_id").references(() => threadMessages.id, { onDelete: 'set null' }),
    // Approval routing (lib/approval-routing.ts, docs/design/approval-routing.md).
    // The approver chain is resolved once when an agent asks; the current step
    // (escalation_level) is mirrored in approver_kind / approver_agent_id /
    // approver_user_ids. A null approver_kind is an ask from before routing:
    // owners/admins are notified and any member with access may decide.
    approverKind: text("approver_kind"), // 'agent' | 'users' | 'admins'
    approverAgentId: uuid("approver_agent_id").references(() => agents.id, { onDelete: 'set null' }),
    approverUserIds: jsonb("approver_user_ids").$type<string[]>(),
    approverChainJson: jsonb("approver_chain_json").$type<import("@/lib/approval-routing").ApproverStep[]>(),
    escalationLevel: integer("escalation_level").default(0).notNull(),
    escalatedAt: timestamp("escalated_at"),
    // The agent that decided (decide_approval); resolver_user_id is the person.
    resolverAgentId: uuid("resolver_agent_id").references(() => agents.id, { onDelete: 'set null' }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
    index("approvals_requester_action_idx").on(table.companyId, table.requesterAgentId, table.actionType),
    // One pending ask per exact call: a repeat waits on the same approval.
    uniqueIndex("approvals_pending_action_ask_unique").on(table.companyId, table.actionType, table.argsHash)
        .where(sql`${table.status} = 'pending' AND ${table.argsHash} IS NOT NULL`),
    // Deleting a thread or its messages (agent deletion) nulls these links: keep that an index lookup.
    index("approvals_thread_idx").on(table.threadId).where(sql`${table.threadId} IS NOT NULL`),
    index("approvals_card_message_idx").on(table.cardMessageId).where(sql`${table.cardMessageId} IS NOT NULL`),
    // An agent's pending asks to decide (list_pending_approvals), and the escalation sweep.
    index("approvals_approver_agent_idx").on(table.companyId, table.approverAgentId, table.status).where(sql`${table.approverAgentId} IS NOT NULL`),
    index("approvals_pending_routed_idx").on(table.requestedAt).where(sql`${table.status} = 'pending' AND ${table.approverKind} IS NOT NULL`),
]);

export const approvalTaskLinks = pgTable("approval_task_links", {
    id: uuid("id").primaryKey().defaultRandom(),
    approvalId: uuid("approval_id").notNull().references(() => approvals.id, { onDelete: 'cascade' }),
    taskId: uuid("task_id").notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const agentMemoryEntries = pgTable("agent_memory_entries", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: 'cascade' }),
    sessionId: uuid("session_id").references(() => agentSessions.id, { onDelete: 'set null' }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: 'set null' }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: 'set null' }),
    kind: text("kind").default('context').notNull(),
    content: text("content").notNull(),
    summary: text("summary"),
    metadataJson: jsonb("metadata_json").default('{}').notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const taskEvents = pgTable("task_events", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    taskId: uuid("task_id").notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    eventType: text("event_type").notNull(),
    payloadJson: jsonb("payload_json"),
    actorType: text("actor_type").notNull(), // agent | human | system
    actorId: uuid("actor_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    // The progress-aware loop guard filters task events by company + created_at
    // and company + actor_id + created_at; without these it falls back to scans.
    companyCreatedIdx: index("task_events_company_created_idx").on(table.companyId, table.createdAt),
    companyActorCreatedIdx: index("task_events_company_actor_created_idx").on(table.companyId, table.actorId, table.createdAt),
    // The cost brake reads one task's events over its window (cost-brake-store.ts taskHistory).
    companyTaskCreatedIdx: index("task_events_company_task_created_idx").on(table.companyId, table.taskId, table.createdAt),
    // Completions only (task_done, or an update / reassignment to done): desk screens'
    // `last` and `today.done` (live-feed.ts COMPLETION_EVENT) and the live feed's transitions.
    completedIdx: index("task_events_completed_idx").on(table.companyId, table.createdAt)
        .where(sql`${table.eventType} = 'task_done' OR (${table.eventType} IN ('task_updated', 'task_reassigned') AND ${table.payloadJson} ->> 'state' = 'done')`),
}));

export const artifacts = pgTable("artifacts", {
      id: uuid("id").primaryKey().defaultRandom(),
      companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
      projectId: uuid("project_id").references(() => projects.id, { onDelete: 'cascade' }),
      taskId: uuid("task_id").references(() => tasks.id, { onDelete: 'cascade' }),
      folderId: uuid("folder_id").references(() => artifactFolders.id, { onDelete: 'set null' }),
      customerId: uuid("customer_id").references(() => customers.id, { onDelete: 'set null' }),
      agentId: uuid("agent_id").references(() => agents.id, { onDelete: 'set null' }),
      path: text("path"),
      title: text("title"),
      kind: text("kind").notNull(),
    artifactClass: text("artifact_class").default("working_file").notNull(),
    importance: text("importance").default("operational").notNull(),
      contentType: text("content_type").notNull(),
      contentText: text("content_text"),
      previewText: text("preview_text"),
      searchText: text("search_text"),
      storageUrl: text("storage_url"),
      storageProvider: text("storage_provider"),
    storageKey: text("storage_key"),
    originalFilename: text("original_filename"),
    sourceKind: text("source_kind"),
    sourceRef: text("source_ref"),
    sha256: text("sha256").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdByType: text("created_by_type").notNull(),
    createdById: uuid("created_by_id"),
    visibility: text("visibility").default('private').notNull(),
    isCanonical: boolean("is_canonical").default(false).notNull(),
    promotedAt: timestamp("promoted_at"),
    metadataJson: jsonb("metadata_json").default('{}').notNull(),
      retentionPolicy: text("retention_policy"),
      updatedAt: timestamp("updated_at").defaultNow().notNull(),
      createdAt: timestamp("created_at").defaultNow().notNull(),
      deletedAt: timestamp("deleted_at"),
  });

/**
 * Optional external mirrors (for example an rclone-managed Google Drive).
 *
 * These tables are deliberately additive and separate from artifacts. A file
 * discovered on a mirror is not an artifact, and therefore is not visible to
 * agents or artifact APIs, until a human explicitly supplies its metadata.
 */
export const storageMirrors = pgTable("storage_mirrors", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    provider: text("provider").notNull().default("rclone"),
    remoteName: text("remote_name").notNull(),
    remoteRoot: text("remote_root").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    mode: text("mode").notNull().default("bidirectional_content"),
    pollIntervalSeconds: integer("poll_interval_seconds").notNull().default(5),
    lastScanAt: timestamp("last_scan_at"),
    lastSuccessAt: timestamp("last_success_at"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
    uniqueIndex("storage_mirrors_company_provider_idx").on(t.companyId, t.provider),
]);

export const storageMirrorEntries = pgTable("storage_mirror_entries", {
    id: uuid("id").primaryKey().defaultRandom(),
    mirrorId: uuid("mirror_id").notNull().references(() => storageMirrors.id, { onDelete: "cascade" }),
    artifactId: uuid("artifact_id").references(() => artifacts.id, { onDelete: "set null" }),
    remoteId: text("remote_id"),
    remotePath: text("remote_path").notNull(),
    entryType: text("entry_type").notNull().default("file"),
    state: text("state").notNull().default("untracked"),
    lastSyncedSha256: text("last_synced_sha256"),
    remoteSizeBytes: integer("remote_size_bytes"),
    remoteModifiedAt: timestamp("remote_modified_at"),
    discoveredAt: timestamp("discovered_at").defaultNow().notNull(),
    ignoredAt: timestamp("ignored_at"),
    lastError: text("last_error"),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
    uniqueIndex("storage_mirror_entries_mirror_path_idx").on(t.mirrorId, t.remotePath),
    index("storage_mirror_entries_artifact_idx").on(t.artifactId),
    index("storage_mirror_entries_state_idx").on(t.mirrorId, t.state),
]);

export const proofs = pgTable("proofs", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    taskId: uuid("task_id").notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    proofType: text("proof_type").notNull(),
    valueJson: jsonb("value_json"),
    artifactIdsJson: jsonb("artifact_ids_json"),
    checksum: text("checksum"),
    validatedAt: timestamp("validated_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

export const scopedResources = pgTable("scoped_resources", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    scopeType: text("scope_type").notNull(),
    scopeId: uuid("scope_id"),
    provider: text("provider").notNull(),
    resourceType: text("resource_type").notNull(),
    name: text("name").notNull(),
    displayName: text("display_name"),
    // Obsidian-style folder path, e.g. "Company/Fundraising". Empty string is
    // the vault root. Folders are implicit: the tree is derived from the
    // distinct paths at read time, so there is no folder table to keep in sync.
    path: text("path").default('').notNull(),
    configText: text("config_text").default('').notNull(),
    secretText: text("secret_text").default('').notNull(),
    status: text("status").default('active').notNull(),
    isShared: boolean("is_shared").default(false).notNull(),
    // How this note reaches an agent. Kept in step with isShared, which other
    // code still reads: isShared === (inject !== 'on_request').
    //   always     — body is pushed into every session (hard budget)
    //   index      — title/summary/id line in the index; body on demand
    //   on_request — only surfaced by explicit search or direct fetch
    // Default on_request (matching is_shared=false) so a pre-lean writer that
    // omits the column cannot silently share a new note during a rolling deploy.
    inject: text("inject").default('on_request').notNull(),
    // One-line description (frontmatter `summary:` or the body's first sentence,
    // ≤140 derived, ≤200 stored). Nullable so pre-migration rows backfill lazily.
    summary: text("summary"),
    ownership: text("ownership").default('managed').notNull(),
    lastUsedAt: timestamp("last_used_at"),
    lastFailureAt: timestamp("last_failure_at"),
    lastFailureReason: text("last_failure_reason"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

export const resourceAccessLogs = pgTable("resource_access_logs", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    resourceId: uuid("resource_id").notNull().references(() => scopedResources.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: 'set null' }),
    sessionId: uuid("session_id").references(() => agentSessions.id, { onDelete: 'set null' }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: 'set null' }),
    action: text("action").default('lease').notNull(),
    status: text("status").default('success').notNull(),
    reason: text("reason"),
    metadataJson: jsonb("metadata_json").default('{}').notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const resourceLinks = pgTable("resource_links", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    sourceResourceId: uuid("source_resource_id").notNull().references(() => scopedResources.id, { onDelete: 'cascade' }),
    targetResourceId: uuid("target_resource_id").references(() => scopedResources.id, { onDelete: 'set null' }),
    linkText: text("link_text").notNull(),
    linkType: text("link_type").default("wikilink").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const resourceTags = pgTable("resource_tags", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    resourceId: uuid("resource_id").notNull().references(() => scopedResources.id, { onDelete: 'cascade' }),
    tag: text("tag").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const resourceVersions = pgTable("resource_versions", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    resourceId: uuid("resource_id").notNull().references(() => scopedResources.id, { onDelete: 'cascade' }),
    configText: text("config_text").default("").notNull(),
    changeSummary: text("change_summary"),
    createdByType: text("created_by_type").default("system").notNull(),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const resourceProposals = pgTable("resource_proposals", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    proposedByAgentId: uuid("proposed_by_agent_id").references(() => agents.id, { onDelete: 'set null' }),
    proposedByUserId: uuid("proposed_by_user_id").references(() => users.id, { onDelete: 'set null' }),
    scopeType: text("scope_type").notNull(),
    scopeId: uuid("scope_id"),
    targetResourceId: uuid("target_resource_id").references(() => scopedResources.id, { onDelete: 'set null' }),
    action: text("action").default("create").notNull(),
    title: text("title").notNull(),
    proposedText: text("proposed_text").default("").notNull(),
    reason: text("reason"),
    evidenceJson: jsonb("evidence_json").default('{}').notNull(),
    status: text("status").default("pending").notNull(),
    resolutionNote: text("resolution_note"),
    reviewedByUserId: uuid("reviewed_by_user_id").references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: timestamp("reviewed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const incidents = pgTable("incidents", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: 'cascade' }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: 'set null' }),
    severity: text("severity").notNull(),
    reasonCode: text("reason_code").notNull(),
    summary: text("summary").notNull(),
    recommendedActionJson: jsonb("recommended_action_json"),
    status: text("status").default('open').notNull(),
    resolvedAt: timestamp("resolved_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

export const tactics = pgTable("tactics", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    name: text("name").notNull(),
    intent: text("intent").notNull(),
    conditionsJson: jsonb("conditions_json"),
    requiredInputsJson: jsonb("required_inputs_json"),
    stepsJson: jsonb("steps_json"),
    successKpisJson: jsonb("success_kpis_json"),
    rollbackRulesJson: jsonb("rollback_rules_json"),
    version: text("version").notNull(),
    status: text("status").default('proposed').notNull(),
    proposedBy: uuid("proposed_by"),
    approvedBy: uuid("approved_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
});

export const auditLog = pgTable("audit_log", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    actorType: text("actor_type").notNull(),
    actorId: uuid("actor_id"),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: uuid("target_id").notNull(),
    payloadJson: jsonb("payload_json"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    // The Activity feed pages newest first per company.
    companyCreatedIdx: index("audit_log_company_created_idx").on(table.companyId, table.createdAt.desc(), table.id.desc()),
}));

export const opsEvents = pgTable("ops_events", {
    id: uuid("id").primaryKey().defaultRandom(),
    level: text("level").notNull(),
    category: text("category").notNull(),
    source: text("source").notNull(),
    message: text("message").notNull(),
    route: text("route"),
    method: text("method"),
    companyId: uuid("company_id"),
    userId: uuid("user_id"),
    metadataJson: jsonb("metadata_json").default('{}').notNull(),
    stack: text("stack"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    // Cost brake shadow decisions (cost-brake-store.ts): the per-episode dedupe
    // lookup and the chatter report's date range. Partial: a small slice of ops_events.
    costBrakeDedupeIdx: index("ops_events_cost_brake_dedupe_idx").on(table.companyId, sql`(${table.metadataJson} ->> 'dedupeKey')`)
        .where(sql`${table.category} = 'cost_brake'`),
    costBrakeCreatedIdx: index("ops_events_cost_brake_created_idx").on(table.companyId, table.createdAt)
        .where(sql`${table.category} = 'cost_brake'`),
}));

export const idempotencyKeys = pgTable("idempotency_keys", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    endpoint: text("endpoint").notNull(),
    requestHash: text("request_hash").notNull(),
    responseSnapshot: jsonb("response_snapshot"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    uniqueRequest: uniqueIndex("idx_idempotency_unique_request").on(table.companyId, table.requestHash),
    // The retention job prunes "older than the TTL" by created_at; without this
    // index the batched delete would scan the whole table on every tick.
    createdAtIdx: index("idempotency_keys_created_at_idx").on(table.createdAt),
}));

export const messageThreads = pgTable("message_threads", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    type: text("type").default('team').notNull(),
    title: text("title"),
    // A group's purpose ('group' threads); shown to members and to agents.
    description: text("description"),
    // A group's icon (an emoji), shown in the sidebar and header.
    icon: text("icon"),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: 'set null' }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: 'set null' }),
    incidentId: uuid("incident_id").references(() => incidents.id, { onDelete: 'set null' }),
    createdByType: text("created_by_type").default('system').notNull(),
    createdById: uuid("created_by_id"),
    // Direct threads only: the agent the thread is with (mirrors its agent
    // participant row) and, in private mode, the one person it belongs to.
    // owner_user_id NULL = the agent's shared thread (the "Operations" thread
    // once the company is private).
    directAgentId: uuid("direct_agent_id").references(() => agents.id, { onDelete: 'set null' }),
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: 'set null' }),
    // A person's private direct thread. Stays true when the owner is deleted
    // (owner_user_id then reads NULL), so an orphaned private thread is never
    // mistaken for the shared/Operations one and never opens up to everyone.
    isPrivate: boolean("is_private").default(false).notNull(),
    // A person's main chat with an agent: the one every caller that does not
    // name a thread resolves to. Their other chats with it are extra chats.
    isMain: boolean("is_main").default(false).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    archivedAt: timestamp("archived_at"),
    // Why it was archived: manual | idle | member_left | agent_sealed (lib/multi-chat.ts).
    archiveReason: text("archive_reason"),
    // When the chat was last restored from the archive: idle auto-archive
    // counts it as activity (lib/idle-chat-archive.ts).
    restoredAt: timestamp("restored_at"),
}, (table) => ({
    companyTypeIdx: index("message_threads_company_type_idx").on(table.companyId, table.type),
    // One live main private chat per (company, person, agent).
    privateMainUnique: uniqueIndex("message_threads_private_main_unique")
        .on(table.companyId, table.ownerUserId, table.directAgentId)
        .where(sql`${table.type} = 'direct' AND ${table.ownerUserId} IS NOT NULL AND ${table.archivedAt} IS NULL AND ${table.isMain}`),
    // A person's open chats with an agent (cap count, chat list).
    privateOwnerAgentIdx: index("message_threads_private_owner_agent_idx")
        .on(table.companyId, table.ownerUserId, table.directAgentId)
        .where(sql`${table.type} = 'direct' AND ${table.ownerUserId} IS NOT NULL AND ${table.archivedAt} IS NULL`),
}));

export const threadParticipants = pgTable("thread_participants", {
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id").notNull().references(() => messageThreads.id, { onDelete: 'cascade' }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    participantType: text("participant_type").notNull(),
    participantId: uuid("participant_id"),
    participantRef: text("participant_ref"),
    role: text("role").default('member').notNull(),
    lastReadAt: timestamp("last_read_at"),
    typingUntil: timestamp("typing_until"),
    // Free-text detail shown alongside the typing indicator while typingUntil
    // is in the future — e.g. "working (42s)" instead of a bare "typing…".
    // Bridge-supplied activity: elapsed-time telemetry, the current tool call,
    // or — when the runtime exposes it (Hermes via its session store or ACP) —
    // a condensed line of the model's real reasoning, prefixed "thinking:".
    // Truncated to 200 chars and cleared when typing stops: an ephemeral status
    // line, never durable transcript history.
    currentActivity: text("current_activity"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const threadMessages = pgTable("thread_messages", {
    clientMessageId: uuid("client_message_id"),
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id").notNull().references(() => messageThreads.id, { onDelete: 'cascade' }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    senderType: text("sender_type").notNull(),
    senderId: text("sender_id"),
    targetAgentId: uuid("target_agent_id").references(() => agents.id, { onDelete: 'set null' }),
    text: text("text").notNull(),
    metadataJson: jsonb("metadata_json").default('{}').notNull(),
    deliveryState: text("delivery_state").default('delivered').notNull(),
    platformMessageId: text("platform_message_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    clientMessageIdx: uniqueIndex("thread_messages_client_message_idx").on(table.companyId, table.senderId, table.clientMessageId),
    // The MCP message-sync long-poll filters by company + created_at and by
    // company + sender_type + created_at; without these it falls back to scans.
    companyCreatedIdx: index("thread_messages_company_created_idx").on(table.companyId, table.createdAt),
    companySenderCreatedIdx: index("thread_messages_company_sender_created_idx").on(table.companyId, table.senderType, table.createdAt),
    // "Was this file attached to a message the agent can read?" (lib/artifact-visibility.ts).
    attachmentsIdx: index("thread_messages_attachments_idx").using("gin", sql`(${table.metadataJson} -> 'attachments') jsonb_path_ops`),
}));

// Work an external platform sent to one agent ("send task to agent" buttons).
// Each request lands in the agent's direct chat as a system message from the
// named source and is tracked as a task; the platform polls it or receives
// status callbacks. The idempotency key stops a double click creating twice.
export const agentRequests = pgTable("agent_requests", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    tokenId: uuid("token_id").references(() => companyTokens.id, { onDelete: 'set null' }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: 'set null' }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: 'set null' }),
    threadId: uuid("thread_id").references(() => messageThreads.id, { onDelete: 'set null' }),
    messageId: uuid("message_id").references(() => threadMessages.id, { onDelete: 'set null' }),
    source: text("source").notNull(),
    requestedBy: text("requested_by"),
    externalRef: text("external_ref"),
    idempotencyKey: text("idempotency_key"),
    prompt: text("prompt").notNull(),
    // Last status delivered to the callback, and delivery bookkeeping.
    notifiedStatus: text("notified_status"),
    callbackAttempts: integer("callback_attempts").default(0).notNull(),
    callbackLastError: text("callback_last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
    companyCreatedIdx: index("agent_requests_company_created_idx").on(table.companyId, table.createdAt),
    idempotencyUnique: uniqueIndex("agent_requests_idempotency_unique").on(table.companyId, table.source, table.idempotencyKey).where(sql`${table.idempotencyKey} IS NOT NULL`),
}));

// Durable transcript of the model's own reasoning for ONE agent message.
//
// This is deliberately its own table rather than a column on `thread_messages`.
// `/api/chat` selects whole message rows on a polling loop, so a reasoning
// column there would ship the full raw thinking of every message in the page to
// every open browser on every poll — kilobytes per message, repeatedly, for a
// panel that is collapsed by default. Keeping it in a side table means the
// message list payload never changes and reasoning is fetched only on demand.
// NEVER join this into a message-list query.
//
// Privacy: reasoning is raw model output. It quotes the user verbatim and can
// carry file paths, command output or credentials that passed through context,
// so writing it is opt-in per runtime (`EMPEROR_CLAW_REASONING_HISTORY=on` in
// the bridge) and never the default. Rows are company-scoped and cascade with
// both the message and the company so deleting either really removes them.
export const threadMessageReasoning = pgTable("thread_message_reasoning", {
    id: uuid("id").primaryKey().defaultRandom(),
    // Unique: one reasoning record per message. A turn writes once, at the end,
    // and a retry must overwrite rather than accumulate duplicate transcripts.
    messageId: uuid("message_id").notNull().unique().references(() => threadMessages.id, { onDelete: 'cascade' }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    reasoning: text("reasoning").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    // Retention/erasure work is "everything for this company older than X".
    // Without this index that sweep is a full scan of the largest text table.
    companyCreatedIdx: index("thread_message_reasoning_company_created_idx").on(table.companyId, table.createdAt),
}));

export const chatMessages = pgTable("chat_messages", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    threadId: text("thread_id"),
    senderType: text("sender_type").notNull(), // 'human' | 'agent'
    fromUserId: text("from_user_id"),
    text: text("text").notNull(),
    platformMessageId: text("platform_message_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const actionRuns = pgTable("action_runs", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: 'set null' }),
    sessionId: uuid("session_id").references(() => agentSessions.id, { onDelete: 'set null' }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: 'set null' }),
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: 'set null' }),
    kind: text("kind").default('task_execution').notNull(),
    status: text("status").default('running').notNull(),
    summary: text("summary"),
    metadataJson: jsonb("metadata_json").default('{}').notNull(),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    endedAt: timestamp("ended_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const actionSteps = pgTable("action_steps", {
    id: uuid("id").primaryKey().defaultRandom(),
    actionRunId: uuid("action_run_id").notNull().references(() => actionRuns.id, { onDelete: 'cascade' }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    stepType: text("step_type").default('tool').notNull(),
    toolName: text("tool_name"),
    status: text("status").default('running').notNull(),
    target: text("target"),
    inputSummaryJson: jsonb("input_summary_json").default('{}').notNull(),
    outputSummaryJson: jsonb("output_summary_json").default('{}').notNull(),
    errorText: text("error_text"),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    endedAt: timestamp("ended_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const agentIntegrations = pgTable("agent_integrations", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: 'cascade' }),
    provider: text("provider").notNull(), // e.g., 'email_smtp', 'email_imap', 'github'
    name: text("name").notNull(), // Optional display name ("Support Inbox")
    ownership: text("ownership").default('managed').notNull(),
    configJson: jsonb("config_json").default('{}'), // Non-secrets: { host, port, username }
    secretJson: jsonb("secret_json").default('{}'), // Secrets: { password, apiKey }
    status: text("status").default('active').notNull(),
    lastUsedAt: timestamp("last_used_at"),
    lastFailureAt: timestamp("last_failure_at"),
    lastFailureReason: text("last_failure_reason"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const integrationSecretVersions = pgTable("integration_secret_versions", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    integrationId: uuid("integration_id").notNull().references(() => agentIntegrations.id, { onDelete: 'cascade' }),
    version: integer("version").default(1).notNull(),
    encryptedSecret: text("encrypted_secret").notNull(),
    keyVersion: text("key_version").default('v1').notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    revokedAt: timestamp("revoked_at"),
});

// Environment variables owned by one agent (lib/agent-secrets.ts). The value is
// AES-256-GCM ciphertext; the runtime bridge writes the decrypted values into
// the agent's Hermes profile `.env`. A name is live once per agent: the partial
// unique index lets a soft-deleted name be created again.
export const agentSecrets = pgTable("agent_secrets", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: 'cascade' }),
    name: text("name").notNull(),
    valueEncrypted: text("value_encrypted").notNull(),
    keyVersion: text("key_version").default('v1').notNull(),
    version: integer("version").default(1).notNull(),
    exposeToTools: boolean("expose_to_tools").default(false).notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
}, (table) => [
    uniqueIndex("agent_secrets_agent_name_live_idx").on(table.agentId, table.name).where(sql`${table.deletedAt} IS NULL`),
]);

export const credentialAccessLogs = pgTable("credential_access_logs", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    integrationId: uuid("integration_id").notNull().references(() => agentIntegrations.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: 'set null' }),
    sessionId: uuid("session_id").references(() => agentSessions.id, { onDelete: 'set null' }),
    action: text("action").default('lease').notNull(),
    status: text("status").default('success').notNull(),
    reason: text("reason"),
    metadataJson: jsonb("metadata_json").default('{}').notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

// --- Team RBAC Tables ---

export const invitations = pgTable("invitations", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull()
        .references(() => companies.id, { onDelete: "cascade" }),
    createdByUserId: uuid("created_by_user_id").notNull()
        .references(() => users.id),
    email: text("email").notNull(),
    tokenHash: text("token_hash").notNull(),
    role: text("role").notNull(), // 'admin' | 'member' | 'viewer'
    // Invite to one client or project (0.20): accepting makes the person a
    // restricted member with a single resource_memberships row.
    resourceType: text("resource_type"), // 'customer' | 'project'
    resourceId: uuid("resource_id"),
    resourceRole: text("resource_role"), // 'admin' | 'editor' | 'viewer'
    maxUses: integer("max_uses").default(1).notNull(),
    useCount: integer("use_count").default(0).notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
}, (table) => ({
    tokenHashIdx: uniqueIndex("invitations_token_hash_idx").on(table.tokenHash),
    emailCompanyIdx: index("invitations_email_company_idx")
        .on(table.email, table.companyId),
}));

export const instanceSettings = pgTable("instance_settings", {
    key: text("key").primaryKey(),
    value: jsonb("value").notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ─── Notifications ─────────────────────────────────────────────────────────
// What a person needs to know without watching the app: a mention, a decision
// an agent is waiting on, an approval, a task assigned to them, a serious
// incident, or a message an agent could not process. Always in-app; email and
// a company webhook are opt-in channels (lib/notifications.ts).
export const notifications = pgTable("notifications", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    link: text("link"),
    sourceType: text("source_type"),
    sourceId: text("source_id"),
    // One notification per (user, dedupe key): repeats inside a window collapse.
    dedupeKey: text("dedupe_key"),
    readAt: timestamp("read_at"),
    emailedAt: timestamp("emailed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    userCreatedIdx: index("notifications_user_created_idx").on(table.companyId, table.userId, table.createdAt),
    userDedupeUnique: uniqueIndex("notifications_user_dedupe_unique").on(table.userId, table.dedupeKey),
}));

// Per-person channel choices. No row = defaults (every kind by email when SMTP is configured).
export const notificationPreferences = pgTable("notification_preferences", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    emailKinds: jsonb("email_kinds").$type<string[]>().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
    companyUserUnique: uniqueIndex("notification_preferences_company_user_unique").on(table.companyId, table.userId),
}));

// Per-person read/archive state for the derived inbox (src/lib/inbox-state.ts).
// Inbox items are computed, not stored: item_key is the entry id (agent:<id>,
// approval:<id>...). Each flag holds the fingerprint of the item as it was when
// the person acted, so an item that changes (an agent going offline again)
// comes back unread and unarchived.
export const inboxItemState = pgTable("inbox_item_state", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    itemKey: text("item_key").notNull(),
    readAt: timestamp("read_at"),
    readFingerprint: text("read_fingerprint"),
    archivedAt: timestamp("archived_at"),
    archivedFingerprint: text("archived_fingerprint"),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
    companyUserItemUnique: uniqueIndex("inbox_item_state_company_user_item_unique").on(table.companyId, table.userId, table.itemKey),
}));

// One outgoing webhook per company (Slack, Discord, or generic JSON). The URL
// is a credential (it lets anyone post to the channel), so it is stored
// encrypted with EMPEROR_CLAW_MASTER_KEY and never sent back to the browser.
export const companyNotificationWebhooks = pgTable("company_notification_webhooks", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().unique().references(() => companies.id, { onDelete: 'cascade' }),
    encryptedUrl: text("encrypted_url").notNull(),
    urlHint: text("url_hint").notNull(),
    format: text("format").notNull(),
    kinds: jsonb("kinds").$type<string[]>().notNull(),
    enabled: boolean("enabled").default(true).notNull(),
    lastDeliveryAt: timestamp("last_delivery_at"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ─── Persistent objectives (Emperor-owned scheduled followups) ──────────────
// One agent, one objective. A background sweep posts a normal private prompt to
// the owning agent's direct thread on a fixed cadence, up to a finite budget.
// The agent reports status back through an authenticated tool/API bound to its
// own token; ownership is enforced by the (company, agent) pair. This replaces
// the Hermes-native goal engine as the default so every provider can run
// objectives with ordinary messages. Old runtime goal records (threadMessages
// carrying `runtimeGoalRequest`) remain readable by the legacy bridge routes.
export const agentObjectives = pgTable("agent_objectives", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: 'cascade' }),
    // The human who started it (null once that user is deleted).
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: 'set null' }),
    // The direct conversation the objective was started in. Followup prompts and
    // status replies stay here, so the human never loses the thread.
    threadId: uuid("thread_id").references(() => messageThreads.id, { onDelete: 'set null' }),
    objective: text("objective").notNull(),
    // Minutes between followup prompts. Bounded by the service.
    cadenceMinutes: integer("cadence_minutes").notNull().default(60),
    // Lifetime followup budget. Bounded by the service.
    maxFollowups: integer("max_followups").notNull().default(20),
    followupCount: integer("followup_count").notNull().default(0),
    // active | paused | blocked | completed | cancelled
    status: text("status").notNull().default('active'),
    blockerReason: text("blocker_reason"),
    completionSummary: text("completion_summary"),
    lastPromptAt: timestamp("last_prompt_at"),
    lastReportedAt: timestamp("last_reported_at"),
    nextRunAt: timestamp("next_run_at"),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    completedAt: timestamp("completed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    deletedAt: timestamp("deleted_at"),
}, (table) => ({
    // The sweep is "active objectives whose nextRunAt has passed".
    dueIdx: index("agent_objectives_due_idx").on(table.companyId, table.status, table.nextRunAt),
    // The UI/runtime read is "this agent's live objective".
    agentIdx: index("agent_objectives_agent_idx").on(table.agentId, table.status),
}));

// ─── Run ledger (PR 2) ──────────────────────────────────────────────────────
// One row per agent turn, written by the runtime that ran it. The id is
// generated by the runtime so a start/finish pair is idempotent and retry-safe.
// Detail rows never hold message text or reasoning; the retention job prunes
// them after EMPEROR_RUN_RETENTION_DAYS (default 30) once their day is rolled up.
export const agentRuns = pgTable("agent_runs", {
    id: uuid("id").primaryKey(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: 'set null' }),
    runtimeId: text("runtime_id"), // bridge RUNTIME_ID — also exposes duplicate runtimes
    runtimeKind: text("runtime_kind"), // hermes | codex | openclaw | other
    bridgeVersion: text("bridge_version"),
    triggerKind: text("trigger_kind").default('other').notNull(), // message | task | objective | other
    triggerMessageId: uuid("trigger_message_id"),
    threadId: uuid("thread_id"),
    taskId: uuid("task_id"),
    replyMessageId: uuid("reply_message_id"),
    status: text("status").default('running').notNull(), // running | succeeded | failed | timeout | cancelled | blocked | lost
    startedAt: timestamp("started_at").defaultNow().notNull(),
    endedAt: timestamp("ended_at"),
    durationMs: integer("duration_ms"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costCents: integer("cost_cents"),
    toolCalls: integer("tool_calls"),
    error: text("error"), // truncated to 500 chars, redacted with the live-feed redactor
    // 0.9 run usage (run-usage: 2). Not rolled up into agent_run_daily yet.
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    reasoningTokens: integer("reasoning_tokens"),
    apiCalls: integer("api_calls"),
    model: text("model"),
    provider: text("provider"),
    exitReason: text("exit_reason"), // receipt turn_exit_reason, ≤ 120 chars
    queueMs: integer("queue_ms"),
    firstTokenMs: integer("first_token_ms"),
    compactions: integer("compactions"),
    // Run events dropped by the per-run cap (server) plus the bridge spool cap.
    eventsDropped: integer("events_dropped"),
}, (table) => ({
    // The Agent → Runs tab and the per-agent rollup read newest-first per agent.
    agentStartedIdx: index("agent_runs_company_agent_started_idx").on(table.companyId, table.agentId, table.startedAt.desc()),
    // The delivery inspector pulls the runs a message triggered.
    triggerMessageIdx: index("agent_runs_trigger_message_idx").on(table.triggerMessageId),
    // The lost-run closer only ever touches still-running rows.
    runningIdx: index("agent_runs_running_idx").on(table.status).where(sql`${table.status} = 'running'`),
    // Chat reads a thread's live and recent runs (liveRuns).
    threadStartedIdx: index("agent_runs_thread_started_idx").on(table.threadId, table.startedAt.desc()),
    // The Costs page reads a company's runs over a date range, across agents.
    companyStartedIdx: index("agent_runs_company_started_idx").on(table.companyId, table.startedAt),
    // The cost brake reads a task's a2a runs over its window (cost-brake-store.ts task scope).
    companyTaskStartedIdx: index("agent_runs_company_task_started_idx").on(table.companyId, table.taskId, table.startedAt),
}));

// ─── Run events (0.9) ───────────────────────────────────────────────────────
// Live steps of one run (tool start/end, reasoning lines, usage, compaction),
// streamed by the runtime in batches. The id is client-generated and (run_id,
// seq) is unique, so a replayed batch is deduplicated. Summaries and data are
// redacted and capped; raw tool args and results are never stored. The
// retention job prunes rows after EMPEROR_RUN_EVENT_RETENTION_DAYS (default 7).
export const agentRunEvents = pgTable("agent_run_events", {
    id: uuid("id").primaryKey(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    runId: uuid("run_id").notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: 'set null' }),
    threadId: uuid("thread_id"),
    seq: integer("seq").notNull(), // bridge-assigned, monotonic per run
    ts: timestamp("ts").notNull(), // event time on the runtime host (clamped)
    kind: text("kind").notNull(), // see RUN_EVENT_KINDS in src/lib/run-events.ts
    toolName: text("tool_name"),
    toolCallId: text("tool_call_id"),
    status: text("status"), // ok | error | running | interrupted
    durationMs: integer("duration_ms"),
    summary: text("summary"), // ≤ 500 chars, redacted
    data: jsonb("data"), // ≤ 2 KiB serialized, redacted
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    runSeqUnique: uniqueIndex("agent_run_events_run_seq_uq").on(table.runId, table.seq),
    // The retention job prunes by created_at.
    companyCreatedIdx: index("agent_run_events_company_created_idx").on(table.companyId, table.createdAt),
    // The retention delete is company-agnostic: WHERE created_at < cutoff.
    createdIdx: index("agent_run_events_created_idx").on(table.createdAt),
    // ON DELETE SET NULL from agents scans by agent_id.
    agentIdx: index("agent_run_events_agent_idx").on(table.agentId),
}));

// Delivery verdicts that matter (14-day TTL). One row per (message, agent) only
// when interesting: addressed, or mentioned/targeted/paired but not addressed.
// `self` and plain `not_addressed` are never stored. The sync route upserts the
// latest verdict so a re-decision overwrites the previous one.
export const messageRoutes = pgTable("message_routes", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    messageId: uuid("message_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    addressed: boolean("addressed").notNull(),
    routeReason: text("route_reason").notNull(),
    agentStreak: integer("agent_streak").default(0).notNull(),
    maxTurns: integer("max_turns").default(0).notNull(),
    decidedAt: timestamp("decided_at").defaultNow().notNull(),
}, (table) => ({
    // Upsert target, and the index the delivery inspector reads by message.
    messageAgentUnique: uniqueIndex("message_routes_message_agent_unique").on(table.messageId, table.agentId),
    // The retention job prunes by decided_at; keep the batched delete indexed.
    decidedAtIdx: index("message_routes_decided_at_idx").on(table.decidedAt),
}));

// Per-agent daily rollups (kept 400 days). The retention job upserts one row per
// (company, agent, complete UTC day) so the detail rows can be pruned safely.
export const agentRunDaily = pgTable("agent_run_daily", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: 'cascade' }),
    day: date("day").notNull(),
    runs: integer("runs").default(0).notNull(),
    succeeded: integer("succeeded").default(0).notNull(),
    failed: integer("failed").default(0).notNull(),
    timeout: integer("timeout").default(0).notNull(),
    lost: integer("lost").default(0).notNull(),
    p50Ms: integer("p50_ms"),
    p95Ms: integer("p95_ms"),
    inputTokens: integer("input_tokens").default(0).notNull(),
    outputTokens: integer("output_tokens").default(0).notNull(),
    costCents: integer("cost_cents").default(0).notNull(),
    toolCalls: integer("tool_calls").default(0).notNull(),
}, (table) => ({
    companyAgentDayUnique: uniqueIndex("agent_run_daily_company_agent_day_unique").on(table.companyId, table.agentId, table.day),
    // The retention job prunes by day.
    dayIdx: index("agent_run_daily_day_idx").on(table.day),
}));

// Views: dashboards an agent builds and keeps up to date (roadmap 0.15).
// `spec_json` is the layout (a grid of typed panels, validated by
// lib/view-spec.ts); the values live in view_panel_data, one row per panel, so
// update_panel never rewrites the layout. Scope follows knowledge notes:
// company, customer or project.
export const views = pgTable("views", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    title: text("title").notNull(),
    description: text("description"),
    scopeType: text("scope_type").default('company').notNull(),
    scopeId: uuid("scope_id"),
    specJson: jsonb("spec_json").default('{"panels":[]}').notNull(),
    // The current layout version; every layout or title change adds a view_versions row.
    version: integer("version").default(1).notNull(),
    createdByType: text("created_by_type").notNull(),
    createdById: uuid("created_by_id"),
    updatedByType: text("updated_by_type").notNull(),
    updatedById: uuid("updated_by_id"),
    // Deprecated (0.19): pins are per person now (view_pins). Migration 0071
    // copied every pin to the people who could see it; nothing reads this
    // column any more. Drop it in a later release.
    pinnedToHome: boolean("pinned_to_home").default(false).notNull(),
    // The person the view is for (whoever asked for it). NULL for views built
    // before 0.19 and for views an agent started on its own.
    ownerUserId: uuid("owner_user_id").references(() => users.id, { onDelete: 'set null' }),
    // The agent that keeps the view up to date (lib/view-access.ts
    // maintainerAgentId): it reads and writes the view whatever its
    // visibility. Set to the building agent at creation; only a person (the
    // view's owner or an owner/admin) changes or clears it afterwards. Kept
    // apart from created_by so maintenance is explicit. NULL = no agent.
    maintainerAgentId: uuid("maintainer_agent_id").references(() => agents.id, { onDelete: 'set null' }),
    // Who sees it, inside the scope (lib/view-access.ts): 'private' = the owner
    // (and the maintaining agent), 'shared' = the owner plus view_shares,
    // 'scope' = everyone who can see the scope (the pre-0.19 behavior).
    visibility: text("visibility").default('scope').notNull(),
    // How often the maintainer means to refresh the values; drives the
    // "Overdue" warning. NULL = no promise, no warning.
    refreshEveryMinutes: integer("refresh_every_minutes"),
    archivedAt: timestamp("archived_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
    companyUpdatedIdx: index("views_company_updated_idx").on(table.companyId, table.updatedAt.desc()),
    scopeTypeCheck: check("views_scope_type_check", sql`${table.scopeType} IN ('company', 'customer', 'project')`),
    visibilityCheck: check("views_visibility_check", sql`${table.visibility} IN ('private', 'shared', 'scope')`),
}));

// The people a 'shared' view is shared with (besides its owner). Scope stays
// the ceiling: a share never shows a view to someone outside its scope.
export const viewShares = pgTable("view_shares", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    viewId: uuid("view_id").notNull().references(() => views.id, { onDelete: 'cascade' }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    viewUserUnique: uniqueIndex("view_shares_view_user_unique").on(table.viewId, table.userId),
    companyUserIdx: index("view_shares_company_user_idx").on(table.companyId, table.userId),
}));

// A person's Home pins (replaces the company-wide views.pinned_to_home).
export const viewPins = pgTable("view_pins", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    viewId: uuid("view_id").notNull().references(() => views.id, { onDelete: 'cascade' }),
    position: integer("position").default(0).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    userViewUnique: uniqueIndex("view_pins_user_view_unique").on(table.userId, table.viewId),
    companyUserIdx: index("view_pins_company_user_idx").on(table.companyId, table.userId, table.position),
}));

export const viewVersions = pgTable("view_versions", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    viewId: uuid("view_id").notNull().references(() => views.id, { onDelete: 'cascade' }),
    version: integer("version").notNull(),
    title: text("title").notNull(),
    specJson: jsonb("spec_json").notNull(),
    authorType: text("author_type").notNull(),
    authorId: uuid("author_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    viewVersionUnique: uniqueIndex("view_versions_view_version_unique").on(table.viewId, table.version),
}));

export const viewPanelData = pgTable("view_panel_data", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    viewId: uuid("view_id").notNull().references(() => views.id, { onDelete: 'cascade' }),
    panelId: text("panel_id").notNull(),
    dataJson: jsonb("data_json").notNull(),
    updatedByType: text("updated_by_type").notNull(),
    updatedById: uuid("updated_by_id"),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
    viewPanelUnique: uniqueIndex("view_panel_data_view_panel_unique").on(table.viewId, table.panelId),
}));

// Access per client and project (0.20, lib/resource-roles.ts). A row gives one
// person a role on one customer or project: it can ELEVATE their company role
// inside that resource (company viewer + 'editor' on a project = can edit
// there) and is the allow-list of a restricted member (company_members
// .scope_json mode 'restricted'): they see only the customers and projects
// they hold a row for. Never touches company-wide permissions.
export const resourceMemberships = pgTable("resource_memberships", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    resourceType: text("resource_type").notNull(), // 'customer' | 'project'
    resourceId: uuid("resource_id").notNull(),
    role: text("role").notNull(), // 'admin' | 'editor' | 'viewer'
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    memberResourceUnique: uniqueIndex("resource_memberships_member_resource_unique").on(table.companyId, table.userId, table.resourceType, table.resourceId),
    resourceIdx: index("resource_memberships_resource_idx").on(table.companyId, table.resourceType, table.resourceId),
    resourceTypeCheck: check("resource_memberships_resource_type_check", sql`${table.resourceType} IN ('customer', 'project')`),
    roleCheck: check("resource_memberships_role_check", sql`${table.role} IN ('admin', 'editor', 'viewer')`),
}));

// The people who may use an agent whose access is 'people' (besides its
// owner), lib/agent-access.ts. Mirrors view_shares.
export const agentAccess = pgTable("agent_access", {
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: 'cascade' }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    pk: primaryKey({ columns: [table.agentId, table.userId] }),
    companyUserIdx: index("agent_access_company_user_idx").on(table.companyId, table.userId),
}));

// ---- Runtime hosts (0.21, lib/runtime-hosts) ----
// A machine running Hermes agents, paired once with a short code; its daemon
// (emperor-hermes-hostd) keeps a socket to /api/hosts/ws and runs allowlisted
// jobs. The host token is not a company token: only its sha256 lives here, so
// it can never authenticate an MCP route.

export const RUNTIME_HOST_COMMANDS = [
    "provision_agent", "update_runtime", "restart_agent", "stop_agent", "start_agent", "remove_agent", "rotate_agent_token", "refresh_inventory", "disconnect",
] as const;
export const RUNTIME_HOST_JOB_STATUSES = ["queued", "sent", "running", "succeeded", "failed", "timed_out", "canceled", "lost"] as const;

export const runtimeHosts = pgTable("runtime_hosts", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    name: text("name").notNull(),
    hostname: text("hostname"),
    // sha256 of /etc/machine-id (emperor_bridge.config.host_fingerprint); the
    // key that joins this host to the runtime_nodes its bridges register.
    hostFingerprint: text("host_fingerprint").notNull(),
    os: text("os"),
    arch: text("arch"),
    tokenHash: text("token_hash").notNull(),
    status: text("status").default("offline").notNull(),
    protocol: integer("protocol"),
    hostdVersion: text("hostd_version"),
    installerVersion: text("installer_version"),
    bridgeVersion: text("bridge_version"),
    hermesVersion: text("hermes_version"),
    inventoryJson: jsonb("inventory_json").default("{}").notNull(),
    lastSeenAt: timestamp("last_seen_at"),
    // When the current socket connected; a closing socket only marks the host
    // offline while it is still the current one.
    connectedAt: timestamp("connected_at"),
    // Why it is offline when known: disconnected (socket closed), silent (no
    // heartbeat for 90 s). Revoked hosts say so in status.
    offlineReason: text("offline_reason"),
    // Set when connections of this host keep replacing each other: two
    // daemons (two machines?) use the same host token.
    duplicateDaemonAt: timestamp("duplicate_daemon_at"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    revokedAt: timestamp("revoked_at"),
}, (table) => ({
    tokenHashUnique: uniqueIndex("runtime_hosts_token_hash_unique").on(table.tokenHash),
    fingerprintUnique: uniqueIndex("runtime_hosts_company_fingerprint_unique").on(table.companyId, table.hostFingerprint).where(sql`${table.revokedAt} IS NULL`),
    statusCheck: check("runtime_hosts_status_check", sql`${table.status} IN ('online', 'offline', 'revoked')`),
}));

export const runtimeHostPairings = pgTable("runtime_host_pairings", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    codeHash: text("code_hash").notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: 'set null' }),
    expiresAt: timestamp("expires_at").notNull(),
    usedAt: timestamp("used_at"),
    hostId: uuid("host_id").references(() => runtimeHosts.id, { onDelete: 'set null' }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    codeHashUnique: uniqueIndex("runtime_host_pairings_code_hash_unique").on(table.codeHash),
}));

export const runtimeHostJobs = pgTable("runtime_host_jobs", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    hostId: uuid("host_id").notNull().references(() => runtimeHosts.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: 'set null' }),
    batchId: uuid("batch_id"),
    command: text("command").notNull(),
    // Validated, allowlisted arguments; never a token or key.
    argsJson: jsonb("args_json").default("{}").notNull(),
    status: text("status").default("queued").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    idempotencyKey: text("idempotency_key"),
    // A token minted for this job at dispatch (later commands); only its hash.
    mintedTokenHash: text("minted_token_hash"),
    requestedByUserId: uuid("requested_by_user_id").references(() => users.id, { onDelete: 'set null' }),
    resultJson: jsonb("result_json"),
    error: text("error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    sentAt: timestamp("sent_at"),
    startedAt: timestamp("started_at"),
    finishedAt: timestamp("finished_at"),
    deadlineAt: timestamp("deadline_at"),
    // More progress lines than the server keeps per job arrived; the rest were dropped.
    progressTruncated: boolean("progress_truncated").default(false).notNull(),
}, (table) => ({
    commandCheck: check("runtime_host_jobs_command_check", sql`${table.command} IN ('provision_agent', 'update_runtime', 'restart_agent', 'stop_agent', 'start_agent', 'remove_agent', 'rotate_agent_token', 'refresh_inventory', 'disconnect')`),
    statusCheck: check("runtime_host_jobs_status_check", sql`${table.status} IN ('queued', 'sent', 'running', 'succeeded', 'failed', 'timed_out', 'canceled', 'lost')`),
    idempotencyUnique: uniqueIndex("runtime_host_jobs_idempotency_unique").on(table.companyId, table.idempotencyKey).where(sql`${table.idempotencyKey} IS NOT NULL`),
    hostStatusIdx: index("runtime_host_jobs_host_status_idx").on(table.hostId, table.status, table.createdAt),
    agentIdx: index("runtime_host_jobs_agent_idx").on(table.agentId, table.createdAt),
}));

export const runtimeHostJobEvents = pgTable("runtime_host_job_events", {
    id: uuid("id").primaryKey().defaultRandom(),
    jobId: uuid("job_id").notNull().references(() => runtimeHostJobs.id, { onDelete: 'cascade' }),
    seq: integer("seq").notNull(),
    at: timestamp("at").defaultNow().notNull(),
    step: text("step"),
    line: text("line"),
}, (table) => ({
    jobSeqUnique: uniqueIndex("runtime_host_job_events_job_seq_unique").on(table.jobId, table.seq),
}));

// Bounded latest partial response, not an append-only token log.
export const chatResponsePreviews = pgTable("chat_response_previews", {
    responseId: uuid("response_id").primaryKey(),
    runId: uuid("run_id").notNull().references(() => agentRuns.id, { onDelete: 'cascade' }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    threadId: uuid("thread_id").notNull().references(() => messageThreads.id, { onDelete: 'cascade' }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: 'cascade' }),
    segmentIndex: integer("segment_index").notNull(),
    revision: integer("revision").notNull(),
    text: text("text").notNull(),
    state: text("state").notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    expiresAt: timestamp("expires_at").notNull(),
}, table => ({
    runSegmentIdx: uniqueIndex("chat_response_previews_run_segment_idx").on(table.runId, table.segmentIndex),
    threadIdx: index("chat_response_previews_thread_idx").on(table.companyId, table.threadId, table.updatedAt),
    expiryIdx: index("chat_response_previews_expiry_idx").on(table.expiresAt),
}));

// Production-only table: created outside the migration chain by the long-deleted 0055/0056 files.
// No application code reads it. Declared so a generated migration never emits a DROP for it.
export const pairedWorkers = pgTable("paired_workers", {
    id: uuid("id").primaryKey().defaultRandom(),
    workerId: text("worker_id").notNull(),
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    pendingTokenEncrypted: text("pending_token_encrypted"),
    lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, table => ({
    workerIdUnique: uniqueIndex("paired_workers_worker_id_unique").on(table.workerId),
    agentIdUnique: uniqueIndex("paired_workers_agent_id_unique").on(table.agentId),
}));

// Production-only table: no trace in any commit, holds one undo snapshot from a June 2026 cleanup.
// Declared so a generated migration never emits a DROP for it. No FK in production.
export const opsCleanupBackups = pgTable("ops_cleanup_backups", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull(),
    cleanupKey: text("cleanup_key").notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
});

// ---- Collections and records (typed-records, openspec/changes/typed-records) ----
// A collection is a schema a company defines (fields_json, lib/record-schema.ts);
// records are its typed rows, values in data_json. title and stage are copied
// out of data_json so lists, search and boards need no JSON lookups. Access is
// the views/knowledge rule (lib/records.ts): the collection's scope is the
// ceiling and a record's customer/project narrows it.

export const collections = pgTable("collections", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    key: text("key").notNull(),
    name: text("name").notNull(),
    pluralName: text("plural_name").notNull(),
    description: text("description").default('').notNull(),
    icon: text("icon"),
    fieldsJson: jsonb("fields_json").default('[]').notNull(),
    titleField: text("title_field").notNull(),
    stageField: text("stage_field"),
    scopeType: text("scope_type").default('company').notNull(),
    scopeId: uuid("scope_id"),
    packKey: text("pack_key"),
    packVersion: integer("pack_version"),
    /** The group it sits under in the menu (lib/collection-groups.ts); null = its pack's group, else Other. */
    category: text("category"),
    /** Who may see it beyond owners/admins: null = everyone its scope allows; {users, agents, groups} = only those (lib/collection-access.ts). */
    accessJson: jsonb("access_json"),
    version: integer("version").default(1).notNull(),
    createdByType: text("created_by_type").notNull(),
    createdById: uuid("created_by_id"),
    updatedByType: text("updated_by_type").notNull(),
    updatedById: uuid("updated_by_id"),
    archivedAt: timestamp("archived_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
    companyKeyUnique: uniqueIndex("collections_company_key_unique").on(table.companyId, table.key).where(sql`${table.archivedAt} IS NULL`),
    scopeTypeCheck: check("collections_scope_type_check", sql`${table.scopeType} IN ('company', 'customer', 'project')`),
}));

export const records = pgTable("records", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    collectionId: uuid("collection_id").notNull().references(() => collections.id, { onDelete: 'cascade' }),
    title: text("title").default('').notNull(),
    stage: text("stage"),
    dataJson: jsonb("data_json").default('{}').notNull(),
    customerId: uuid("customer_id").references(() => customers.id, { onDelete: 'set null' }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: 'set null' }),
    ownerType: text("owner_type").notNull(),
    ownerId: uuid("owner_id"),
    version: integer("version").default(1).notNull(),
    createdByType: text("created_by_type").notNull(),
    createdById: uuid("created_by_id"),
    updatedByType: text("updated_by_type").notNull(),
    updatedById: uuid("updated_by_id"),
    archivedAt: timestamp("archived_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
    collectionUpdatedIdx: index("records_collection_updated_idx").on(table.companyId, table.collectionId, table.updatedAt.desc()),
    collectionStageIdx: index("records_collection_stage_idx").on(table.collectionId, table.stage),
    dataGinIdx: index("records_data_gin_idx").using("gin", sql`${table.dataJson} jsonb_path_ops`),
    ownerTypeCheck: check("records_owner_type_check", sql`${table.ownerType} IN ('user', 'agent')`),
}));

export const recordEvents = pgTable("record_events", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    recordId: uuid("record_id").notNull().references(() => records.id, { onDelete: 'cascade' }),
    kind: text("kind").notNull(), // created | updated | stage_changed | note | linked | unlinked | archived | restored | approval | approval_outcome
    actorType: text("actor_type").notNull(),
    actorId: uuid("actor_id"),
    diffJson: jsonb("diff_json"),
    noteText: text("note_text"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    recordCreatedIdx: index("record_events_record_created_idx").on(table.recordId, table.createdAt.desc()),
}));

export const recordLinks = pgTable("record_links", {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: 'cascade' }),
    recordId: uuid("record_id").notNull().references(() => records.id, { onDelete: 'cascade' }),
    targetType: text("target_type").notNull(),
    targetId: uuid("target_id").notNull(),
    relation: text("relation").default('').notNull(),
    createdByType: text("created_by_type").notNull(),
    createdById: uuid("created_by_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
    linkUnique: uniqueIndex("record_links_unique").on(table.recordId, table.targetType, table.targetId, table.relation),
    targetIdx: index("record_links_target_idx").on(table.companyId, table.targetType, table.targetId),
    targetTypeCheck: check("record_links_target_type_check", sql`${table.targetType} IN ('record', 'task', 'project', 'customer', 'artifact', 'knowledge_note', 'thread')`),
}));
