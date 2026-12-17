CREATE TABLE "collections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"plural_name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"icon" text,
	"fields_json" jsonb DEFAULT '[]' NOT NULL,
	"title_field" text NOT NULL,
	"stage_field" text,
	"scope_type" text DEFAULT 'company' NOT NULL,
	"scope_id" uuid,
	"pack_key" text,
	"pack_version" integer,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by_type" text NOT NULL,
	"created_by_id" uuid,
	"updated_by_type" text NOT NULL,
	"updated_by_id" uuid,
	"archived_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "collections_scope_type_check" CHECK ("collections"."scope_type" IN ('company', 'customer', 'project'))
);
--> statement-breakpoint
CREATE TABLE "record_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" uuid,
	"diff_json" jsonb,
	"note_text" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "record_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"target_type" text NOT NULL,
	"target_id" uuid NOT NULL,
	"relation" text DEFAULT '' NOT NULL,
	"created_by_type" text NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "record_links_target_type_check" CHECK ("record_links"."target_type" IN ('record', 'task', 'project', 'customer', 'artifact', 'knowledge_note', 'thread'))
);
--> statement-breakpoint
CREATE TABLE "records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"collection_id" uuid NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"stage" text,
	"data_json" jsonb DEFAULT '{}' NOT NULL,
	"customer_id" uuid,
	"project_id" uuid,
	"owner_type" text NOT NULL,
	"owner_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by_type" text NOT NULL,
	"created_by_id" uuid,
	"updated_by_type" text NOT NULL,
	"updated_by_id" uuid,
	"archived_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "records_owner_type_check" CHECK ("records"."owner_type" IN ('user', 'agent'))
);
--> statement-breakpoint
ALTER TABLE "collections" ADD CONSTRAINT "collections_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_events" ADD CONSTRAINT "record_events_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_events" ADD CONSTRAINT "record_events_record_id_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_links" ADD CONSTRAINT "record_links_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "record_links" ADD CONSTRAINT "record_links_record_id_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "records" ADD CONSTRAINT "records_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "records" ADD CONSTRAINT "records_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."collections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "records" ADD CONSTRAINT "records_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "records" ADD CONSTRAINT "records_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "collections_company_key_unique" ON "collections" USING btree ("company_id","key") WHERE "collections"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX "record_events_record_created_idx" ON "record_events" USING btree ("record_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "record_links_unique" ON "record_links" USING btree ("record_id","target_type","target_id","relation");--> statement-breakpoint
CREATE INDEX "record_links_target_idx" ON "record_links" USING btree ("company_id","target_type","target_id");--> statement-breakpoint
CREATE INDEX "records_collection_updated_idx" ON "records" USING btree ("company_id","collection_id","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "records_collection_stage_idx" ON "records" USING btree ("collection_id","stage");--> statement-breakpoint
CREATE INDEX "records_data_gin_idx" ON "records" USING gin ("data_json" jsonb_path_ops);--> statement-breakpoint
-- Global search over records (lib/search.ts), the same pattern as migration
-- 0064: a generated tsvector (title first, then every string in data_json),
-- not declared in schema.ts so select()/returning() never ship it.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgname = 'emperor_search') THEN
        ALTER TABLE "records" ADD COLUMN IF NOT EXISTS "search_vector" tsvector GENERATED ALWAYS AS (
            setweight(to_tsvector('emperor_search'::regconfig, coalesce("title", '')), 'A')
            || setweight(jsonb_to_tsvector('emperor_search'::regconfig, "data_json", '["string"]'), 'C')
        ) STORED;
    END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'records' AND column_name = 'search_vector') THEN
        CREATE INDEX IF NOT EXISTS "records_search_idx" ON "records" USING gin ("search_vector");
    END IF;
END $$;
