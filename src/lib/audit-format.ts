// The activity / audit log (roadmap 11.3): the redaction allowlist every
// audit_log payload passes through, and the "<Actor> <verb> <target>" sentence
// the Activity page shows. Pure and client-safe (no DB or Node imports); the
// writer lives in lib/audit.ts and the reader in lib/audit-reads.ts.
//
// Unit-tested in tests/unit/audit.test.ts.

import { areaIdHref } from "@/lib/area-links";
import { clipForRedaction, redactSensitive } from "@/lib/redact-sensitive";
import { taskHref } from "@/lib/task-story";
import { actionCatalogEntry, actionLabel } from "@/lib/action-policy";
import { copy, type CodedCopy, type CopyValue } from "@/lib/coded-copy";

export type AuditActorType = "human" | "agent" | "system";

/** Who did it. A company-wide MCP token with no agent is "system" plus its token id. */
export type AuditActor = { type: AuditActorType; id: string | null; tokenId?: string | null };

export const AUDIT_TARGET_TYPES = [
    "agent", "task", "approval", "member", "invitation", "company", "organization", "project", "customer", "knowledge_note",
    "pricing", "view", "runtime_host", "pipeline", "thread", "collection", "record",
] as const;
export type AuditTargetType = (typeof AUDIT_TARGET_TYPES)[number];

export type AuditFields = Record<string, unknown>;
export type AuditPayload = { before?: AuditFields; after?: AuditFields; meta?: AuditFields };

/** How a stored field is checked: anything that fails the check is dropped. */
type FieldKind =
    | "id"      // a uuid
    | "ids"     // a list of uuids
    | "label"   // a short name/title (secrets and links are scrubbed)
    | "person"  // a person's label: kept as is when it is their email, else a label
    | "enum"    // a short machine word (state, role, mode, model id)
    | "email"
    | "number"
    | "bool";

const COMMON_META: Record<string, FieldKind> = {
    tokenId: "id",
    label: "label",
    batch: "id",
    count: "number",
    via: "enum",
};

/**
 * Targets that are people: their label is the person's name or, failing that,
 * their email, which is the identity itself (and the Activity page is admin
 * only), so an email label is not redacted. Free text still is.
 */
const PERSON_META: Partial<Record<AuditTargetType, Record<string, FieldKind>>> = {
    member: { label: "person" },
    invitation: { label: "person" },
};

/**
 * THE REDACTION ALLOWLIST. Only the fields listed for a target type are
 * stored (in before, after and meta); everything else is dropped. Titles, ids,
 * states, names and numbers only: never message or chat text, note bodies,
 * prompts, memory, doctrine, secrets, tokens or keys.
 */
export const AUDIT_FIELD_ALLOWLIST: Record<AuditTargetType, Record<string, FieldKind>> = {
    agent: {
        name: "label", role: "label", provider: "enum", deploymentMode: "enum",
        llmProvider: "enum", llmModel: "enum", concurrencyLimit: "number",
        // Where the model calls go (host name only, never the path, query or key) and whether the key was replaced.
        llmEndpointHost: "enum", llmKeyChanged: "bool",
        monthlyBudgetCents: "number", budgetStatus: "enum", operatingState: "enum",
        scopeMode: "enum", scopeCustomerIds: "ids", scopeProjectIds: "ids", scopeAgentIds: "ids",
        // An action permission change (lib/action-policy.ts): which action, and off / ask / allowed (null = default).
        actionKey: "enum", permission: "enum",
        // Who can use it (0.20, lib/agent-access.ts).
        access: "enum", ownerUserId: "id", accessCount: "number", toName: "label",
        // The runtime host it runs on (0.21, lib/runtime-hosts) and its Hermes profile there.
        runtimeHostId: "id", runtimeProfile: "enum",
        // agent.deleted: how many of its direct chats were deleted with it.
        deletedThreadCount: "number",
        // agent.deactivated / agent.reactivated: why, and what deactivation paused or released (counts only).
        reason: "label", openChatsCancelled: "number", objectivesPaused: "number", pipelinesPaused: "number", leasesReleased: "number",
    },
    task: {
        title: "label", state: "enum", priority: "number", projectId: "id",
        assigneeType: "enum", assigneeId: "id", archived: "bool",
    },
    // decidedAs: why the person could decide it (lib/approval-routing.ts decisionBasis).
    approval: { status: "enum", actionType: "enum", taskIds: "ids", projectId: "id", decidedAs: "enum" },
    member: {
        name: "label", email: "email", role: "enum", instanceRole: "enum",
        scopeMode: "enum", scopeCustomerIds: "ids", scopeAgentIds: "ids",
        // Access to one customer or project (0.20, lib/resource-roles.ts).
        resourceType: "enum", resourceId: "id", resourceRole: "enum", resourceName: "label",
    },
    invitation: { email: "email", role: "enum", resourceType: "enum", resourceId: "id", resourceRole: "enum", resourceName: "label" },
    company: {
        setting: "enum", directChatMode: "enum", registrationMode: "enum", instanceName: "label",
        agentRoutineEnabled: "bool", routineTime: "enum", timezone: "enum", weekdaysOnly: "bool", stallRemindersEnabled: "bool",
        actionKey: "enum", permission: "enum",
        // Settings → Modules (lib/modules.ts): one on/off per module, and the template that set them.
        customersModule: "bool", automationsModule: "bool", timelineModule: "bool", costsModule: "bool",
        approvalsModule: "bool", viewsModule: "bool", displaysModule: "bool", template: "enum",
        // Settings → Direct chats: several chats per person and agent (lib/multi-chat.ts).
        multiChatEnabled: "bool", multiChatMaxOpen: "number", multiChatIdleArchiveDays: "number",
        // Settings → Approvals: how many people may decide any approval, and who was added or removed.
        deciders: "number", decidersAdded: "ids", decidersRemoved: "ids",
    },
    organization: { leaderKind: "enum", leaderId: "id", nodeCount: "number", teamCount: "number" },
    project: {
        name: "label", status: "enum", customerId: "id", leadAgentId: "id",
        requireApprovalForDone: "bool", maxActiveAgents: "number", archived: "bool",
    },
    customer: { name: "label", status: "enum" },
    knowledge_note: { title: "label", path: "label" },
    // llm_pricing is instance-wide; the entry lands in the editing admin's company.
    pricing: {
        provider: "enum", model: "enum", inputPricePer1k: "number", outputPricePer1k: "number", active: "bool",
    },
    // A view's title, scope and shape only: never panel values.
    // Typed records (typed-records): schema changes and row changes, never the values themselves.
    collection: {
        key: "enum", name: "label", scopeType: "enum", scopeId: "id", version: "number", fieldCount: "number",
        archived: "bool", packKey: "enum", packVersion: "number",
    },
    record: {
        title: "label", collectionKey: "enum", stage: "enum", fromStage: "enum", ownerType: "enum", ownerId: "id",
        customerId: "id", projectId: "id", version: "number", changedFields: "number", archived: "bool", approvalId: "id",
    },
    view: {
        title: "label", scopeType: "enum", scopeId: "id", panelCount: "number", version: "number",
        archived: "bool", pinnedToHome: "bool", fromVersion: "number",
        visibility: "enum", ownerUserId: "id", sharedCount: "number", toName: "label",
        ownerSource: "enum", threadId: "id", maintainerAgentId: "id", fromName: "label",
    },
    // A paired machine running agents (0.21): its name, platform and state, and the jobs sent to it.
    runtime_host: {
        name: "label", os: "enum", arch: "enum", status: "enum", hostdVersion: "enum",
        command: "enum", jobId: "id", agentId: "id", profile: "enum", target: "enum",
        gateway: "enum", llmProvider: "enum", model: "enum", purge: "bool", agentName: "label",
    },
    // An automation (0.27): its name, state, runner and who schedules it; a run is its ids and origin.
    pipeline: {
        name: "label", status: "enum", ownerAgentId: "id", scheduledBy: "enum",
        runId: "id", taskId: "id", source: "enum", agentId: "id", reason: "label",
        // A person's edit in the app: which fields, and the schedule (never the texts).
        fields: "label", trigger: "enum", cron: "label", timezone: "label",
    },
    // A person's private chat with an agent (lib/private-chats.ts): ids, the
    // agent's name as the label and the archive reason. NEVER the chat's title
    // (it comes from the first message) or any content.
    thread: { agentId: "id", reason: "enum" },
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENUM_RE = /^[\w .:/@+-]{1,120}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
const LABEL_MAX = 160;
const IDS_MAX = 100;

export function isAuditTargetType(value: unknown): value is AuditTargetType {
    return typeof value === "string" && (AUDIT_TARGET_TYPES as readonly string[]).includes(value);
}

function cleanValue(kind: FieldKind, value: unknown): unknown {
    if (value === null) return null;
    switch (kind) {
        case "id":
            return typeof value === "string" && UUID_RE.test(value) ? value : undefined;
        case "ids":
            return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && UUID_RE.test(v)).slice(0, IDS_MAX) : undefined;
        case "label": {
            if (typeof value !== "string" && typeof value !== "number") return undefined;
            // Clip before redacting: a label is short, the input may not be.
            const text = redactSensitive(clipForRedaction(String(value), LABEL_MAX * 4).replace(/\s+/g, " ").trim());
            if (!text) return undefined;
            return text.length > LABEL_MAX ? `${text.slice(0, LABEL_MAX - 1)}…` : text;
        }
        case "person":
            if (typeof value === "string" && EMAIL_RE.test(value.trim())) return value.trim().toLowerCase();
            return cleanValue("label", value);
        case "enum":
            return typeof value === "string" && ENUM_RE.test(value) ? value : undefined;
        case "email":
            return typeof value === "string" && EMAIL_RE.test(value.trim()) ? value.trim().toLowerCase() : undefined;
        case "number":
            return typeof value === "number" && Number.isFinite(value) ? value : undefined;
        case "bool":
            return typeof value === "boolean" ? value : undefined;
    }
}

function cleanFields(allowed: Record<string, FieldKind>, input: unknown): AuditFields | undefined {
    if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
    const out: AuditFields = {};
    for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
        const kind = Object.prototype.hasOwnProperty.call(allowed, key) ? allowed[key] : undefined;
        if (!kind || raw === undefined) continue;
        const value = cleanValue(kind, raw);
        if (value !== undefined) out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The stored payload: before/after/meta with every field not on the target's
 * allowlist removed and every kept value checked. Also applied on read, so a
 * legacy row (lib/mcp.ts logAudit) never shows more than the allowlist.
 */
export function redactAuditPayload(targetType: string, payload: unknown): AuditPayload {
    const allowed = isAuditTargetType(targetType) ? AUDIT_FIELD_ALLOWLIST[targetType] : {};
    const p = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const out: AuditPayload = {};
    const before = cleanFields(allowed, p.before);
    const after = cleanFields(allowed, p.after);
    const personMeta = isAuditTargetType(targetType) ? PERSON_META[targetType] : undefined;
    const meta = cleanFields({ ...allowed, ...COMMON_META, ...personMeta }, p.meta);
    if (before) out.before = before;
    if (after) out.after = after;
    if (meta) out.meta = meta;
    return out;
}

/** Just the fields that changed between two snapshots (both sides kept). */
export function changedFields(before: AuditFields, after: AuditFields): { before: AuditFields; after: AuditFields } {
    const b: AuditFields = {};
    const a: AuditFields = {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (after[key] === undefined) continue;
        if (JSON.stringify(before[key] ?? null) === JSON.stringify(after[key] ?? null)) continue;
        b[key] = before[key] ?? null;
        a[key] = after[key];
    }
    return { before: b, after: a };
}

/** An agent or member scope_json flattened into allowlisted fields. */
export function scopeAuditFields(scopeJson: unknown): AuditFields {
    const s = scopeJson && typeof scopeJson === "object" ? scopeJson as Record<string, unknown> : {};
    const ids = (value: unknown) => (Array.isArray(value) ? [...value].filter((v) => typeof v === "string").sort() : undefined);
    return {
        scopeMode: typeof s.mode === "string" ? s.mode : "all",
        scopeCustomerIds: ids(s.customerIds) ?? [],
        scopeProjectIds: ids(s.projectIds) ?? [],
        scopeAgentIds: ids(s.agentIds) ?? null,
    };
}

// ─── Sentence ───────────────────────────────────────────────────────────────

const TARGET_NOUNS: Record<string, string> = {
    // The sentence already says "a type of work:".
    area_type: "",
    agent: "agent", task: "task", approval: "approval", member: "", invitation: "an invitation for",
    company: "", organization: "", project: "project", customer: "client", knowledge_note: "note",
    pricing: "pricing for", view: "view", runtime_host: "host", pipeline: "automation", thread: "a chat with",
};

/** "<verb> <noun> <label>"; a verb with "{target}" places the target itself. */
const VERBS: Record<string, string> = {
    "agent.created": "created",
    "agent.updated": "updated",
    "agent.paused": "paused",
    "agent.resumed": "resumed",
    "agent.deactivated": "deactivated",
    "agent.reactivated": "reactivated",
    "agent.deleted": "deleted",
    "agent.scope_changed": "changed the data scope of",
    "agent.budget_changed": "changed the budget of",
    "agent.permission_changed": "changed an action permission of",
    "agent.access_changed": "changed who can use",
    "agent.owner_transferred": "transferred",
    "company.permission_changed": "changed a company action permission",
    "task.state_changed": "moved",
    "task.assigned": "reassigned",
    "task.archived": "archived",
    "task.unarchived": "restored",
    "approval.approved": "approved",
    "approval.rejected": "rejected",
    "approval.dismissed": "dismissed",
    "approval.escalated": "escalated",
    "member.role_changed": "changed the role of",
    "member.scope_changed": "changed the access of",
    "member.removed": "removed",
    "member.invited": "invited",
    "member.access_granted": "gave",
    "member.access_changed": "changed the access of",
    "member.access_removed": "removed the access of",
    "invitation.revoked": "revoked",
    "company.settings_changed": "changed company settings",
    // The retention sweep's idle auto-archive (lib/idle-chat-archive.ts): one row per company and run, a count only.
    "company.idle_chats_archived": "archived idle private chats",
    "organization.updated": "edited the org chart",
    "project.created": "created",
    "project.updated": "updated",
    "project.archived": "archived",
    "customer.created": "added",
    "customer.updated": "updated",
    "customer.deleted": "archived",
    "customer.restored": "restored",
    "customer.access_changed": "changed who can access",
    "area_type.created": "added a type of work:",
    "area_type.updated": "changed a type of work:",
    "area_type.archived": "removed a type of work:",
    "pipeline.registered": "created",
    "pipeline.items_capped": "reached the item limit of",
    "knowledge_note.created": "created",
    "knowledge_note.moved": "moved",
    "knowledge_note.deleted": "deleted",
    "pricing.created": "added",
    "pricing.updated": "changed",
    "view.created": "created",
    "view.updated": "updated",
    "view.archived": "archived",
    "view.restored": "restored",
    "view.reverted": "reverted",
    "view.visibility_changed": "changed who can see",
    "view.owner_transferred": "transferred",
    "view.owner_claimed": "took ownership of",
    "view.maintainer_changed": "changed who maintains",
    "view.deleted": "deleted",
    "view.read_unbound_token": "opened with a company-wide token",
    "agent.runtime_host_changed": "changed the host of",
    "company.host_pairing_created": "created a code to connect a host",
    "pipeline.run_started": "ran",
    "pipeline.paused": "paused",
    "pipeline.resumed": "resumed",
    "pipeline.updated": "updated",
    "thread.created": "started",
    "thread.archived": "archived",
    "thread.restored": "restored",
    "runtime_host.paired": "paired",
    "runtime_host.renamed": "renamed",
    "runtime_host.revoked": "revoked",
    "runtime_host.connected": "connected",
    "runtime_host.disconnected": "lost the connection to",
    "runtime_host.job_queued": "sent a command to",
    "runtime_host.job_finished": "finished a command on",
    "runtime_host.job_dismissed": "dismissed a failed removal on",
    "runtime_host.removal_canceled": "canceled the removal of an agent's profile from",
    "runtime_host.removal_abandoned": "left an agent's profile on",
    // Rows written before 0.14 by lib/mcp.ts logAudit.
    register_agent: "created",
    delete_agent: "deleted",
    hire_hermes_agent: "added",
    "company.direct_chat_mode_changed": "changed company settings",
};

/** Every action with its own sentence template at activity.sentences.<action> in en.json. */
export const AUDIT_SENTENCE_ACTIONS: readonly string[] = Object.keys(VERBS);

const SETTING_LABELS: Record<string, string> = {
    directChatMode: "direct chat mode", contextNotes: "company context", companyName: "company name", agentRoutine: "daily agent routine", instance: "instance settings", modules: "modules", approvals: "approval routing", multiChat: "multiple chats",
};

/** Why a chat was archived (thread.archived meta.reason, lib/multi-chat.ts ARCHIVE_REASONS). */
const ARCHIVE_REASON_WORDS: Record<string, string> = {
    manual: "by its owner", idle: "after being idle", member_left: "when its owner left", agent_sealed: "when the agent was sealed",
};

const STATE_LABELS: Record<string, string> = {
    inbox: "Inbox", queued: "Queued", in_progress: "In progress", review: "Review", blocked: "Blocked",
    done: "Done", failed: "Failed", dead_letter: "Dead letter",
};

export type AuditEntryInput = {
    action: string;
    targetType: string;
    targetId: string;
    payload: AuditPayload;
    actorType: string;
    actorName: string | null;
};

export type AuditSentence = {
    actor: string;
    verb: string;
    /** "" when the verb already names what changed ("changed company settings"). */
    noun: string;
    label: string | null;
    detail: string | null;
    /**
     * Coded copy for the UI (lib/coded-copy.ts), so the sentence reads in the
     * viewer's language with its own word order. The English fields above stay
     * as they are for API readers. sentenceKey is null for an unknown action
     * (the UI then shows the English parts); the other copies are null when the
     * English field is a plain name or empty.
     */
    sentenceKey: string | null;
    actorCopy: CodedCopy | null;
    labelCopy: CodedCopy | null;
    detailCopy: CodedCopy | null;
};

/** Words for anything not on the verb list, e.g. "create_incident" → "create incident". */
function fallbackVerb(action: string): string {
    return action.replace(/^[a-z_]+\./, "").replace(/[._]+/g, " ").trim() || "changed";
}

const RESOURCE_ROLE_WORDS: Record<string, string> = { admin: "Admin", editor: "Can edit", viewer: "Can view" };

const PERMISSION_WORDS: Record<string, string> = { off: "off", ask: "ask first", allowed: "allowed" };

/** An action permission as words; null means the setting was removed (back to the default). */
function permissionWord(value: unknown): string {
    return typeof value === "string" ? PERMISSION_WORDS[value] ?? value : "default";
}

export function formatCents(cents: number): string {
    return `$${(cents / 100).toFixed(2)}`;
}

/** A coded word when the message knows `value`, else the raw value. */
function word(key: string, known: Readonly<Record<string, unknown>>, value: string): CopyValue {
    return Object.prototype.hasOwnProperty.call(known, value) ? copy(`${key}.${value}`) : value;
}

const ROLE_WORDS: Record<string, true> = { owner: true, admin: true, member: true, viewer: true };

/** detailFor as coded copy (activity.details.*); keep the two in step. */
function detailCopyFor(action: string, payload: AuditPayload, names: Readonly<Record<string, string>>): CodedCopy | null {
    const after = payload.after ?? {};
    const meta = payload.meta ?? {};
    const d = (key: string, values?: Record<string, CopyValue>) => copy(`activity.details.${key}`, values);
    const resourceRole = (role: string) => word("access.roles", RESOURCE_ROLE_WORDS, role);
    switch (action) {
        case "task.state_changed":
            return typeof after.state === "string" ? d("toState", { state: word("tasks.states", STATE_LABELS, after.state) }) : null;
        case "task.assigned": {
            const id = typeof after.assigneeId === "string" ? after.assigneeId : null;
            if (!id) return d("toNobody");
            return d("toName", { name: names[id] ?? copy(after.assigneeType === "member" ? "activity.words.aPerson" : "activity.words.anAgent") });
        }
        case "member.role_changed":
            return typeof after.role === "string" ? d("toRole", { role: word("activity.words.roles", ROLE_WORDS, after.role) }) : null;
        case "member.invited":
            if (typeof meta.resourceName === "string" && typeof after.resourceRole === "string") return d("invitedTo", { resource: meta.resourceName, role: resourceRole(after.resourceRole) });
            return typeof after.role === "string" ? d("asRole", { role: word("activity.words.roles", ROLE_WORDS, after.role) }) : null;
        case "member.access_granted":
        case "member.access_changed": {
            const resource: CopyValue = typeof meta.resourceName === "string" ? meta.resourceName : copy("activity.words.someResource");
            const role = typeof after.resourceRole === "string" ? resourceRole(after.resourceRole) : null;
            if (action === "member.access_granted") return role ? d("accessToAs", { resource, role }) : d("accessTo", { resource });
            return role ? d("onResourceTo", { resource, role }) : d("onResource", { resource });
        }
        case "member.access_removed":
            return typeof meta.resourceName === "string" ? d("onResource", { resource: meta.resourceName }) : null;
        case "agent.access_changed":
            return after.access === "everyone" || after.access === "people" || after.access === "owner" ? d(`agentAccess.${after.access}`) : null;
        case "agent.owner_transferred":
        case "view.owner_transferred":
            return typeof meta.toName === "string" && meta.toName ? d("toName", { name: meta.toName }) : null;
        case "view.maintainer_changed":
            return typeof meta.toName === "string" && meta.toName ? d("toName", { name: meta.toName }) : d("toNobody");
        case "company.settings_changed":
            return typeof meta.setting === "string" && SETTING_LABELS[meta.setting] ? d("setting", { setting: copy(`activity.words.settings.${meta.setting}`) }) : null;
        case "agent.permission_changed":
        case "company.permission_changed": {
            const key = typeof after.actionKey === "string" ? after.actionKey : null;
            if (!key) return null;
            const permission = typeof after.permission === "string" ? word("activity.words.permissions", PERMISSION_WORDS, after.permission) : copy("activity.words.permissions.default");
            return d("permission", { action: actionCatalogEntry(key) ? copy(`agents.actions.catalog.${key}`) : actionLabel(key), permission });
        }
        case "agent.budget_changed":
            return typeof after.monthlyBudgetCents === "number"
                ? after.monthlyBudgetCents > 0 ? d("budgetMonthly", { amount: formatCents(after.monthlyBudgetCents) }) : d("budgetNoLimit")
                : null;
        case "view.reverted":
            return typeof meta.fromVersion === "number" ? d("toVersion", { version: String(meta.fromVersion) }) : null;
        case "view.visibility_changed":
        case "view.owner_claimed":
            return after.visibility === "private" || after.visibility === "shared" || after.visibility === "scope" ? d(`viewVisibility.${after.visibility}`) : null;
        case "knowledge_note.moved":
            return typeof after.path === "string" ? d("toPath", { path: after.path }) : d("toTopLevel");
        case "approval.approved":
        case "approval.rejected":
        case "approval.dismissed":
            return typeof meta.count === "number" && meta.count > 1 ? d("taskCount", { count: String(meta.count) }) : null;
        case "thread.archived":
            return typeof meta.reason === "string" && ARCHIVE_REASON_WORDS[meta.reason] ? d(`archiveReason.${meta.reason}`) : null;
        case "company.idle_chats_archived":
            return typeof meta.count === "number" ? d("chatCount", { count: meta.count }) : null;
        default:
            return null;
    }
}

function detailFor(action: string, payload: AuditPayload, names: Readonly<Record<string, string>>): string | null {
    const after = payload.after ?? {};
    const meta = payload.meta ?? {};
    switch (action) {
        case "task.state_changed":
            return typeof after.state === "string" ? `to ${STATE_LABELS[after.state] ?? after.state}` : null;
        case "task.assigned": {
            const id = typeof after.assigneeId === "string" ? after.assigneeId : null;
            return id ? `to ${names[id] ?? (after.assigneeType === "member" ? "a person" : "an agent")}` : "to nobody";
        }
        case "member.role_changed":
            return typeof after.role === "string" ? `to ${after.role}` : null;
        case "member.invited":
            if (typeof meta.resourceName === "string" && typeof after.resourceRole === "string") return `to ${meta.resourceName} as ${RESOURCE_ROLE_WORDS[after.resourceRole] ?? after.resourceRole}`;
            return typeof after.role === "string" ? `as ${after.role}` : null;
        case "member.access_granted":
        case "member.access_changed": {
            const where = typeof meta.resourceName === "string" ? meta.resourceName : "a client or project";
            const role = typeof after.resourceRole === "string" ? RESOURCE_ROLE_WORDS[after.resourceRole] ?? after.resourceRole : null;
            return action === "member.access_granted" ? `access to ${where}${role ? ` (${role})` : ""}` : `on ${where}${role ? ` to ${role}` : ""}`;
        }
        case "member.access_removed":
            return typeof meta.resourceName === "string" ? `on ${meta.resourceName}` : null;
        case "agent.access_changed": {
            const word = after.access === "everyone" ? "everyone" : after.access === "people" ? "specific people" : after.access === "owner" ? "only its owner" : null;
            return word ? `(${word})` : null;
        }
        case "agent.owner_transferred":
            return typeof meta.toName === "string" && meta.toName ? `to ${meta.toName}` : null;
        case "company.settings_changed": {
            const setting = typeof meta.setting === "string" ? SETTING_LABELS[meta.setting] ?? null : null;
            return setting ? `(${setting})` : null;
        }
        case "agent.permission_changed":
        case "company.permission_changed": {
            const key = typeof after.actionKey === "string" ? after.actionKey : null;
            return key ? `(${actionLabel(key)}: ${permissionWord(after.permission)})` : null;
        }
        case "agent.budget_changed":
            return typeof after.monthlyBudgetCents === "number"
                ? after.monthlyBudgetCents > 0 ? `to ${formatCents(after.monthlyBudgetCents)} a month` : "to no limit"
                : null;
        case "view.reverted":
            return typeof meta.fromVersion === "number" ? `to version ${meta.fromVersion}` : null;
        case "view.visibility_changed":
        case "view.owner_claimed": {
            const word = after.visibility === "private" ? "only its owner" : after.visibility === "shared" ? "shared people" : after.visibility === "scope" ? "everyone in scope" : null;
            return word ? `(${word})` : null;
        }
        case "view.owner_transferred":
            return typeof meta.toName === "string" && meta.toName ? `to ${meta.toName}` : null;
        case "view.maintainer_changed":
            return typeof meta.toName === "string" && meta.toName ? `to ${meta.toName}` : "to nobody";
        case "knowledge_note.moved":
            return typeof after.path === "string" ? `to ${after.path}` : "to the top level";
        case "approval.approved":
        case "approval.rejected":
        case "approval.dismissed":
            return typeof meta.count === "number" && meta.count > 1 ? `(${meta.count} tasks)` : null;
        case "thread.archived":
            return typeof meta.reason === "string" && ARCHIVE_REASON_WORDS[meta.reason] ? `(${ARCHIVE_REASON_WORDS[meta.reason]})` : null;
        case "company.idle_chats_archived":
            return typeof meta.count === "number" ? `(${meta.count} ${meta.count === 1 ? "chat" : "chats"})` : null;
        default:
            return null;
    }
}

/**
 * The parts of "<Actor> <verb> <noun> <label> <detail>", e.g. "Ana moved task
 * Fix login to Review". `names` resolves ids in the payload (assignees).
 */
export function describeAuditEntry(entry: AuditEntryInput, names: Readonly<Record<string, string>> = {}): AuditSentence {
    const meta = entry.payload.meta ?? {};
    const after = entry.payload.after ?? {};
    const before = entry.payload.before ?? {};
    const actor = entry.actorName
        ?? (entry.actorType === "agent" ? "An agent" : entry.actorType === "human" ? "Someone" : "System");
    const verb = VERBS[entry.action] ?? fallbackVerb(entry.action);
    const sentenceNamesTarget = entry.targetType === "company" || entry.targetType === "organization";
    const label = sentenceNamesTarget ? null : pickLabel(meta, after, before) ?? (entry.targetType === "runtime_host" && entry.targetId ? names[entry.targetId] ?? null : null);
    const noun = sentenceNamesTarget ? "" : TARGET_NOUNS[entry.targetType] ?? entry.targetType.replace(/_/g, " ");
    const untitled = !sentenceNamesTarget && label === null;
    const unnamedActor = entry.actorType === "agent" ? "agent" : entry.actorType === "human" ? "human" : "system";
    return {
        actor, verb, noun, label: label ?? (untitled ? "(untitled)" : null), detail: detailFor(entry.action, entry.payload, names),
        sentenceKey: Object.prototype.hasOwnProperty.call(VERBS, entry.action) ? `activity.sentences.${entry.action}` : null,
        actorCopy: entry.actorName ? null : copy(`activity.unnamedActors.${unnamedActor}`),
        labelCopy: untitled ? copy("activity.untitled") : null,
        detailCopy: detailCopyFor(entry.action, entry.payload, names),
    };
}

/** A label that redaction emptied ("[email]"); an older member row stored one. */
const PLACEHOLDER_LABEL_RE = /^(?:\[(?:link|email|secret|path)\]\s*)+$/;

function pickLabel(...sources: AuditFields[]): string | null {
    for (const source of sources) {
        for (const key of ["label", "name", "title", "email"]) {
            const value = source[key];
            if (typeof value === "string" && value && !PLACEHOLDER_LABEL_RE.test(value)) return value;
        }
    }
    return null;
}

/** The whole sentence as plain text (aria labels, tests). */
export function auditSentenceText(sentence: AuditSentence): string {
    return [sentence.actor, sentence.verb, sentence.noun, sentence.label, sentence.detail].filter(Boolean).join(" ");
}

/** Where the target opens in the app; null when it has no page (or is gone). */
export function auditTargetHref(targetType: string, targetId: string, payload: AuditPayload): string | null {
    const after = payload.after ?? {};
    const meta = payload.meta ?? {};
    switch (targetType) {
        case "task": return taskHref(targetId);
        case "agent": return `/agents?agent=${encodeURIComponent(targetId)}`;
        case "project": return `/projects?project=${encodeURIComponent(targetId)}`;
        case "customer": return areaIdHref(targetId);
        case "knowledge_note": return `/resources?resource=${encodeURIComponent(targetId)}`;
        case "approval": {
            const taskIds = Array.isArray(after.taskIds) ? after.taskIds : Array.isArray(meta.taskIds) ? meta.taskIds : [];
            return typeof taskIds[0] === "string" ? taskHref(taskIds[0]) : "/approvals";
        }
        case "member":
        case "invitation": return "/people";
        case "organization": return "/agents/organization";
        case "pricing": return "/costs?tab=budgets";
        case "view": return `/views/${encodeURIComponent(targetId)}`;
        case "runtime_host": return "/agents/computers";
        case "pipeline": return "/pipelines";
        default: return null;
    }
}

/** Human labels for the fields a diff popover lists. */
export const AUDIT_FIELD_LABELS: Record<string, string> = {
    name: "Name", role: "Role", provider: "Runtime", deploymentMode: "Deployment", llmProvider: "LLM provider",
    llmModel: "Model", llmEndpointHost: "Model endpoint", llmKeyChanged: "API key replaced", concurrencyLimit: "Concurrency", monthlyBudgetCents: "Monthly budget", budgetStatus: "Budget state", operatingState: "Operating state",
    scopeMode: "Scope", scopeCustomerIds: "Clients", scopeProjectIds: "Projects", scopeAgentIds: "Agents",
    title: "Title", state: "State", priority: "Priority", assigneeType: "Assignee type", assigneeId: "Assignee",
    status: "Status", instanceRole: "Instance role", email: "Email", directChatMode: "Direct chat mode",
    customerId: "Customer", leadAgentId: "Lead agent", requireApprovalForDone: "Approval before done",
    maxActiveAgents: "Max active agents", path: "Folder", archived: "Archived", timezone: "Timezone",
    nodeCount: "Chart nodes", teamCount: "Teams", leaderKind: "Leader type", leaderId: "Leader",
    model: "Model", inputPricePer1k: "Input price", outputPricePer1k: "Output price", active: "Active",
    scopeType: "Scope", scopeId: "Scope", panelCount: "Panels", version: "Version", pinnedToHome: "Pinned to Home",
    actionKey: "Action", permission: "Permission",
    customersModule: "Customers module", automationsModule: "Automations module", timelineModule: "Timeline module", costsModule: "Costs module",
    approvalsModule: "Approval history module", viewsModule: "Views module", displaysModule: "Display screens module", template: "Template",
    multiChatEnabled: "Multiple chats", multiChatMaxOpen: "Open chats per agent", multiChatIdleArchiveDays: "Archive idle chats after (days)",
    deletedThreadCount: "Chats deleted",
};

/** One value of a diff, as text. Lists of ids collapse to a count. */
export function formatAuditValue(key: string, value: unknown, names: Readonly<Record<string, string>> = {}): string {
    if (value === null || value === undefined) return key === "scopeAgentIds" ? "all" : key === "permission" ? "default" : "none";
    if (key === "permission") return permissionWord(value);
    if (key === "actionKey" && typeof value === "string") return actionLabel(value);
    if (Array.isArray(value)) {
        if (value.length === 0) return "none";
        const named = value.map((v) => (typeof v === "string" ? names[v] : undefined)).filter(Boolean);
        return named.length === value.length && value.length <= 4 ? named.join(", ") : `${value.length} selected`;
    }
    if (key === "monthlyBudgetCents" && typeof value === "number") return value > 0 ? formatCents(value) : "no limit";
    // Model prices are stored as cents per 1M tokens.
    if ((key === "inputPricePer1k" || key === "outputPricePer1k") && typeof value === "number") return `${formatCents(value)} per 1M tokens`;
    if (key === "state" && typeof value === "string") return STATE_LABELS[value] ?? value;
    if (key.endsWith("Module") && typeof value === "boolean") return value ? "on" : "off";
    if (typeof value === "boolean") return value ? "yes" : "no";
    if (typeof value === "string" && UUID_RE.test(value)) return names[value] ?? "(removed)";
    return String(value);
}
