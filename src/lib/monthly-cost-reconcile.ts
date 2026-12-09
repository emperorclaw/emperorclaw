import { and, eq, gte, isNotNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { agentRuns } from "@/db/schema";
import { METER_VERSION, statusForRecomputedSpend, type BudgetStatus } from "@/lib/billing";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** First instant of the current UTC month: the window lastResetMonth resets on. */
export function monthStartUtc(now: Date = new Date()): Date {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
}

/**
 * Cost the runtime itself reported for an agent this month (agent_runs.cost_cents).
 *
 * This is the ledger the corrected meter is reconciled against: the runtime knows
 * the prompt-cache split of each call, the API-side accumulator historically did
 * not. Returns null when nothing was reported, so callers never zero a spend on
 * missing evidence.
 */
export async function sumReportedCostCents(
    tx: Transaction, agentId: string, now: Date = new Date(),
): Promise<{ cents: number; runs: number } | null> {
    const [row] = await tx.select({
        cents: sql<number>`coalesce(sum(${agentRuns.costCents}), 0)`,
        runs: sql<number>`count(*)`,
    }).from(agentRuns).where(and(
        eq(agentRuns.agentId, agentId),
        gte(agentRuns.startedAt, monthStartUtc(now)),
        isNotNull(agentRuns.costCents),
    ));
    const runs = Number(row?.runs ?? 0);
    // No runs, or runs that carry no charge at all: the ledger cannot correct a spend,
    // and zeroing it would clear a real pause. Leave the decision to a person.
    if (runs === 0 || Number(row?.cents ?? 0) <= 0) return null;
    return { cents: Number(row?.cents ?? 0), runs };
}

export type ReconciledBudget = {
    monthlyCostCents: number;
    budgetStatus: BudgetStatus;
    runs: number;
    /** True when the pause was produced by an older meter and cleared (or narrowed). */
    pausedByLegacyMeter: boolean;
};

/**
 * Recompute a paused agent's month from the ledger when that pause came from a
 * meter older than METER_VERSION (cache reads billed as fresh input, BB52F596).
 * Returns null when there is nothing to reconcile (no reported runs), in which
 * case the caller keeps the pause but marks it as seen by the current meter.
 */
export function reconcileFromLedger(args: {
    reported: { cents: number; runs: number } | null;
    budgetCents: number;
    currentStatus: BudgetStatus;
    pausedMeterVersion: number | null;
}): ReconciledBudget | null {
    if (!args.reported) return null;
    const legacyPause = args.currentStatus === "paused"
        && (args.pausedMeterVersion ?? 1) < METER_VERSION;
    const status = legacyPause
        ? statusForRecomputedSpend({ spentCents: args.reported.cents, budgetCents: args.budgetCents })
        : args.currentStatus;
    return {
        monthlyCostCents: args.reported.cents,
        budgetStatus: status,
        runs: args.reported.runs,
        pausedByLegacyMeter: legacyPause && status === "paused",
    };
}
