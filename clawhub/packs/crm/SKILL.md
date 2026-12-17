---
name: emperor-crm
description: "Run sales in Emperor Claw: contacts and deals as records in the CRM pack's collections, a stage pipeline where Won needs a person's approval, and a live pipeline view. Use when a lead comes in, a deal moves, or someone asks about the pipeline."
---

# Emperor CRM pack

Sales lives in two Emperor collections that the CRM pack installs:

- **contact**: a person at a customer or prospect (name, email, phone, role, customer, source).
- **deal**: one opportunity (name, customer, contacts, stage, value, probability, close date, next step, next step date, source, lost reason).

Accounts are Emperor **customers**: never copy a customer into a record. Process and tone live in the knowledge note **How we sell**, so read it first (`search_knowledge "How we sell"`).

## Is the pack installed?

`list_collections`. If `deal` and `contact` are there, use them. If not, ask a person to install the CRM pack (Collections → Packs). Do not build it yourself with `define_collection` unless they ask you to; that call needs their approval anyway.

## Everyday moves

1. **New lead.** Find the customer: `GET /api/mcp/customers?agentId=<you>` lists the ones you can see (a project's customer is also on `get_project`). If it is missing, create it with `POST /api/mcp/customers` when you are allowed to, or ask. Find the contact (`list_records contact` with `search`), or create it. Then `create_record deal` with `stage: "lead"`, the customer, the contacts, a value if one is known, `next_step` and `next_step_date`. You own the deals you create.
2. **Moving a deal.** `get_record`, then `update_record` with only the fields that changed, the `version` you read, and a `note` saying why ("Call with Ana: budget approved, sending proposal Friday"). Always set `next_step` and `next_step_date` when the stage changes.
3. **Won.** Moving to `won` asks a person. The reply says `approval_pending`, and the other changes are saved. When the approval comes back approved, repeat the same `update_record` call. If it is rejected, leave the stage and say so in the thread.
4. **Lost.** Set `stage: "lost"` and `lost_reason`.
5. **Logging a touch.** `update_record` with just a `note`. Not chat, not knowledge.
6. **Questions about the pipeline.** Use `summarize_records deal` with `groupBy: "stage"` and `measures: [{op: "count"}, {op: "sum", field: "value"}]`, filtered with `where` (for example `{field: "stage", op: "nin", value: ["won", "lost"]}`). Overdue next steps: `{field: "next_step_date", op: "lt", value: "$today"}`.

## Rules

- One deal per opportunity. Search before you create (`list_records deal` with `search`).
- Never invent values. Leave a field empty rather than guess.
- A refusal (403, `approval_pending`, a version conflict) is the answer. Re-read and retry once on a conflict; never work around a refusal.
- The **Sales pipeline** view updates itself from the records, so never push panel data to it.
- Invoices are not part of this pack. Use the company's invoicing tool and link it from the deal with a note.
