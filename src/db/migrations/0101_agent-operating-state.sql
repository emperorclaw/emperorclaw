ALTER TABLE "agents" ADD COLUMN "operating_state" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "operating_state_changed_at" timestamp;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "operating_state_changed_by" uuid;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "operating_state_reason" text;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_operating_state_changed_by_users_id_fk" FOREIGN KEY ("operating_state_changed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_operating_state_check" CHECK ("agents"."operating_state" IN ('active', 'paused', 'deactivated'));--> statement-breakpoint
-- Before this column existed a person's pause wrote budget_status = 'paused'. A paused
-- row with no budget, or spent less than its budget, was paused by a person: move it to
-- operating_state. The meter stamp does not tell the two apart: the runtime's preflight
-- stamped a person's pause too. Every other row stays as the meter left it.
UPDATE "agents"
   SET "operating_state" = 'paused',
       "budget_status" = 'active',
       "budget_paused_meter_version" = NULL,
       "operating_state_changed_at" = now()
 WHERE "budget_status" = 'paused'
   AND ("monthly_budget_cents" IS NULL
        OR "monthly_budget_cents" <= 0
        OR coalesce("monthly_cost_cents", 0) < "monthly_budget_cents");