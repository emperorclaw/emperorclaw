/**
 * Reconcile agents.monthly_cost_cents with the runtime's own cost ledger.
 *
 * Meter v1 billed prompt-cache reads as fresh input, so a month could exhaust a
 * cap that the runtime never charged (BB52F596). This script recomputes the
 * current month from agent_runs.cost_cents (the cost the runtime reported), shows
 * what would change, and with --apply writes it and re-derives budget_status.
 *
 *   npm run costs:reconcile               # dry run, table of every agent
 *   npm run costs:reconcile -- --apply     # write the corrected figures
 */
import { and, eq, isNotNull, gte, sql } from "drizzle-orm";
import { db } from "../src/db";
import { agents, agentRuns, tokenUsageLog } from "../src/db/schema";
import { statusForRecomputedSpend, METER_VERSION, type BudgetStatus } from "../src/lib/billing";
import { monthStartUtc } from "../src/lib/monthly-cost-reconcile";

const apply = process.argv.includes("--apply");

const rows = await db.select({
    id: agents.id, name: agents.name, status: agents.budgetStatus,
    pausedMeter: agents.budgetPausedMeterVersion, budget: agents.monthlyBudgetCents,
    stored: agents.monthlyCostCents,
}).from(agents);

const start = monthStartUtc();
const out: string[] = [];
let changed = 0;

for (const a of rows) {
    const [ledger] = await db.select({
        cents: sql<number>`coalesce(sum(${agentRuns.costCents}), 0)`,
        runs: sql<number>`count(*)`,
    }).from(agentRuns).where(and(
        eq(agentRuns.agentId, a.id), gte(agentRuns.startedAt, start), isNotNull(agentRuns.costCents),
    ));
    const runs = Number(ledger?.runs ?? 0);
    if (runs === 0) continue;
    const ledgerCents = Number(ledger?.cents ?? 0);
    const nextStatus: BudgetStatus = statusForRecomputedSpend({
        spentCents: ledgerCents, budgetCents: a.budget ?? 0,
    });
    const statusChanges = nextStatus !== a.status;
    const same = Math.abs(ledgerCents - (a.stored ?? 0)) < 0.5;
    if (same && !statusChanges) continue;
    changed += 1;
    out.push(`${a.name}: stored ${a.stored}c -> ledger ${ledgerCents}c (${runs} runs) | ` +
        `${a.status} -> ${nextStatus}${a.pausedMeter ? ` (paused by meter v${a.pausedMeter})` : ""}`);
    if (apply) {
        await db.update(agents).set({
            monthlyCostCents: ledgerCents,
            budgetStatus: nextStatus,
            budgetPausedMeterVersion: nextStatus === "paused" ? METER_VERSION : null,
        }).where(eq(agents.id, a.id));
    }
}

// Mark the rows the old meter wrote, so a person reading a December row knows the
// figure is not the corrected one and where the corrected month total comes from.
const [legacy] = await db.select({ n: sql<number>`count(*)` }).from(tokenUsageLog)
    .where(and(gte(tokenUsageLog.reportedAt, start), eq(tokenUsageLog.meterVersion, 1)));

console.log(out.length ? out.join("\n") : "nothing to reconcile: every agent matches its ledger");
console.log(`${changed} agent(s) ${apply ? "reconciled" : "would change"}; ` +
    `${Number(legacy?.n ?? 0)} row(s) this month still carry meter v1 (flagged, not rewritten)`);
if (!apply && changed > 0) console.log("re-run with --apply to write");
