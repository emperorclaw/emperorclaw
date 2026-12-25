/**
 * What a company token is for, so Settings can group a long list: an agent's
 * own key, an app someone signed in to (Claude, ChatGPT…), a screen's read-only
 * key, or anything a person made by hand (scripts, other platforms).
 */
export type TokenKind = "agent" | "app" | "screen" | "other";

/** The order the groups are shown in. */
export const TOKEN_KINDS: readonly TokenKind[] = ["agent", "app", "screen", "other"];

type TokenLike = { name: string; scope: string; agentId?: string | null };

export const OAUTH_TOKEN_PREFIX = "oauth:";
/** Names Emperor gives the keys it makes for agents; most also carry an agentId. */
const AGENT_TOKEN_NAME = /^(runtime:|host-provision:)|-local-setup$/;

export function tokenKind(token: TokenLike): TokenKind {
    if (token.scope === "read_only") return "screen";
    // The name alone is not enough: a requests-only token never came from signing in.
    if (token.name.startsWith(OAUTH_TOKEN_PREFIX) && token.scope === "mcp_full" && !token.agentId) return "app";
    if (token.agentId || AGENT_TOKEN_NAME.test(token.name)) return "agent";
    return "other";
}

/** "oauth:Claude" → "Claude". */
export function appNameOf(tokenName: string): string {
    return tokenName.startsWith(OAUTH_TOKEN_PREFIX) ? tokenName.slice(OAUTH_TOKEN_PREFIX.length).trim() || tokenName : tokenName;
}

const DAY_MS = 86_400_000;
export const TOKEN_IDLE_DAYS = 60;
/** A new key gets this long to be used before it is called unused. */
const TOKEN_GRACE_DAYS = 7;

/** "idle": not used for two months; "never": made over a week ago and never used. */
export function tokenIdle(token: { createdAt: string; lastUsedAt: string | null }, now: number): "idle" | "never" | null {
    if (token.lastUsedAt) return now - Date.parse(token.lastUsedAt) > TOKEN_IDLE_DAYS * DAY_MS ? "idle" : null;
    return now - Date.parse(token.createdAt) > TOKEN_GRACE_DAYS * DAY_MS ? "never" : null;
}

/** Installations can stretch token life to decades (EMPEROR_CLAW_TOKEN_TTL_DAYS): a date that far off is noise. */
export function tokenExpiryMatters(expiresAt: string, now: number): boolean {
    const at = Date.parse(expiresAt);
    return Number.isFinite(at) && at - now < 10 * 365 * DAY_MS;
}
