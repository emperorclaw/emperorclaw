import { test } from "node:test";
import assert from "node:assert/strict";
import {
    METER_VERSION,
    cachePricingSource,
    priceUsageCents,
    statusForRecomputedSpend,
} from "../../src/lib/billing";
import { reconcileFromLedger } from "../../src/lib/monthly-cost-reconcile";

// Courier's tariff as configured in llm_pricing (cents per 1M tokens).
const INPUT = 28;      // $0.28 / 1M fresh input
const OUTPUT = 42;     // $0.42 / 1M output
const CACHE_READ = 3;  // $0.03 / 1M prompt-cache read
const price = (args: { input: number; output: number; cacheRead?: number; cacheRate?: number | null }) =>
    priceUsageCents({
        inputTokens: args.input, outputTokens: args.output,
        inputCentsPer1M: INPUT, outputCentsPer1M: OUTPUT,
        cacheReadTokens: args.cacheRead ?? 0,
        cacheReadCentsPer1M: args.cacheRate === undefined ? CACHE_READ : args.cacheRate,
    });

test("meter v2 is the version that knows about cache reads", () => {
    assert.equal(METER_VERSION, 2);
});

test("fixture (a): one call of 1,921,719 prompt tokens with a 97% cache hit", () => {
    const input = 1_921_719;
    const cacheRead = Math.round(input * 0.97);
    const freshInput = input - cacheRead;
    const fixed = price({ input, output: 1_200, cacheRead });
    const oldMeter = price({ input, output: 1_200, cacheRead: 0, cacheRate: INPUT });
    // Old meter billed every cached token at the fresh-input rate.
    assert.equal(oldMeter, (input * INPUT + 1_200 * OUTPUT) / 1_000_000);
    assert.equal(fixed, (freshInput * INPUT + cacheRead * CACHE_READ + 1_200 * OUTPUT) / 1_000_000);
    assert.ok(fixed < oldMeter / 5, `expected a large drop, got ${fixed} vs ${oldMeter}`);
});

test("fixture (b): 30 calls, 1.77M prompt tokens, ~59k per call, no compaction", () => {
    const perCall = Math.round(1_770_000 / 30);
    let fixed = 0;
    let old = 0;
    for (let i = 0; i < 30; i += 1) {
        const cacheRead = Math.round(perCall * 0.9);   // steady session: high hit rate
        fixed += price({ input: perCall, output: 900, cacheRead });
        old += price({ input: perCall, output: 900, cacheRead: 0, cacheRate: INPUT });
    }
    assert.ok(Math.abs(perCall - 59_000) <= 100);
    assert.ok(fixed < old * 0.25, `expected cache pricing to cut the bill, got ${fixed} vs ${old}`);
});

test("fixture (c): 7 calls, 2.30M prompt tokens, ~328k per call, 3 compactions", () => {
    const perCall = Math.round(2_300_000 / 7);
    let fixed = 0;
    let old = 0;
    for (let i = 0; i < 7; i += 1) {
        const cacheRead = Math.round(perCall * 0.05);  // cold/compacted prompts: low hit rate
        fixed += price({ input: perCall, output: 1_100, cacheRead });
        old += price({ input: perCall, output: 1_100, cacheRead: 0, cacheRate: INPUT });
    }
    assert.ok(Math.abs(perCall - 328_570) <= 100);
    // A cold session is barely helped by cache pricing: it must not be over-corrected.
    assert.ok(fixed <= old);
    assert.ok(fixed > old * 0.9, `cold runs must stay close to their real cost, got ${fixed} vs ${old}`);
});

test("zero cache reads price exactly as before the fix (no regression)", () => {
    const args = { inputTokens: 12_345, outputTokens: 678, inputCentsPer1M: INPUT, outputCentsPer1M: OUTPUT };
    const legacy = (12_345 * INPUT + 678 * OUTPUT) / 1_000_000;
    assert.equal(priceUsageCents(args), legacy);
    assert.equal(priceUsageCents({ ...args, cacheReadTokens: 0, cacheWriteTokens: 0, cacheReadCentsPer1M: 3 }), legacy);
});

test("a cache rate that is not configured falls back to the input rate, and says so", () => {
    const priced = price({ input: 1_000_000, output: 0, cacheRead: 500_000, cacheRate: null });
    assert.equal(priced, (500_000 * INPUT + 500_000 * INPUT) / 1_000_000);
    assert.equal(cachePricingSource({ cacheReadTokens: 500_000, cacheReadCentsPer1M: null }), "input-rate-fallback");
    assert.equal(cachePricingSource({ cacheReadTokens: 500_000, cacheReadCentsPer1M: 3 }), "configured");
    assert.equal(cachePricingSource({ cacheReadTokens: 0 }), "none");
});

test("cache counts can never exceed the prompt total", () => {
    const priced = priceUsageCents({
        inputTokens: 1_000, outputTokens: 0, inputCentsPer1M: INPUT, outputCentsPer1M: OUTPUT,
        cacheReadTokens: 5_000, cacheReadCentsPer1M: CACHE_READ,
    });
    assert.equal(priced, (1_000 * CACHE_READ) / 1_000_000);
});

test("recomputed spend can clear a pause; the pause rule itself is unchanged", () => {
    // unchanged: nextBudgetStatus still pauses at 100% of the cap
    assert.equal(statusForRecomputedSpend({ spentCents: 50_000, budgetCents: 50_000 }), "paused");
    assert.equal(statusForRecomputedSpend({ spentCents: 40_000, budgetCents: 50_000 }), "warning");
    // corrected figure puts Courier back under the cap
    assert.equal(statusForRecomputedSpend({ spentCents: 8_600, budgetCents: 50_000 }), "active");
});

test("a legacy-meter pause is reconciled from the ledger and clears", () => {
    const out = reconcileFromLedger({
        reported: { cents: 8_600, runs: 29 },
        budgetCents: 50_000,
        currentStatus: "paused",
        pausedMeterVersion: 1,
    });
    assert.ok(out);
    assert.equal(out!.monthlyCostCents, 8_600);
    assert.equal(out!.budgetStatus, "active");
    assert.equal(out!.runs, 29);
});

test("a pause from the current meter is never silently cleared", () => {
    const out = reconcileFromLedger({
        reported: { cents: 8_600, runs: 29 },
        budgetCents: 5_000,          // genuinely over: 172%
        currentStatus: "paused",
        pausedMeterVersion: METER_VERSION,
    });
    assert.ok(out);
    assert.equal(out!.budgetStatus, "paused");
    // and a pause under the cap that the current meter produced is left alone
    const kept = reconcileFromLedger({
        reported: { cents: 8_600, runs: 29 }, budgetCents: 50_000,
        currentStatus: "paused", pausedMeterVersion: METER_VERSION,
    });
    assert.equal(kept!.budgetStatus, "paused");
});

test("no reported cost means no reconciliation: the spend is never zeroed on missing evidence", () => {
    assert.equal(reconcileFromLedger({
        reported: null, budgetCents: 50_000, currentStatus: "paused", pausedMeterVersion: 1,
    }), null);
});
