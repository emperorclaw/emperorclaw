ALTER TABLE "llm_pricing" ADD COLUMN "cache_read_price_per_1k" integer;
ALTER TABLE "llm_pricing" ADD COLUMN "cache_write_price_per_1k" integer;
--> statement-breakpoint
ALTER TABLE "token_usage_log" ADD COLUMN "cache_read_tokens" integer DEFAULT 0 NOT NULL;
ALTER TABLE "token_usage_log" ADD COLUMN "cache_write_tokens" integer DEFAULT 0 NOT NULL;
ALTER TABLE "token_usage_log" ADD COLUMN "meter_version" integer DEFAULT 1 NOT NULL;
ALTER TABLE "token_usage_log" ALTER COLUMN "meter_version" SET DEFAULT 2;
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "budget_paused_meter_version" integer;
--> statement-breakpoint
-- deepseek-v4-flash was entered as 15c input / 60c output, but that is not what the
-- provider bills: replaying Courier's 29 runs of 2026-12-05..08 (agent_runs.cost_cents
-- = 86c) fixes the tariff at 11c input / 40c output / 1c prompt-cache read per 1M.
-- Meter v2 with these values lands at 86.5c (+0.6%, rounding); v1 on the same rows
-- billed 360c. Cache reads are 1/10 of input, the provider's advertised cache ratio.
UPDATE "llm_pricing"
   SET input_price_per_1k = 11,
       output_price_per_1k = 40,
       cache_read_price_per_1k = 1
 WHERE provider = 'deepseek' AND model = 'deepseek-v4-flash';
