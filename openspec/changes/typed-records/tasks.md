# Tasks: Typed Records (Collections) + Packs

## Review Workload Forecast

| Field | Value |
|-------|-------|
| Estimated changed lines | ~3,000 |
| Chained PRs recommended | **Yes** — one PR per phase |
| Delivery strategy | ship Phase 1–2 behind `features.records`, dogfood on brain.malecu.eu, then Phase 3–5 |

| PR | Scope | Est. lines | Depends on |
|----|-------|-----------|------------|
| 1 | Core: schema, validation, query, service | ~900 | — |
| 2 | MCP tools + approvals + events + manual | ~550 | 1 |
| 3 | Web UI | ~1,000 | 2 |
| 4 | Views panel + CRM pack | ~400 | 2 |
| 5 | iOS | separate repo | 2 |

---

## Status (2026-12-18)

Built on branch `feat/typed-records`: phases 1–5 except the items below.

| Item | State |
|---|---|
| 1.8 feature flag | Done as the `collections` module (Settings → Modules), not an instance setting |
| 2.3 stage approvals | Done with the repeat-the-call model (design §6), outcomes on the record history |
| 4.1 records panel | Done as `table.source` (design §10) |
| 4.2 gallery | On the Collections page, not Settings |
| 4.5 dogfood on brain.malecu.eu | Deployed 2026-12-18 (v0.43.2, migration applied, healthy). Week of use with real deals running |
| 5.x iOS | In `apps/apple` (this repo); 5.3 reuses the approvals push unchanged |
| Integration tests against Postgres | `tests/integration/records.test.ts` (9 tests) pass on a local Postgres 16 with the full migration chain |

## Phase 1 — Core (strict TDD)

1.1 Migration `0096_records.sql` + Drizzle tables: `collections`, `records`, `record_events`, `record_links`, indexes, checks.
1.2 `record-schema.ts`: field defs → zod validator; tests for every field type, required, unknown key rejection, limits (FR-4, FR-5).
1.3 `record-schema.ts`: schema change rules; tests for each row of the change table, used-option refusal (FR-3, S-11).
1.4 `record-query.ts`: filter/sort/cursor compiler; tests for every op × type, unknown field (S-4), injection attempts in values and keys (FR-11).
1.5 `record-query.ts`: summarize; tests incl. mixed currencies (FR-12).
1.6 `records.ts` service: create (bulk, all-or-nothing), update (version check, diff, events), archive/restore, owner default (FR-6–9, S-8).
1.7 `records.ts` access: collection scope ceiling + record scope narrowing for members, restricted members, agents (FR-13–14, S-7).
1.8 Feature flag `features.records` in instance settings.

## Phase 2 — Agents

2.1 `mcp-server/tools/records.ts`: 9 tools with teaching descriptions; register when flag on.
2.2 Action catalog keys + defaults (FR-15); `define_collection` = `ask`.
2.3 Stage approvals: create approval, apply on approve with version handling, timeline notes on reject/expire (FR-16–18, S-5, S-6).
2.4 Emit record events; extend pipeline event matching with `collection`, `from`, `to` (FR-19, S-10).
2.5 `emperor-manual.ts`: "records" section; add to `where-to-look`.
2.6 Tool annotations (read-only hints) for the 4 read tools.

## Phase 3 — Web UI

3.1 Nav "Collections" + collection list page.
3.2 Table view: columns, filters ↔ URL, sort, pagination.
3.3 Board view for stage collections; drag updates; approval lock icon.
3.4 Record drawer: inline edit, owner, links, timeline, "Ask agent".
3.5 Collection editor (admins).
3.6 CSV import (mapping + validation preview) and export.
3.7 Global search includes records.

## Phase 4 — Views + CRM pack

4.1 `records` panel in `view-spec.ts`; server-side resolution to `table` in `getView` with viewer access (FR-20, S-9).
4.2 `packs.ts` loader/applier; Settings → Packs gallery (FR-21–22, S-1, S-2).
4.3 `content/packs/crm.json` (contact, deal, Sales pipeline view, "How we sell" note).
4.4 `clawhub/packs/crm/SKILL.md`.
4.5 Dogfood: install on brain.malecu.eu; move Malecu's live deals in; collect friction for one week.

## Phase 5 — iOS (`apps/apple`)

5.1 Collections list, record list with search + stage chips.
5.2 Record detail, stage change with approval lock, add note.
5.3 Push for record-stage approvals (reuses approvals push).

## Follow-up (separate change)

- ~~Invoice tracking pack on top of a provider skill (design §12.2).~~ Shipped in 0.43.3.
- Metric panels with `source.summarize`.
