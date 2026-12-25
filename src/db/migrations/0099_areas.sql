CREATE TABLE "area_types" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"plural_name" text NOT NULL,
	"icon" text,
	"default_access" text DEFAULT 'everyone' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"archived_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "pipeline_firings" (
	"pipeline_id" uuid NOT NULL,
	"key" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "pipeline_firings_pipeline_id_key_pk" PRIMARY KEY("pipeline_id","key")
);
--> statement-breakpoint
CREATE TABLE "project_areas" (
	"project_id" uuid NOT NULL,
	"area_id" uuid NOT NULL,
	"company_id" uuid NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "project_areas_project_id_area_id_pk" PRIMARY KEY("project_id","area_id")
);
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "access" text DEFAULT 'everyone' NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "access_json" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "about_note_id" uuid;--> statement-breakpoint
ALTER TABLE "area_types" ADD CONSTRAINT "area_types_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipeline_firings" ADD CONSTRAINT "pipeline_firings_pipeline_id_pipelines_id_fk" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipelines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_areas" ADD CONSTRAINT "project_areas_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_areas" ADD CONSTRAINT "project_areas_area_id_customers_id_fk" FOREIGN KEY ("area_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_areas" ADD CONSTRAINT "project_areas_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "area_types_company_key_unique" ON "area_types" USING btree ("company_id","key");--> statement-breakpoint
CREATE INDEX "project_areas_area_idx" ON "project_areas" USING btree ("company_id","area_id");--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_access_check" CHECK ("customers"."access" IN ('everyone', 'only'));--> statement-breakpoint
-- What was written about a client or product becomes its "About" note in the
-- Knowledge Base, read by whoever works on it. customers.notes stays as it was.
UPDATE "customers" SET "about_note_id" = gen_random_uuid() WHERE btrim(coalesce("notes", '')) <> '' AND "about_note_id" IS NULL;--> statement-breakpoint
INSERT INTO "scoped_resources" ("id", "company_id", "scope_type", "scope_id", "provider", "resource_type", "name", "path", "config_text", "status", "is_shared", "inject", "summary", "ownership")
SELECT c."about_note_id", c."company_id", 'customer', c."id", 'knowledge', 'knowledge_base', 'About ' || c."name", 'About', c."notes", 'active', true, 'always', left(btrim(regexp_replace(c."notes", '\s+', ' ', 'g')), 140), 'managed'
FROM "customers" c WHERE c."about_note_id" IS NOT NULL AND c."deleted_at" IS NULL
ON CONFLICT DO NOTHING;--> statement-breakpoint
UPDATE "customers" SET "about_note_id" = NULL WHERE "deleted_at" IS NOT NULL;--> statement-breakpoint
INSERT INTO "resource_versions" ("company_id", "resource_id", "config_text", "change_summary", "created_by_type")
SELECT c."company_id", c."about_note_id", c."notes", 'Moved from the client description', 'system'
FROM "customers" c WHERE c."about_note_id" IS NOT NULL;--> statement-breakpoint
-- A row is filed by its first client/project field. Older rows of lists that
-- had one but were not filed get the same treatment.
WITH f AS (
  SELECT col."id" AS collection_id,
    (SELECT e.v->>'key' FROM jsonb_array_elements(col."fields_json") WITH ORDINALITY e(v, n) WHERE e.v->>'type' = 'customer' AND coalesce(e.v->>'multiple', 'false') <> 'true' ORDER BY e.n LIMIT 1) AS customer_key,
    (SELECT e.v->>'key' FROM jsonb_array_elements(col."fields_json") WITH ORDINALITY e(v, n) WHERE e.v->>'type' = 'project' AND coalesce(e.v->>'multiple', 'false') <> 'true' ORDER BY e.n LIMIT 1) AS project_key
  FROM "collections" col
  WHERE jsonb_typeof(col."fields_json") = 'array' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(col."fields_json") x WHERE x ? 'scopes')
)
UPDATE "records" r SET
  "customer_id" = coalesce(r."customer_id", (SELECT c."id" FROM "customers" c WHERE c."company_id" = r."company_id" AND c."id"::text = r."data_json"->>f.customer_key)),
  "project_id" = coalesce(r."project_id", (SELECT p."id" FROM "projects" p WHERE p."company_id" = r."company_id" AND p."id"::text = r."data_json"->>f.project_key))
FROM f WHERE f.collection_id = r."collection_id"
  AND ((r."customer_id" IS NULL AND f.customer_key IS NOT NULL AND r."data_json"->>f.customer_key IS NOT NULL) OR (r."project_id" IS NULL AND f.project_key IS NOT NULL AND r."data_json"->>f.project_key IS NOT NULL));
