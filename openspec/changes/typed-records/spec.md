# Typed Records (Collections) + Packs — Specification

**Change:** `typed-records`
**Spec Version:** 1.0
**Date:** 2026-12-17

---

## 1. Functional Requirements

### Collections

**FR-1** — The system MUST let an admin/owner (web) or a permitted agent (`define_collection`) create a collection with a unique `key`, names, description, fields, a `title_field`, and an optional `stage_field`.

**FR-2** — `define_collection` MUST upsert by `key`: calling it twice with the same payload MUST leave exactly one collection and bump `version` only when the schema changed.

**FR-3** — Schema changes MUST follow the change table in design §3. Removing a field MUST hide it and keep its data. Removing a select/stage option that records still use MUST be refused with the count of affected records.

**FR-4** — A collection MUST have at most 40 fields; a company at most 50 non-archived collections.

### Records

**FR-5** — Every record write MUST be validated against its collection's current fields. Unknown keys MUST be rejected; required fields MUST be present on create.

**FR-6** — Every record MUST have exactly one owner (a user or an agent). If none is given, the creator is the owner.

**FR-7** — `update_record` MUST require the record's current `version`; a stale version MUST be refused with the current version and the fields that changed since.

**FR-8** — Every write MUST append a `record_events` row and an `audit_log` row.

**FR-9** — `create_record` MUST accept up to 100 records per call and MUST be all-or-nothing.

### Querying

**FR-10** — `list_records` MUST support the filter ops `eq, neq, in, nin, gt, gte, lt, lte, contains, empty, not_empty`, text search, multi-field sort, and cursor pagination (max 200 per page).

**FR-11** — Field keys and ops MUST be validated against the collection before any SQL is built. User-supplied text MUST NOT be interpolated into SQL.

**FR-12** — `summarize_records` MUST return grouped `count`, and `sum/avg/min/max` for number and currency fields. Sums of currency MUST NOT mix currencies; mixed results MUST be grouped by currency.

### Access

**FR-13** — A collection scoped to a customer or project MUST NOT be visible (list, get, query, view panel) to any person or agent outside that scope.

**FR-14** — A record with `customer_id` or `project_id` set MUST be visible only to callers who can see that customer or project.

**FR-15** — Agent writes MUST honor the action policy keys `define_collection` (default `ask`), `create_record`, `update_record`, `archive_record` (default `allowed`).

### Stage approvals

**FR-16** — When an agent moves a record into a stage option with `requiresApproval: true`, the system MUST NOT apply the stage change; it MUST create an approval (action key `record_gated_stage`) and return `pendingStage.status = "approval_pending"`. Other field changes in the same call MUST still apply.

**FR-17** — When that approval is approved, the agent's repeat of the same call MUST apply the stage change. While it is pending, rejected, dismissed or expired, a repeat MUST NOT apply it. (A timeline line for rejected/expired outcomes is deferred.)

**FR-18** — People moving a record into an approval-gated stage MUST NOT need an approval.

### Events

**FR-19** — The system MUST emit `record.created`, `record.updated`, `record.stage_changed` and `record.archived`, and pipelines with `trigger = 'event'` MUST be able to filter on collection key and, for stage changes, `from`/`to`.

### Views

**FR-20** — A view MAY contain a `records` panel. `getView` MUST resolve it with the *viewer's* access into `table` panel data, so clients that do not know the `records` type render a table.

### Packs

**FR-21** — Installing a pack MUST be idempotent and MUST go through the same validation and access paths as the individual tools.

**FR-22** — Upgrading a pack to a higher version MUST NOT remove fields, options, or data.

---

## 2. Scenarios

### S-1 Agent installs the CRM pack
- **Given** an agent whose `define_collection` policy is `ask`
- **When** it calls `define_collection` for `contact` and `deal`
- **Then** an approval is created and nothing is defined
- **And when** an owner approves
- **Then** both collections exist with `pack_key = 'crm'` and the agent may create the pipeline view

### S-2 Re-running the pack is safe
- **Given** the CRM pack v1 is installed and holds 30 deals
- **When** the pack is applied again
- **Then** there is still one `deal` collection, its version is unchanged, and the 30 deals are untouched

### S-3 Filtering
- **Given** deals in stages lead, proposal, proposal, won with values 1k, 6k, 4k, 9k EUR
- **When** `list_records { collection: deal, where: [stage in [proposal], value gte 5000] }`
- **Then** exactly the 6k proposal deal is returned

### S-4 Bad field key
- **Given** a `deal` collection without a field `budget`
- **When** an agent filters on `budget`
- **Then** the call fails with "Unknown field budget in deal; fields are: …" and no query runs

### S-5 Agent tries to mark a deal Won
- **Given** stage option `won` has `requiresApproval: true`
- **When** an agent calls `update_record { stage: won, next_step: "kickoff" }`
- **Then** `next_step` is saved, stage is unchanged, an approval exists, and the response says `approval_pending`
- **And when** the owner approves on iOS
- **Then** the stage is `won`, the timeline shows who approved, and `record.stage_changed` fires

### S-6 Person marks a deal Won
- **Given** the same gate
- **When** a member drags the deal to Won on the board
- **Then** the stage changes immediately with no approval

### S-7 Restricted member
- **Given** a restricted member with access only to customer "Acme"
- **When** they open Deals
- **Then** they see only deals whose `customer_id` is Acme

### S-8 Stale update
- **Given** a deal at version 4
- **When** an agent sends `update_record` with `version: 3`
- **Then** it is refused with current version 4 and the list of fields changed since 3

### S-9 Old iOS client
- **Given** a view with a `records` panel
- **When** iOS 1.0.1 loads the view
- **Then** it receives a `table` panel with rows and renders it

### S-10 Pipeline trigger
- **Given** an active pipeline `{ event: record.stage_changed, collection: deal, to: proposal }`
- **When** a deal moves to proposal
- **Then** one pipeline run starts with the record id in its input

### S-11 Removing a used option
- **Given** 3 deals with `source = event`
- **When** an admin removes the `event` option
- **Then** the change is refused: "3 deals use 'event'; change them first or hide the option"
