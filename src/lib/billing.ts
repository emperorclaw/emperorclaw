/**
 * Pure billing/budget helpers — the single source of truth for usage cost and
 * budget-status transitions. Kept free of DB/Next imports so it is trivially
 * unit-testable and cannot drift from the enforcement logic in the routes.
 */

export type BudgetStatus = "active" | "warning" | "paused";

/**
 * Version of the usage meter. v1 billed prompt-cache reads at the fresh-input
 * rate because it never received them; v2 takes them as a separate count and
 * prices them at the cache tariff. A pause stamped with an older version is a
 * metering error and is recomputed from the ledger on the next preflight.
 */
export const METER_VERSION = 2;

/**
 * Split a legacy total token count into input/output using an 80/20 estimate.
 * Used when a caller reports only `tokensUsed` without an input/output split.
 */
export function splitLegacyTokens(total: number): { inputTokens: number; outputTokens: number } {
    const t = Math.max(0, total || 0);
    return {
        inputTokens: Math.round(t * 0.8),
        outputTokens: Math.round(t * 0.2),
    };
}

/**
 * Cost in cents for a usage sample, preserving fractional cents.
 *
 * Prices are stored as **cents per 1,000,000 tokens** (e.g. 250 = $2.50 / 1M).
 * costCents = (inputTokens * inputCentsPer1M + outputTokens * outputCentsPer1M) / 1e6
 */
export function priceUsageCents(args: {
    inputTokens: number;
    outputTokens: number;
    inputCentsPer1M: number;
    outputCentsPer1M: number;
    /** Prompt-cache reads: a subset of inputTokens, never charged as fresh input. */
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    cacheReadCentsPer1M?: number | null;
    cacheWriteCentsPer1M?: number | null;
}): number {
    const inputTokens = Math.max(0, args.inputTokens || 0);
    const outputTokens = Math.max(0, args.outputTokens || 0);
    const inputCentsPer1M = Math.max(0, args.inputCentsPer1M || 0);
    const outputCentsPer1M = Math.max(0, args.outputCentsPer1M || 0);
    const cacheReadTokens = Math.min(inputTokens, Math.max(0, args.cacheReadTokens || 0));
    const cacheWriteTokens = Math.min(inputTokens - cacheReadTokens, Math.max(0, args.cacheWriteTokens || 0));
    const freshInputTokens = inputTokens - cacheReadTokens - cacheWriteTokens;
    // No cache tariff on the row: price the cached share at the input rate, which
    // is what the fallback means and why the caller also records cachePricing.
    const cacheReadCentsPer1M = args.cacheReadCentsPer1M ?? inputCentsPer1M;
    const cacheWriteCentsPer1M = args.cacheWriteCentsPer1M ?? inputCentsPer1M;
    return (freshInputTokens * inputCentsPer1M
        + cacheReadTokens * cacheReadCentsPer1M
        + cacheWriteTokens * cacheWriteCentsPer1M
        + outputTokens * outputCentsPer1M) / 1_000_000;
}

/** Whether cached prompt tokens were priced at their own tariff or the input rate. */
export function cachePricingSource(args: {
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    cacheReadCentsPer1M?: number | null;
    cacheWriteCentsPer1M?: number | null;
}): "none" | "configured" | "input-rate-fallback" {
    const cached = (args.cacheReadTokens || 0) + (args.cacheWriteTokens || 0);
    if (cached <= 0) return "none";
    const readConfigured = args.cacheReadCentsPer1M !== null && args.cacheReadCentsPer1M !== undefined
        && (args.cacheReadTokens || 0) > 0;
    const writeConfigured = args.cacheWriteCentsPer1M !== null && args.cacheWriteCentsPer1M !== undefined
        && (args.cacheWriteTokens || 0) > 0;
    const readMissing = (args.cacheReadTokens || 0) > 0 && !readConfigured;
    const writeMissing = (args.cacheWriteTokens || 0) > 0 && !writeConfigured;
    return readMissing || writeMissing ? "input-rate-fallback" : "configured";
}

/**
 * Status for a spend recomputed from the ledger. Unlike nextBudgetStatus this is
 * not monotonic: a pause produced by an older meter must be able to clear once
 * the corrected figure is in. Only call it for a pause whose meter version is
 * older than METER_VERSION (or for a fresh reconciliation of the current month).
 */
export function statusForRecomputedSpend(args: {
    spentCents: number;
    budgetCents: number;
}): BudgetStatus {
    const budgetCents = args.budgetCents || 0;
    if (budgetCents <= 0) return "active";
    const pct = Math.max(0, args.spentCents || 0) / budgetCents;
    if (pct >= 1.0) return "paused";
    if (pct >= 0.8) return "warning";
    return "active";
}

/**
 * Next budget status given spend vs limit. Monotonic escalation:
 *   - budget <= 0  → unlimited, status unchanged
 *   - spend >= 100% → paused (from any non-paused state)
 *   - spend >= 80%  → warning (only escalates from active)
 *   - otherwise      → unchanged
 *
 * Used by both runtime preflight and POST /api/mcp/agents/report-usage.
 */
export function nextBudgetStatus(args: {
    spentCents: number;
    budgetCents: number;
    current: BudgetStatus;
}): BudgetStatus {
    const { current } = args;
    const budgetCents = args.budgetCents || 0;
    const spentCents = args.spentCents || 0;
    if (budgetCents <= 0) return current; // unlimited — no enforcement
    const pct = spentCents / budgetCents;
    if (pct >= 1.0 && current !== "paused") return "paused";
    if (pct >= 0.8 && current === "active") return "warning";
    return current;
}
