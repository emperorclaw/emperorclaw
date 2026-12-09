/**
 * Replay a month of runs through meter v1 and meter v2 and compare with what the
 * runtime actually reported (agent_runs.cost_cents). Evidence for BB52F596.
 *
 *   npx tsx scripts/replay-meter-v2.ts rows.json
 *
 * rows.json: { prices: [{model, inputCentsPer1M, outputCentsPer1M, cacheReadCentsPer1M?}],
 *              rows: [{model, inputTokens, outputTokens, cacheReadTokens, reportedCents}] }
 */
import { readFileSync } from "node:fs";
import { priceUsageCents } from "../src/lib/billing";

type Price = { model: string; inputCentsPer1M: number; outputCentsPer1M: number; cacheReadCentsPer1M?: number | null };
type Row = { model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; reportedCents: number };

const payload = JSON.parse(readFileSync(process.argv[2], "utf8")) as { prices: Price[]; rows: Row[] };
const priceFor = (model: string) => payload.prices.find((p) => p.model === model);

let v1 = 0, v2 = 0, cached = 0, freshTokens = 0, reported = 0;
for (const row of payload.rows) {
    const p = priceFor(row.model);
    if (!p) throw new Error(`no price for ${row.model}`);
    const shared = { inputTokens: row.inputTokens, outputTokens: row.outputTokens,
        inputCentsPer1M: p.inputCentsPer1M, outputCentsPer1M: p.outputCentsPer1M };
    v1 += priceUsageCents(shared);                                     // cache billed as fresh input
    v2 += priceUsageCents({ ...shared, cacheReadTokens: row.cacheReadTokens,
        cacheReadCentsPer1M: p.cacheReadCentsPer1M ?? null });
    cached += row.cacheReadTokens;
    freshTokens += row.inputTokens - row.cacheReadTokens;
    reported += row.reportedCents;
}
const pct = (a: number, b: number) => `${(((a - b) / b) * 100).toFixed(1)}%`;
console.log(`runs ${payload.rows.length}`);
console.log(`prompt tokens ${freshTokens + cached} = ${cached} cached (${(100 * cached / (freshTokens + cached)).toFixed(1)}%) + ${freshTokens} fresh`);
console.log(`meter v1 ${v1.toFixed(2)}c  meter v2 ${v2.toFixed(2)}c  reported ${reported.toFixed(2)}c`);
console.log(`v1 error ${pct(v1, reported)} over reported; v2 error ${pct(v2, reported)} over reported`);
