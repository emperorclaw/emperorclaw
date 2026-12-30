import type { NextRequest } from "next/server";
import { db } from "@/db";
import { companyTokens, companyMembers, idempotencyKeys, auditLog, agents, agentSessions, projects, tasks } from "@/db/schema";
import { eq, and, sql, isNull } from "drizzle-orm";
import * as crypto from "crypto";
import { consumeRateLimit, getClientIp } from "./rate-limit";
import { restActingAgentRef } from "./action-policy";
import { assertAgentTakesWork } from "./agent-lifecycle";

type JsonObject = Record<string, unknown>;
// "requests" is the narrow scope for an external platform: it can only send
// work to agents and read back those requests (POST/GET /api/mcp/requests).
// "read_only" is the narrow scope for physical screens and dashboards: it can
// only read the live agent feed (GET /api/mcp/live) and never writes anything.
// Both are "isolated" scopes: every endpoint refuses them unless it opts in.
export type CompanyTokenScope = "mcp_full" | "mcp_danger" | "requests" | "read_only";

const COMPANY_TOKEN_SCOPES: readonly CompanyTokenScope[] = ["mcp_full", "mcp_danger", "requests", "read_only"];
const ISOLATED_COMPANY_TOKEN_SCOPES: ReadonlySet<CompanyTokenScope> = new Set(["requests", "read_only"]);

export const READ_ONLY_SCOPE_ERROR = "This token is read-only and can only call GET /api/mcp/live";

export type McpTaskScopeContext = {
    id: string;
    projectId: string;
    customerId: string | null;
    assignedAgentId: string | null;
};

export type McpActorContext = {
    callerAgentId: string | null;
    sessionId: string | null;
    task: McpTaskScopeContext | null;
};

type VerifyMcpTokenSuccess = {
    companyToken: typeof companyTokens.$inferSelect;
    expiresAt: Date;
    error?: undefined;
    code?: undefined;
    status?: undefined;
};

type VerifyMcpTokenFailure = {
    error: string;
    status: number;
    code?: string;
    companyToken?: undefined;
    expiresAt?: undefined;
};

export type VerifyMcpTokenResult = VerifyMcpTokenSuccess | VerifyMcpTokenFailure;

type VerifyMcpTokenOptions = {
    requiredScope?: CompanyTokenScope;
    // Only the requests endpoints accept "requests"-scoped tokens.
    allowRequestsScope?: boolean;
    // Only read-only feeds (GET /api/mcp/live) accept "read_only"-scoped tokens.
    allowReadOnlyScope?: boolean;
    // The request body, for a route that already read it (the action-permission gate needs it).
    parsedBody?: unknown;
};

function getPositiveIntegerEnv(name: string, fallback: number): number {
    const raw = process.env[name];
    if (!raw) {
        return fallback;
    }

    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function isCompanyTokenScope(value: unknown): value is CompanyTokenScope {
    return typeof value === "string" && (COMPANY_TOKEN_SCOPES as readonly string[]).includes(value);
}

export function normalizeCompanyTokenScope(value: unknown): CompanyTokenScope {
    return isCompanyTokenScope(value) ? value : "mcp_full";
}

/** Isolated scopes (requests, read_only) are refused everywhere unless an endpoint opts in. */
export function isIsolatedCompanyTokenScope(scope: unknown): boolean {
    return ISOLATED_COMPANY_TOKEN_SCOPES.has(normalizeCompanyTokenScope(scope));
}

function getCompanyTokenScopeRank(scope: CompanyTokenScope): number {
    return scope === "mcp_danger" ? 2 : scope === "mcp_full" ? 1 : 0;
}

export function hasRequiredCompanyTokenScope(actual: unknown, required: CompanyTokenScope): boolean {
    const scope = normalizeCompanyTokenScope(actual);
    // Isolated scopes are not a rung on the full/danger ladder: a requests token
    // is not a read_only token (or vice versa), and neither satisfies full/danger.
    if (ISOLATED_COMPANY_TOKEN_SCOPES.has(scope) || ISOLATED_COMPANY_TOKEN_SCOPES.has(required)) {
        return scope === required;
    }
    return getCompanyTokenScopeRank(scope) >= getCompanyTokenScopeRank(required);
}

function getCompanyTokenTtlDays(scope: CompanyTokenScope): number {
    switch (scope) {
        case "mcp_danger":
            return getPositiveIntegerEnv("EMPEROR_CLAW_DANGER_TOKEN_TTL_DAYS", 30);
        case "requests":
            return getPositiveIntegerEnv("EMPEROR_CLAW_REQUESTS_TOKEN_TTL_DAYS", 365);
        case "read_only":
            return getPositiveIntegerEnv("EMPEROR_CLAW_READ_ONLY_TOKEN_TTL_DAYS", 365);
        default:
            return getPositiveIntegerEnv("EMPEROR_CLAW_TOKEN_TTL_DAYS", 90);
    }
}

export function getCompanyTokenExpiresAt(token: { createdAt: Date; scope: unknown }): Date {
    const expiresAt = new Date(token.createdAt);
    expiresAt.setDate(expiresAt.getDate() + getCompanyTokenTtlDays(normalizeCompanyTokenScope(token.scope)));
    return expiresAt;
}

/**
 * The `includePrivateChats` option on token creation. Only a read_only token
 * (a screen) may carry its creator's private chats; asking for it on any other
 * scope is a client error rather than something to silently drop.
 */
export function resolveIncludePrivateChats(scope: CompanyTokenScope, raw: unknown): { value: boolean } | { error: string } {
    return resolveReadOnlyFlag("includePrivateChats", scope, raw);
}

/**
 * The `includeAgentThoughts` option on token creation: the live feed carries
 * each agent's latest redacted reasoning snippet. read_only tokens only, off
 * unless asked for.
 */
export function resolveIncludeAgentThoughts(scope: CompanyTokenScope, raw: unknown): { value: boolean } | { error: string } {
    return resolveReadOnlyFlag("includeAgentThoughts", scope, raw);
}

function resolveReadOnlyFlag(name: string, scope: CompanyTokenScope, raw: unknown): { value: boolean } | { error: string } {
    if (raw === undefined || raw === null || raw === false) return { value: false };
    if (raw !== true) return { error: `${name} must be a boolean` };
    if (scope !== "read_only") return { error: `${name} is only allowed for read_only tokens` };
    return { value: true };
}

export function serializeCompanyToken(token: {
    id: string;
    name: string;
    scope: unknown;
    createdAt: Date;
    lastUsedAt?: Date | null;
    revokedAt?: Date | null;
    agentId?: string | null;
    callbackUrlHint?: string | null;
    includePrivateChats?: boolean | null;
    includeAgentThoughts?: boolean | null;
}) {
    return {
        id: token.id,
        name: token.name,
        scope: normalizeCompanyTokenScope(token.scope),
        agentId: token.agentId ?? null,
        callbackUrlHint: token.callbackUrlHint ?? null,
        includePrivateChats: token.includePrivateChats === true,
        includeAgentThoughts: token.includeAgentThoughts === true,
        createdAt: token.createdAt.toISOString(),
        lastUsedAt: token.lastUsedAt ? token.lastUsedAt.toISOString() : null,
        revokedAt: token.revokedAt ? token.revokedAt.toISOString() : null,
        expiresAt: getCompanyTokenExpiresAt(token).toISOString(),
    };
}

async function verifyStoredCompanyToken(
    companyToken: typeof companyTokens.$inferSelect | undefined,
    options: VerifyMcpTokenOptions,
): Promise<VerifyMcpTokenResult> {
    if (!companyToken || companyToken.revokedAt) {
        return { error: "Invalid or revoked token", status: 401 as const };
    }

    const expiresAt = getCompanyTokenExpiresAt(companyToken);
    if (expiresAt.getTime() <= Date.now()) {
        return { error: "Token expired", status: 401 as const };
    }

    // Fail closed: an unrecognised stored scope (typo, casing, a scope from a
    // newer build) must never fall through to normalizeCompanyTokenScope's
    // mcp_full default and gain full access.
    if (!isCompanyTokenScope(companyToken.scope)) {
        return { error: "Token scope is not recognised", status: 403 as const };
    }
    const scope = companyToken.scope;
    if (scope === "requests" && !options.allowRequestsScope) {
        return { error: "This token can only send requests to agents (POST /api/mcp/requests)", status: 403 as const };
    }
    if (scope === "read_only" && !options.allowReadOnlyScope) {
        return { error: READ_ONLY_SCOPE_ERROR, status: 403 as const };
    }

    if (options.requiredScope && !hasRequiredCompanyTokenScope(companyToken.scope, options.requiredScope)) {
        return { error: `Token scope ${normalizeCompanyTokenScope(companyToken.scope)} cannot access this endpoint`, status: 403 as const };
    }

    if (companyToken.agentId) {
        const [agent] = await db.select({ id: agents.id }).from(agents).where(and(
            eq(agents.id, companyToken.agentId), eq(agents.companyId, companyToken.companyId), isNull(agents.deletedAt),
        )).limit(1);
        if (!agent) return { error: "This token's agent no longer exists", status: 401 as const };
    }
    if (companyToken.createdByUserId) {
        const [creator] = await db.select({ id: companyMembers.id }).from(companyMembers).where(and(
            eq(companyMembers.userId, companyToken.createdByUserId), eq(companyMembers.companyId, companyToken.companyId),
        )).limit(1);
        if (!creator) return { error: "This token's creator is no longer a member", status: 401 as const };
    }

    db.update(companyTokens).set({ lastUsedAt: new Date() }).where(eq(companyTokens.id, companyToken.id)).execute().catch(console.error);
    return { companyToken, expiresAt };
}

export async function verifyMcpAuthorizationHeader(
    authHeader: string | string[] | null | undefined,
    options: VerifyMcpTokenOptions = {},
): Promise<VerifyMcpTokenResult> {
    const normalizedHeader = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    if (!normalizedHeader || !normalizedHeader.startsWith("Bearer ")) {
        return { error: "Missing or invalid Authorization header", status: 401 };
    }

    const token = normalizedHeader.split(" ")[1];
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

    const [companyToken] = await db.select().from(companyTokens).where(
        eq(companyTokens.tokenHash, tokenHash)
    ).limit(1);

    return verifyStoredCompanyToken(companyToken, options);
}

// A bridge fleet performs several authenticated requests per agent on every
// polling cycle (sync, control, heartbeat and status updates). Keep a bounded
// limiter, but leave enough room for a fleet sharing one public IP and company
// token; the previous 600/minute ceiling caused healthy six-agent fleets to
// throttle themselves during normal work bursts.
//
// The limiter is in-memory per process — fine for the supported single-process
// deployment. Authentication and endpoint-specific mutation safeguards still
// apply to every request.
const MCP_RATE_LIMIT_PER_MINUTE = 5_000;

/** Routes that still answer for a deactivated agent (so runtimes stop cleanly). */
function deactivatedGuardExempt(method: string, pathname: string): boolean {
    const path = pathname.replace(/\/+$/, "");
    if (path === "/api/mcp/messages/sync" || path === "/api/mcp/agents/control") return true;
    if (method.toUpperCase() === "GET" && path === "/api/mcp/agents") return true;
    if (method.toUpperCase() === "GET" && /^\/api\/mcp\/agents\/[^/]+$/.test(path)) return true;
    return false;
}

/**
 * A deactivated agent cannot act: refused by the agent, not by the token
 * (production runtimes use company-wide tokens). The bound agent counts, else
 * the acting agent the request names (never a target).
 */
async function deactivatedAgentRefusal(
    req: NextRequest,
    companyToken: { companyId: string; agentId?: string | null },
    parsedBody?: unknown,
): Promise<VerifyMcpTokenFailure | null> {
    const pathname = req.nextUrl?.pathname ?? new URL(req.url).pathname;
    if (deactivatedGuardExempt(req.method, pathname)) return null;
    let ref: string | null = companyToken.agentId || null;
    if (!ref) {
        const raw = parsedBody !== undefined ? parsedBody : req.bodyUsed ? null : await req.clone().json().catch(() => null);
        const body = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
        const query = req.nextUrl?.searchParams ?? new URL(req.url).searchParams;
        ref = restActingAgentRef(req.method, pathname, query, body);
    }
    if (!ref) return null;
    const agentId = await resolveAgentId(companyToken.companyId, ref).catch(() => null);
    if (!agentId) return null;
    const [agent] = await db.select({ operatingState: agents.operatingState }).from(agents).where(and(
        eq(agents.id, agentId), eq(agents.companyId, companyToken.companyId), isNull(agents.deletedAt),
    )).limit(1);
    if (agent?.operatingState !== "deactivated") return null;
    return { error: "This agent is deactivated. Reactivate it to act.", status: 403, code: "agent_deactivated" };
}

export async function verifyMcpToken(req: NextRequest, options: VerifyMcpTokenOptions = {}): Promise<VerifyMcpTokenResult> {
    // Pre-auth throttle by client IP blunts token brute-forcing before any DB work.
    const ipLimit = consumeRateLimit({
        key: `mcp:ip:${getClientIp(req)}`,
        limit: MCP_RATE_LIMIT_PER_MINUTE,
        windowMs: 60_000,
    });
    if (!ipLimit.allowed) {
        return { error: "Rate limit exceeded", status: 429 };
    }

    const result = await verifyMcpAuthorizationHeader(req.headers.get("authorization"), options);

    if (result.companyToken) {
        const companyLimit = consumeRateLimit({
            key: `mcp:company:${result.companyToken.companyId}`,
            limit: MCP_RATE_LIMIT_PER_MINUTE,
            windowMs: 60_000,
        });
        if (!companyLimit.allowed) {
            return { error: "Rate limit exceeded", status: 429 };
        }
        const deactivatedRefusal = await deactivatedAgentRefusal(req, result.companyToken, options.parsedBody);
        if (deactivatedRefusal) return deactivatedRefusal;
        // Agent action permissions (off / ask first): the one gate every
        // agent REST call passes, so no route can skip it. Loaded lazily to
        // keep this module free of the approvals import chain.
        const { enforceRestActionPolicy } = await import("./action-policy-server");
        const refused = await enforceRestActionPolicy(req, result.companyToken, options.parsedBody);
        if (refused) return refused;
    }

    return result;
}

/**
 * Who a cached idempotent response belongs to. Routes that resolved the token
 * and acting agent pass them; every other route is bound to its credential
 * automatically (a hash of the Authorization header plus the ?agentId= it
 * names). The same caller replaying the same key and body gets the cached
 * response; any other caller in the company misses and runs the request.
 */
export type IdempotencyCaller = { tokenId?: string | null; agentId?: string | null };

function idempotencyCallerKey(req: NextRequest, caller?: IdempotencyCaller): string {
    if (caller) return `token:${caller.tokenId ?? ""}|agent:${caller.agentId ?? ""}`;
    const credential = req.headers.get("authorization") ?? "";
    const agentParam = req.nextUrl?.searchParams.get("agentId") ?? "";
    return `auth:${crypto.createHash("sha256").update(credential).digest("hex")}|agent:${agentParam}`;
}

export async function checkIdempotency(req: NextRequest, companyId: string, endpoint: string, caller?: IdempotencyCaller) {
    const idempotencyKey = req.headers.get("Idempotency-Key");
    if (!idempotencyKey) {
        return { error: "Idempotency-Key header is required", status: 400 };
    }

    // Clone request to read body for stronger idempotency.
    // Include body hash so a reused key with a different body doesn't return a stale response.
    let bodyHash = "";
    try {
        const clonedReq = req.clone();
        const bodyText = await clonedReq.text();
        if (bodyText) {
            bodyHash = crypto.createHash("sha256").update(bodyText).digest("hex").slice(0, 16);
        }
    } catch {
        // Body may be unreadable (e.g. FormData already consumed) — fall back to key+endpoint only
    }

    const requestHash = crypto.createHash("sha256")
        .update(`${idempotencyKey}:${endpoint}:${bodyHash}:${idempotencyCallerKey(req, caller)}`)
        .digest("hex");

    const [existing] = await db.select().from(idempotencyKeys).where(
        and(
            eq(idempotencyKeys.companyId, companyId),
            eq(idempotencyKeys.requestHash, requestHash)
        )
    ).limit(1);

    if (existing?.responseSnapshot) {
        return { cachedResponse: existing.responseSnapshot as JsonObject };
    }

    return { requestHash };
}

export async function saveIdempotencyResponse(
    companyId: string,
    endpoint: string,
    requestHash: string,
    responseObj: JsonObject
) {
    try {
        await db.insert(idempotencyKeys).values({
            companyId,
            endpoint,
            requestHash,
            responseSnapshot: responseObj,
        }).onConflictDoNothing();
    } catch {
        // If insert failed (e.g. race condition already handled by unique constraint),
        // it's fine — the first writer's response wins.
    }
}

/**
 * The one normalization every agent reference (id or name) goes through, in
 * access checks and in the writes they guard alike, so a check can never see
 * a different agent than the write ends up touching.
 */
export function normalizeAgentRef(ref: string): string {
    return ref.trim();
}

const AGENT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function resolveAgentId(
    companyId: string,
    providedAgentId: string,
    options: { autoCreate?: boolean } = {}
): Promise<string> {
    const ref = normalizeAgentRef(providedAgentId);
    if (!ref) throw new Error(`Agent not found: ${providedAgentId}`);

    // 1. A UUID is matched by id first: names are self-editable and not
    //    unique, so an agent named after another agent's id must never win.
    if (AGENT_UUID_RE.test(ref)) {
        const [existing] = await db.select({ id: agents.id }).from(agents).where(
            and(eq(agents.companyId, companyId), eq(agents.id, ref), isNull(agents.deletedAt))
        ).limit(1);
        if (existing) return existing.id;
    }

    // 2. Otherwise by the agent's name. Names are not unique: a name shared by
    //    several agents resolves to none (never an arbitrary one, which could
    //    be an agent the caller may not use). The message keeps the "Agent not
    //    found" prefix every caller already maps to 404.
    const named = await db.select({ id: agents.id }).from(agents).where(
        and(eq(agents.companyId, companyId), eq(agents.name, ref), isNull(agents.deletedAt))
    ).limit(2);
    if (named.length > 1) throw new Error(`Agent not found: the name "${ref}" is used by more than one agent; use its id`);
    const [agent] = named;

    if (agent) return agent.id;

    if (!options.autoCreate) {
        throw new Error(`Agent not found: ${ref}`);
    }

    // 3. Explicit fallback: auto-register this new agent string with a fresh UUID
    const [newAgent] = await db.insert(agents).values({
        companyId,
        name: ref,
        status: "online",
        role: "operator",
    }).returning();

    return newAgent.id;
}

/**
 * Resolves the agent a request acts as, enforcing token→agent binding.
 *
 * A company token bound to an agent (agent_id set) may only act as that agent:
 * a caller-supplied agentId that resolves to a different agent is rejected, and
 * when none is supplied the bound agent is used. Company-wide tokens (agent_id
 * null) keep the previous behaviour.
 */
export async function resolveBoundAgentId(
    companyId: string,
    companyToken: { agentId?: string | null },
    requestedAgentId: string | null | undefined,
): Promise<string | null> {
    const bound = companyToken.agentId || null;
    let acting: string | null;
    if (bound) {
        if (requestedAgentId) {
            const resolved = await resolveAgentId(companyId, requestedAgentId);
            if (resolved !== bound) {
                throw new Error("Access denied: this token is bound to a different agent");
            }
        }
        acting = bound;
    } else {
        acting = requestedAgentId ? await resolveAgentId(companyId, requestedAgentId) : null;
    }
    if (acting) await assertAgentTakesWork(companyId, acting, { status: 403 });
    return acting;
}

export async function resolveMcpActorContext(
    companyId: string,
    input: {
        agentId?: string | null;
        sessionId?: string | null;
        taskId?: string | null;
        tokenAgentId?: string | null;
    }
): Promise<McpActorContext> {
    let callerAgentId: string | null = null;

    if (input.agentId) {
        callerAgentId = await resolveAgentId(companyId, input.agentId);
    }

    // A token bound to an agent may only ever act as that agent, regardless of
    // the agentId the caller asserts in the request body.
    if (input.tokenAgentId) {
        if (callerAgentId && callerAgentId !== input.tokenAgentId) {
            throw new Error("Access denied: this token is bound to a different agent");
        }
        callerAgentId = callerAgentId || input.tokenAgentId;
    }

    if (input.sessionId) {
        const [session] = await db.select({
            id: agentSessions.id,
            agentId: agentSessions.agentId,
        }).from(agentSessions).where(and(
            eq(agentSessions.companyId, companyId),
            eq(agentSessions.id, input.sessionId),
        )).limit(1);

        if (!session) {
            throw new Error("Session not found");
        }

        if (callerAgentId && session.agentId !== callerAgentId) {
            throw new Error("Access denied: session does not belong to the requested agent");
        }

        callerAgentId = callerAgentId || session.agentId;
    }

    let task: McpTaskScopeContext | null = null;
    if (input.taskId) {
        const [taskRow] = await db.select({
            id: tasks.id,
            projectId: tasks.projectId,
            customerId: projects.customerId,
            assignedAgentId: tasks.assignedAgentId,
        }).from(tasks)
            .innerJoin(projects, eq(tasks.projectId, projects.id))
            .where(and(
                eq(tasks.companyId, companyId),
                eq(tasks.id, input.taskId),
                isNull(tasks.deletedAt),
                isNull(projects.deletedAt),
            ))
            .limit(1);

        if (!taskRow) {
            throw new Error("Task not found");
        }

        task = taskRow;
    }

    if (callerAgentId) await assertAgentTakesWork(companyId, callerAgentId, { status: 403 });
    return {
        callerAgentId,
        sessionId: input.sessionId || null,
        task,
    };
}

export async function logAudit(companyId: string, actorType: string, actorId: string | null, action: string, targetType: string, targetId: string, payload: JsonObject = {}) {
    await db.insert(auditLog).values({
        companyId,
        actorType,
        actorId,
        action,
        targetType,
        targetId,
        payloadJson: payload,
    }).execute().catch(console.error);
}

export async function notifyMcpEvent(companyId: string, payload: { type: string } & JsonObject) {
    // Broadcast via Postgres NOTIFY mcp_events
    // We escape single quotes in JSON string for SQL safety
    const jsonStr = JSON.stringify({ companyId, payload }).replace(/'/g, "''");
    await db.execute(sql`SELECT pg_notify('mcp_events', ${jsonStr})`);
}
