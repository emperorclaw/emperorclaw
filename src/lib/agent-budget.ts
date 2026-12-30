import { and, eq, isNull, inArray } from "drizzle-orm";
import { pricingModelRefs } from "@/lib/pricing-model-refs";
import { db } from "@/db";
import { agents, llmPricing } from "@/db/schema";
import { nextBudgetStatus, METER_VERSION, type BudgetStatus } from "@/lib/billing";
import { reconcileFromLedger, sumReportedCostCents } from "@/lib/monthly-cost-reconcile";
import { agentStandstill } from "@/lib/agent-operating-state";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Serialize month rollover, spend increments and status changes per agent. */
export async function lockAgentBudget(tx: Transaction, companyId: string, agentId: string) {
    const [agent] = await tx.select().from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId), isNull(agents.deletedAt)))
        .for("update").limit(1);
    if (!agent) return null;
    const month = new Date().toISOString().slice(0, 7);
    if (agent.lastResetMonth !== month) {
        const reset = agent.lastResetMonth ? {
            monthlyTokenUsage: 0, monthlyCostCents: 0, budgetStatus: "active",
        } : {};
        // Individual usage rows already preserve the previous month's history.
        await tx.update(agents).set({ ...reset, lastResetMonth: month }).where(eq(agents.id, agentId));
        Object.assign(agent, reset, { lastResetMonth: month });
    }
    return agent;
}

/** Never substitute the cheapest provider model for an unknown model. */
export async function lookupUsagePricing(tx: Transaction, model: string) {
    const refs = pricingModelRefs(model);
    if (!refs.length) return null;
    const rows = await tx.select().from(llmPricing)
        .where(and(inArray(llmPricing.model, refs), eq(llmPricing.active, true)));
    for (const ref of refs) {
        const matches = rows.filter((row) => row.model === ref);
        if (!matches.length) continue;
        // Conflicting tariffs for an ambiguous model must remain unpriced.
        if (matches.some((row) => row.inputPricePer1k !== matches[0].inputPricePer1k || row.outputPricePer1k !== matches[0].outputPricePer1k)) return null;
        return matches[0];
    }
    return null;
}

export async function readAgentBudget(companyId: string, agentId: string) {
    return db.transaction(async (tx) => {
        const agent = await lockAgentBudget(tx, companyId, agentId);
        if (!agent) return null;
        const pricing = agent.llmModel ? await lookupUsagePricing(tx, agent.llmModel) : null;
        let monthlyCostCents = agent.monthlyCostCents;
        let budgetStatus = nextBudgetStatus({
            spentCents: monthlyCostCents,
            budgetCents: agent.monthlyBudgetCents ?? 0,
            current: agent.budgetStatus as BudgetStatus,
        });
        // A pause stamped by an older meter is a metering error, not a spend: recompute
        // the month from the runtime's own cost ledger before blocking the agent again.
        const fromOlderMeter = agent.budgetStatus === "paused"
            && (agent.budgetPausedMeterVersion ?? 1) < METER_VERSION;
        if (fromOlderMeter) {
            const reported = await sumReportedCostCents(tx, agentId);
            const reconciled = reconcileFromLedger({
                reported,
                budgetCents: agent.monthlyBudgetCents ?? 0,
                currentStatus: agent.budgetStatus as BudgetStatus,
                pausedMeterVersion: agent.budgetPausedMeterVersion ?? 1,
            });
            if (reconciled) {
                monthlyCostCents = reconciled.monthlyCostCents;
                budgetStatus = reconciled.budgetStatus;
                await tx.update(agents).set({
                    monthlyCostCents, budgetStatus,
                    budgetPausedMeterVersion: budgetStatus === "paused" ? METER_VERSION : null,
                }).where(eq(agents.id, agentId));
                console.info(`budget reconcile ${agentId}: ledger ${reconciled.runs} runs -> ` +
                    `${monthlyCostCents}c, status ${budgetStatus} (was paused by meter v${agent.budgetPausedMeterVersion ?? 1})`);
            } else {
                // Nothing reported to reconcile against: keep the pause, but stamp it so
                // it reads as seen by the current meter instead of a metering error.
                await tx.update(agents).set({ budgetPausedMeterVersion: METER_VERSION })
                    .where(eq(agents.id, agentId));
            }
        } else if (budgetStatus !== agent.budgetStatus) {
            await tx.update(agents).set({ budgetStatus }).where(eq(agents.id, agentId));
        }
        // A person's pause and the budget meter stay separate causes. The meter
        // never writes operating_state; only this read combines both.
        const standstill = agentStandstill({ operatingState: agent.operatingState, budgetStatus });
        // Return only the fields needed by runtime guards, never credentials.
        return {
            id: agent.id, monthlyBudgetCents: agent.monthlyBudgetCents ?? 0,
            monthlyCostCents, monthlyTokenUsage: agent.monthlyTokenUsage,
            lastResetMonth: agent.lastResetMonth, budgetStatus,
            operatingState: agent.operatingState,
            executionAllowed: standstill === null && ((agent.monthlyBudgetCents ?? 0) <= 0 || Boolean(pricing)),
            budgetBlockReason: standstill === "deactivated" ? "Deactivated"
                : standstill === "paused" ? "Paused by a person"
                : standstill === "budget"
                    ? ((fromOlderMeter || agent.budgetPausedMeterVersion === METER_VERSION)
                        ? "Budget exhausted (meter v2: month recomputed from the runtime cost ledger)"
                        : "Budget exhausted")
                    : (agent.monthlyBudgetCents ?? 0) > 0 && !pricing ? "Active model pricing required for capped agents" : null,
        };
    });
}
