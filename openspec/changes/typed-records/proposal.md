# Proposal: Typed Records (Collections) + Packs

**Change:** `typed-records`
**Status:** proposed
**Date:** 2026-12-17

---

## 1. Summary

Add one generic primitive — **collections** (a schema the company defines) holding **records** (typed rows) — so that a CRM, an invoice tracker, a hiring pipeline or a supplier list is *configuration plus a skill*, not a new module. Agents and people read and write records through the same rules as the rest of Emperor: scope, one owner, history, and approvals.

On top of it, ship **packs**: a manifest of collections + views + a skill + knowledge notes. The first pack is **CRM**.

## 2. Motivation

Emperor is becoming the system a small company runs on (tasks, Kanban, knowledge, storage, chat, approvals). The recurring question is "do we need a CRM / invoicing / X module?". Each answered "yes" adds tables, pages, MCP tools and mobile screens — the sprawl `RETHINK.md` already warns about.

What those modules actually need that knowledge notes cannot give:

| Need | Notes today | Records |
|---|---|---|
| Filter / sort by a field ("deals in Proposal over €5k") | no | yes |
| Sum and count ("pipeline value") | no | yes |
| A board by stage | no | yes |
| Enforce a rule on a transition ("Won needs approval") | no | yes |
| Prose, SOPs, context | yes | no — stays in knowledge |

Everything else (process, how-we-do-sales, email templates) stays in knowledge notes and skills.

**Rule of thumb this change adopts:** build into core only what needs *queryable or enforced state*; prose and process are knowledge + skills; legally regulated outputs (invoice numbering, VAT, e-invoicing) come from an integrated provider.

## 3. Scope

### In scope

| Item | Description |
|---|---|
| `collections` table | Per-company schema: fields, title field, optional stage field, scope |
| `records` table | Typed rows in JSONB, validated against the collection |
| `record_events` table | Per-record timeline: created, updated (diff), stage change, note, archived |
| `record_links` table | Record ↔ record / task / project / customer / artifact / knowledge note / thread |
| 9 MCP tools | list/get/define collections; list/get/summarize/create/update/archive records |
| Stage approvals | A stage option can require an approval when an agent moves a record into it |
| Pipeline events | `record.created`, `record.updated`, `record.stage_changed` for event-triggered pipelines |
| Web UI | Collections in nav, table view, board view, record drawer, collection editor, CSV import/export |
| Views integration | New `records` panel: a live query, resolved server-side to table data |
| Mobile | List, detail, stage change, notes (no schema editing) |
| Packs | Manifest format, gallery in Settings, CRM pack (skill + collections + view) |

### Out of scope (later)

| Item | Why deferred |
|---|---|
| Formulas, rollups, computed fields | Agents can compute and write; revisit after usage |
| Field-level permissions | Collection scope + resource memberships are enough for v1 |
| Migrating `customers` into records | Customers carry scoping and memberships; link to them instead |
| Two-way sync with HubSpot/Attio/etc. | Agents can do it via MCP of those tools; no core sync engine |
| Generating legal invoices | Provider's job (e.g. InvoiceAI skill); Emperor tracks status only |

## 4. Success criteria

- Malecu's own sales pipeline lives in the CRM pack on brain.malecu.eu within two weeks of release (dogfood).
- An agent can go from "set up a CRM" in chat to a working pipeline view with **one** human approval (installing the pack).
- No new top-level module is added for CRM or invoicing.

## 5. Rollback plan

Additive only: four new tables, one new view panel type, new MCP tools and action keys. Nothing existing is altered or migrated.

1. Gate behind instance setting `features.records` (default on for new installs after one release on brain.malecu.eu).
2. To roll back: turn the flag off — MCP tools are not registered, nav entry and panel type are hidden, `records` panels render as an empty table with a "Records are turned off" note.
3. Full removal: a down migration drops the four tables; views with `records` panels keep their other panels.
