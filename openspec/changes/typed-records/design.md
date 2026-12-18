# Design: Typed Records (Collections) + Packs

**Change:** `typed-records`
**Date:** 2026-12-17

---

## 1. Concepts

| Term | Meaning | Example |
|---|---|---|
| **Collection** | A schema a company defines: key, name, fields | `deal` — "Deals" |
| **Field** | One typed attribute of a collection | `value: currency EUR` |
| **Record** | One row of a collection | "Acme — website retainer" |
| **Stage field** | Optional select field that drives the board and transition rules | `stage` |
| **Pack** | A manifest that installs collections + views + skill + notes | CRM pack |

User-facing name: **Collections** in nav and settings; "records" in tools and API. (Not "databases" — too technical; not "objects" — too abstract.)

## 2. Data model

### 2.1 `collections`

| column | type | notes |
|---|---|---|
| `id` | uuid pk | |
| `company_id` | uuid fk | cascade |
| `key` | text | slug, `^[a-z][a-z0-9_]{1,39}$`, unique per company (among non-archived) |
| `name`, `plural_name` | text | "Deal" / "Deals" |
| `description` | text | **shown to agents**; what this collection is for |
| `icon` | text | lucide icon name |
| `fields_json` | jsonb | array of field definitions (§3) |
| `title_field` | text | key of the field shown as the record's title (required, type text) |
| `stage_field` | text null | key of a `stage` field; enables board + transition rules |
| `scope_type` / `scope_id` | text / uuid | `company` \| `customer` \| `project` — same set as `views` |
| `pack_key`, `pack_version` | text null | provenance when installed by a pack |
| `version` | int | bumps on every schema change |
| `created_by_type/id`, `updated_by_type/id` | | same convention as `views` |
| `archived_at`, `created_at`, `updated_at` | timestamps | |

Checks: `scope_type IN ('company','customer','project')`. Index `(company_id, key)` unique where `archived_at IS NULL`.

### 2.2 `records`

| column | type | notes |
|---|---|---|
| `id` | uuid pk | |
| `company_id` | uuid fk | |
| `collection_id` | uuid fk | cascade |
| `title` | text | denormalized from `title_field` for search and lists |
| `stage` | text null | denormalized from `stage_field` for board queries |
| `data_json` | jsonb | field values keyed by field key; ≤ 16 KB |
| `customer_id` | uuid null fk | scoping: set from a `customer` field marked `scopes: true`, else null |
| `project_id` | uuid null fk | same for `project` field |
| `owner_type` / `owner_id` | text / uuid | `user` \| `agent`; exactly one owner (kernel rule) |
| `version` | int | optimistic concurrency for `update_record` |
| `created_by_type/id`, `updated_by_type/id` | | |
| `archived_at`, `created_at`, `updated_at` | | |

Indexes: `(company_id, collection_id, updated_at desc)`, `(collection_id, stage)`, GIN `data_json jsonb_path_ops`, trigram on `title` (reuse whatever knowledge search uses for words).

### 2.3 `record_events`

`id, company_id, record_id, kind ('created'|'updated'|'stage_changed'|'note'|'linked'|'unlinked'|'archived'|'restored'), actor_type, actor_id, diff_json, note_text, created_at`. Index `(record_id, created_at desc)`.

This is the record's timeline in the UI. Writes still also go to `audit_log` like every other mutation.

### 2.4 `record_links`

`id, company_id, record_id, target_type ('record'|'task'|'project'|'customer'|'artifact'|'knowledge_note'|'thread'), target_id, relation (text, e.g. 'contact', 'invoice'), created_by_type/id, created_at`. Unique `(record_id, target_type, target_id, relation)`.

Relation **fields** (`type: record`) are stored in `data_json` as ids *and* mirrored to `record_links` so reverse lookups ("deals for this contact") are one indexed query.

### Decision: JSONB rows, not per-collection tables or EAV

| Option | Verdict |
|---|---|
| Real Postgres table per collection (runtime DDL) | Rejected: DDL from agent input, migration drift across self-hosted installs, permissions on dynamic tables |
| EAV (one row per value) | Rejected: every filter is a self-join; sums are painful |
| **JSONB + GIN + denormalized title/stage** | **Chosen**: one migration, parameterized queries, fine to ~100k records per collection on a self-hosted Postgres |

If a collection ever outgrows this, add expression indexes per hot field — no data move.

## 3. Field definitions

```ts
type FieldDef = {
  key: string;            // slug, stable forever
  label: string;
  type: FieldType;
  description?: string;   // for agents: when/how to fill it
  required?: boolean;
  options?: { value: string; label: string; color?: string;
              terminal?: boolean; requiresApproval?: boolean }[]; // select / multiselect / stage
  currency?: string;      // currency: ISO 4217, default company currency
  target?: string;        // record: collection key it points to
  multiple?: boolean;     // record, person: allow many
  scopes?: boolean;       // customer / project: also set records.customer_id / project_id
  hidden?: boolean;       // removed from UI; data kept
};

type FieldType =
  | 'text' | 'longtext' | 'number' | 'currency' | 'percent'
  | 'date' | 'datetime' | 'boolean'
  | 'select' | 'multiselect' | 'stage'
  | 'email' | 'url' | 'phone'
  | 'person'    // user or agent id
  | 'record'    // another collection's record
  | 'customer'  // existing customers row
  | 'project';  // existing projects row
```

Stored value shapes: `currency` → `{ amount: number, currency: "EUR" }`; `person` → `{ type: 'user'|'agent', id }`; everything else a JSON scalar or array.

Limits: 40 fields per collection, 50 collections per company, 100 options per select.

### Schema changes (`define_collection` on an existing key)

| Change | Allowed | Effect on records |
|---|---|---|
| Add field | yes | missing value = null (required only enforced on new writes) |
| Rename label / description / options' labels | yes | none |
| Remove field | → becomes `hidden: true` | data kept, restorable |
| Change type | only safe pairs: text↔longtext, number→currency, select→multiselect, select↔stage | converted lazily on read |
| Change `key` | no | — |
| Remove a select option in use | no (error lists counts) | — |

Validation lives in one module, `src/lib/record-schema.ts`, which builds a zod validator from `fields_json`. Unknown keys are rejected, never silently stored.

## 4. Querying

`list_records` takes a small filter language compiled to parameterized SQL in `src/lib/record-query.ts`:

```json
{
  "collection": "deal",
  "where": [
    { "field": "stage", "op": "in", "value": ["proposal", "negotiation"] },
    { "field": "value", "op": "gte", "value": 5000 },
    { "field": "close_date", "op": "lte", "value": "2027-01-31" }
  ],
  "search": "acme",
  "sort": [{ "field": "close_date", "dir": "asc" }],
  "limit": 50,
  "cursor": "…"
}
```

Ops: `eq, neq, in, nin, gt, gte, lt, lte, contains, empty, not_empty`. Field keys are checked against the collection before compilation, so keys never reach SQL as text. Ops are checked against field type (no `gt` on `boolean`). Built-in pseudo-fields: `owner`, `created_at`, `updated_at`, `customer`, `project`.

`summarize_records` = same `where` + `groupBy` (select/stage/person/customer/date-by-month) + `measures` (`count`, `sum|avg|min|max` of number/currency). This powers "pipeline value by stage" without the agent pulling every row.

## 5. Access

Same model as views and knowledge notes — no new permission concepts.

- **Collection scope is the ceiling.** A `customer`/`project`-scoped collection does not exist for anyone outside that scope (`mcpMayUseResource` for agents, `resource_memberships` for restricted members).
- **Record scope narrows.** A record with `customer_id`/`project_id` set is visible only to people and agents who can see that customer/project. This makes a company-wide `deal` collection safe for restricted members: they see only their clients' deals.
- **Company roles:** viewer reads; member creates/edits records; admin/owner define collections. Agents need the action policy.
- **Action policy keys:** `create_record`, `update_record`, `archive_record` default `allowed` (`EMPEROR_ACTIONS`); `define_collection` and `record_gated_stage` default **`ask`** (`EMPEROR_ASK_ACTIONS`): the schema is company structure, and a gated stage is a decision.
- **Feature switch:** the `collections` module (Settings → Modules, on by default) hides the nav item, the pages, the routes and the 9 tools together, like every other module.

## 6. Stage transitions and approvals

A stage option with `requiresApproval: true` gates *agent* moves into it (people move freely; it's their company). It reuses the action-policy approvals every other gated tool uses, with no new mechanism and no stored pending change:

```mermaid
sequenceDiagram
    participant A as Agent
    participant E as Emperor (update_record)
    participant AP as Approvals
    participant H as Human (web / iOS push)

    A->>E: update_record(deal, data: {stage: "won", next_step: …}, version)
    E->>E: validate; option "won" requiresApproval
    E->>AP: enforceActionPolicy("record_gated_stage", {recordId, from, to})
    E->>E: save every other changed field; timeline "asked for approval"
    E-->>A: { pendingStage: { status: "approval_pending", approvalId, message } }
    AP->>H: approval card + push
    H->>AP: approve
    A->>E: repeats the same update_record call
    E->>AP: grant matches the call → allowed
    E->>E: stage moves; record.stage_changed
```

Decisions:
- **Repeat the call, don't replay a stored diff.** That is how every other approval in Emperor works (the grant is tied to the call's arguments), so agents learn one rule. It also removes the stale-diff problem: the agent repeats with the version it now reads, and the normal version check applies.
- **Other fields still save.** An agent that sets `next_step` and asks for `won` in one call keeps the `next_step`.
- **Agents cannot create a record directly in a gated stage**; they create it earlier and move it.
- Every outcome (approved, rejected, dismissed, expired) is written to the record's history as an `approval_outcome` event, from the same place that tells the agent (`tellAgentAboutDecision`). Rejected, dismissed and expired never apply: the agent gets no grant, and asking again for the same move after a rejection is refused, not re-asked.

## 7. Events → pipelines

Every write emits an ops event; `pipelines` with `trigger = 'event'` can subscribe:

| event | payload |
|---|---|
| `record.created` | collection key, record id, owner |
| `record.updated` | collection key, record id, changed field keys |
| `record.stage_changed` | collection key, record id, from, to |
| `record.archived` | collection key, record id |

`triggerConfig: { event: "record.stage_changed", collection: "deal", to: "proposal" }` → "when a deal reaches Proposal, the sales agent drafts the proposal". This is how packs automate without new code.

## 8. MCP tools (9)

| Tool | Purpose |
|---|---|
| `list_collections` | Collections the caller can see, with counts |
| `get_collection` | Full field definitions incl. descriptions — agents read this before writing |
| `define_collection` | Create or update a collection by `key` (upsert, idempotent — safe to re-run a pack) |
| `list_records` | Filter / search / sort / paginate (§4) |
| `get_record` | One record + links + last 20 events |
| `summarize_records` | Grouped counts and sums (§4) |
| `create_record` | One or up to 100 records (bulk import); returns ids |
| `update_record` | Patch fields, owner, links add/remove, optional `note`; requires `version` |
| `archive_record` | Archive or restore |

Tool descriptions teach the rules in the same style as `VIEW_PANELS_DESCRIPTION`. A `records` section is added to `get_emperor_manual`.

Design choice: no separate `add_record_note` / `link_records` tools — `update_record` carries `note` and `links`, keeping the tool count (and agent confusion) down.

## 9. Web UI

- **Nav:** "Collections" group listing the company's collections (icon + plural name), below Projects.
- **Collection page:** table (default) with column picker, filters mirroring §4, saved filter in URL; **Board** tab when `stage_field` is set (drag = `update_record`, approval-gated stages show a lock and create the approval).
- **Record drawer:** fields (inline edit), owner, links (tasks, files, notes, other records), timeline from `record_events`, "Ask agent" button that opens the owner's chat with the record referenced.
- **Collection editor** (admins): add/reorder/hide fields, stage options with colors/terminal/approval flags.
- **CSV import/export:** import maps columns to fields, previews validation errors, writes through the same bulk path.
- **Global search:** includes record titles and text fields.

## 10. Views integration

A **live table**: a `table` panel whose data is `{ source: { collection, where?, search?, sort?, fields?, limit?, groupBy?, measures? } }` instead of rows.

```json
{ "type": "table", "title": "Open deals",
  "data": { "source": { "collection": "deal", "where": [{ "field": "stage", "op": "nin", "value": ["won", "lost"] }],
                        "fields": ["name", "stage", "value", "close_date", "owner"], "limit": 20 } } }
```

`getView` resolves it on every read with the *viewer's* access (`lib/view-record-source.ts`): list mode becomes `columns` + `rows`; with `groupBy`/`measures` it becomes a summary table. The panel stays type `table`, so every existing client, including iOS 1.0.x, renders it without an update. Saved filters can use `$today`, `$today-7` and `$today+30`, so a view stays current without anyone refreshing it. Agents never push rows into a source panel.

Decision: a `source` on `table` instead of a new `records` panel type. A new type would have to be taught to every client and validator; a table that knows where its rows come from needs none of that.

## 11. Mobile (iOS)

In `apps/apple` (`iPhone/CollectionsViews.swift`), through the mobile work API (`collections`, `collections/<key>[/records|/summary]`, `records/<id>`):
- **Home:** a Collections shelf under the Library (hidden when there are none or the module is off).
- **Collection:** records with search and stage chips.
- **Record:** fields (read), stage picker with a lock on gated stages, add a note, history.
- Not on the phone: the schema editor, CSV, and creating records.

## 12. Packs

A pack is a versioned manifest in the repo, `src/content/packs/<key>.json`:

```json
{
  "key": "crm", "version": 1, "name": "CRM",
  "description": "Contacts and deals on top of your customers",
  "collections": [ /* define_collection payloads */ ],
  "views": [ /* create_view payloads using records panels */ ],
  "knowledgeNotes": [ { "name": "How we sell", "folder": "Sales", "inject": "index", "content": "…" } ]
}
```

Two ways in, one code path (`applyPack` → the same upserts the tools use):

1. **People:** Collections page → Packs → Install (owners and admins). The gallery sits where people meet collections, not deep in Settings.
2. **Agents:** the pack's skill (`clawhub/packs/<key>/SKILL.md`) teaches how to *work* the collections. If the pack is missing, the skill asks a person to install it; it builds the collections itself only when asked (`define_collection`, one approval). Installing is idempotent: collections upsert by key, and views and notes are skipped when one with the same title or name exists.

Upgrades: a newer `version` adds fields/options; never removes (removal = hidden).

### 12.1 CRM pack v1

Accounts **are the existing customers** (they already carry scoping and memberships). The pack adds:

**`contact`** — name (title), email, phone, role, customer (`customer`, `scopes: true`), linkedin (url), source (select: inbound, outbound, referral, event), owner.

**`deal`** — name (title), customer (`customer`, required, `scopes: true`), contacts (`record → contact`, multiple), stage (`stage`: lead → qualified → proposal → negotiation → **won** [terminal, requiresApproval] / lost [terminal]), value (currency), probability (percent), close_date (date), next_step (text), next_step_date (date), source (select), lost_reason (text).

**View "Sales pipeline":** summarize-by-stage table, open deals by close date, deals with `next_step_date` past due.

**Skill (`SKILL.md`) rules, in short:**
- New inbound lead → find or create customer → create contact → create deal at `lead`, owner = the sales agent.
- Every stage change sets `next_step` and `next_step_date`.
- Never mark `won` yourself — request it (the stage gate enforces this anyway).
- Log meaningful touches as `update_record { note }`, not knowledge notes.
- Weekly: create a recurring task "Pipeline review" that posts the summarize-by-stage result to the team channel.

### 12.2 Invoice tracking pack (shipped in 0.43.3)

`invoice` collection: number (from provider), customer, deal (record), amount, status (draft/sent/paid/overdue/void), issue_date, due_date, pdf (artifact link). The legal invoice is created by the provider skill (e.g. InvoiceAI); Emperor tracks state and nudges on overdue via an event/cron pipeline. Emperor never issues invoice numbers. As shipped: `requires: ["crm"]` (applyPack installs required packs first), status is the stage field with Void gated and Paid terminal, the PDF is a link field holding `emperor://artifact/<id>`, and the overdue nudge is the agent's daily routine in the `emperor-invoices` skill rather than a pack-created automation (an automation needs an owning agent the pack cannot choose).

## 13. Files

| New | Purpose |
|---|---|
| `src/db/migrations/0096_records.sql` | 4 tables + indexes |
| `src/lib/record-schema.ts` | field defs → zod; schema change rules |
| `src/lib/record-query.ts` | filter/sort/summarize → SQL |
| `src/lib/records.ts` | service: access, writes, events, approvals |
| `src/lib/packs.ts` + `src/content/packs/crm.json` | manifest load/apply |
| `src/lib/mcp-server/tools/records.ts` | 9 tools |
| `src/app/(app)/collections/**` | pages |
| `clawhub/packs/crm/SKILL.md` | CRM skill |

| Modified | Change |
|---|---|
| `src/db/schema.ts` | Drizzle tables |
| `src/lib/action-policy.ts` | 5 action keys (3 allowed, 2 ask) |
| `src/lib/view-spec.ts`, `src/lib/views.ts`, `src/lib/view-record-source.ts` | `table.source` live tables + server-side resolution |
| `src/lib/emperor-manual.ts` | records section |
| pipeline event dispatcher | record events |
| `src/lib/search.ts` + migration | records in global search (generated `search_vector`) |
| `src/lib/mobile-work.ts`, `apps/apple/iPhone/CollectionsViews.swift` | iOS |

## 14. Decision: no skill store (for now)

The question was whether Emperor needs a store for skills and packs.

**Decision: no public store or marketplace. The Packs gallery is the store, and it is curated.** Packs live in the repo (`src/content/packs/*.json`) with their skills in `clawhub/packs/`, ship with releases and are reviewed like code. Skills for OpenClaw runtimes are already distributed through ClawHub.

Why:
- **Supply chain.** A skill is instructions an agent follows with company access and tools. A third-party store means running strangers' instructions against customer data. It needs review, signing, a permission model per skill and takedowns, which is a product of its own.
- **Few packs carry most of the value.** CRM, invoice tracking and a few ops packs cover what a 5–50 person company needs first. Curated beats many.
- **Nothing is lost by waiting.** Packs are versioned JSON going through the same `defineCollection` / `createView` path, so loading a pack from a URL or file later is a small addition once there is demand and a review process.

Revisit when: outside contributors send packs, or a customer asks to share a pack across their own companies. Then: private packs per instance first (import a manifest file), public listing later.
