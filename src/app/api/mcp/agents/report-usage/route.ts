import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken, resolveBoundAgentId } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { db } from "@/db";
import { agents, tokenUsageLog } from "@/db/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { lockAgentBudget, lookupUsagePricing } from "@/lib/agent-budget";
import { splitLegacyTokens, priceUsageCents, cachePricingSource, nextBudgetStatus, METER_VERSION, type BudgetStatus } from "@/lib/billing";

const reportSchema = z.object({
    agentId: z.string().min(1),
    tokensUsed: z.number().int().min(0).optional(),       // legacy
    model: z.string().optional(),                           // which model
    inputTokens: z.number().int().min(0).optional(),        // prompt tokens, cached ones included
    outputTokens: z.number().int().min(0).optional(),       // output token count
    cacheReadTokens: z.number().int().min(0).optional(),    // prompt-cache reads (part of inputTokens)
    cacheWriteTokens: z.number().int().min(0).optional(),   // prompt-cache writes (part of inputTokens)
});

/**
 * POST /api/mcp/agents/report-usage
 *
 * Model-aware cost tracking:
 * - Legacy: { agentId, tokensUsed } → splits 80/20, uses agent's configured model
 * - Full: { agentId, model, inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens? }
 *   → exact pricing, with prompt-cache reads priced at the cache tariff (meter v2)
 *
 * Calculates cost from llm_pricing, logs to token_usage_log,
 * and enforces budget limits (warning at 80%, paused at 100%).
 */
export async function POST(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) return mcpAuthErrorResponse(auth);
    const companyId = auth.companyToken!.companyId;

    try {
        const body = await req.json();
        const parsed = reportSchema.safeParse(body);
        if (!parsed.success) return NextResponse.json({ error: "agentId and token count required" }, { status: 400 });

        const { agentId, tokensUsed, model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = parsed.data;

        // A token bound to an agent may only report usage for that agent.
        let effectiveAgentId: string;
        try {
            effectiveAgentId = (await resolveBoundAgentId(companyId, auth.companyToken!, agentId))!;
        } catch (err) {
            const msg = err instanceof Error ? err.message : "Access denied";
            return NextResponse.json({ error: msg }, { status: msg.startsWith("Access denied") ? 403 : 404 });
        }

        return await db.transaction(async (tx) => {
            const agent = await lockAgentBudget(tx, companyId, effectiveAgentId);
            if (!agent) return NextResponse.json({ error: "Agent not found" }, { status: 404 });
            const hasSplit = inputTokens !== undefined || outputTokens !== undefined;
            const split = hasSplit ? { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 }
                : splitLegacyTokens(tokensUsed ?? 0);
            const totalTokens = split.inputTokens + split.outputTokens;
            // Price the reported runtime model without overwriting admin configuration.
            const pricingLookupModel = model || agent.llmModel || "";
            const pricing = totalTokens > 0 ? await lookupUsagePricing(tx, pricingLookupModel) : null;
            // Only an agent with a budget needs a price to enforce it. Unbudgeted
            // agents (the default for auto-registered bridges, which start with no
            // model configured) must still record usage — otherwise the first turn
            // returns 422, the bridge retains the sample, and the preflight budget
            // check then blocks every later turn, wedging the agent permanently.
            if (totalTokens > 0 && !pricing && (agent.monthlyBudgetCents ?? 0) > 0) {
                // Keep the sample unacknowledged so bridges retain it and stop dispatching.
                return NextResponse.json({ error: "Active pricing required for reported model", model: pricingLookupModel }, { status: 422 });
            }
            const cacheSplit = hasSplit
                ? { cacheReadTokens: cacheReadTokens ?? 0, cacheWriteTokens: cacheWriteTokens ?? 0 }
                : { cacheReadTokens: 0, cacheWriteTokens: 0 };
            const costCents = pricing ? priceUsageCents({
                ...split, ...cacheSplit, inputCentsPer1M: pricing.inputPricePer1k,
                outputCentsPer1M: pricing.outputPricePer1k,
                cacheReadCentsPer1M: pricing.cacheReadPricePer1k,
                cacheWriteCentsPer1M: pricing.cacheWritePricePer1k,
            }) : 0;
            const cachePricing = cachePricingSource({
                ...cacheSplit,
                cacheReadCentsPer1M: pricing?.cacheReadPricePer1k ?? null,
                cacheWriteCentsPer1M: pricing?.cacheWritePricePer1k ?? null,
            });
            const monthlyTokenUsage = agent.monthlyTokenUsage + totalTokens;
            const monthlyCostCents = agent.monthlyCostCents + costCents;
            const budgetStatus = nextBudgetStatus({
                spentCents: monthlyCostCents, budgetCents: agent.monthlyBudgetCents ?? 0,
                current: agent.budgetStatus as BudgetStatus,
            });
            const budgetPausedMeterVersion = budgetStatus === "paused"
                ? (agent.budgetStatus === "paused" ? agent.budgetPausedMeterVersion : METER_VERSION)
                : null;
            await tx.update(agents).set({ monthlyTokenUsage, monthlyCostCents, budgetStatus, budgetPausedMeterVersion })
                .where(eq(agents.id, effectiveAgentId));
            if (totalTokens > 0) {
                await tx.insert(tokenUsageLog).values({ companyId, agentId: effectiveAgentId, model: pricing?.model ?? pricingLookupModel,
                    ...split, ...cacheSplit, meterVersion: METER_VERSION, costCents });
            }
            return NextResponse.json({ ok: true, agentId: effectiveAgentId, monthlyTokenUsage, monthlyCostCents,
                budgetStatus, model: pricingLookupModel, costCents, pricingStatus: pricing ? "priced" : "unpriced",
                meterVersion: METER_VERSION, cachePricing });
        });
    } catch (error) {
        console.error("report-usage error:", error);
        return NextResponse.json({ error: "Internal error" }, { status: 500 });
    }
}
