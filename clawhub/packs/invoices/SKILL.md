---
name: emperor-invoices
description: "Track invoices in Emperor Claw: the invoicing provider (accounting software, Stripe, an accountant) issues them, the Invoice tracking pack's invoice collection records number, customer, deal, amount, dates and PDF, and moves them Draft → Sent → Overdue → Paid. Use when an invoice is issued, sent or paid, or someone asks what is owed."
---

# Emperor invoice tracking pack

Invoices live in one Emperor collection that the Invoice tracking pack installs (it installs the CRM pack too, because an invoice can point at a deal):

- **invoice**: number, customer, deal, status, amount, issue date, due date, paid date, provider, PDF, reminders sent.

**Emperor tracks invoices; it never issues them.** The number and the legal document come from the invoicing provider. Never invent an invoice number, and never "fix" one here: fix the invoice in the provider. Process lives in the knowledge note **How we invoice**, so read it first (`search_knowledge "How we invoice"`).

## Is the pack installed?

`list_collections`. If `invoice` is there, use it. If not, ask a person to install Invoice tracking (Collections → Packs).

## Everyday moves

1. **Invoice issued.** Issue it in the provider first (accounting software, Stripe or the accountant). Upload its PDF to Storage with `upload_artifact` under `Clients/<customer>/Invoices`. Then `create_record invoice` with the provider's `number`, `customer`, `deal` (the won deal's record id, if any), `amount`, `issue_date`, `due_date`, `provider`, `status: "draft"` and `pdf: "emperor://artifact/<file id>"`.
2. **Sent to the customer.** `update_record` with `status: "sent"` and a `note` saying how it was sent.
3. **Daily overdue check.** `list_records invoice` with `where: [{field: "status", op: "eq", value: "sent"}, {field: "due_date", op: "lt", value: "$today"}]`. Move each to `overdue` with a note, and tell its owner in chat. Remind the customer only when a person asked you to; then add 1 to `reminders` and note it.
4. **Paid.** `status: "paid"` and `paid_date`. A payment that does not match the amount: leave the status, note it, and ask.
5. **Void.** Moving to `void` asks a person (`approval_pending`); repeat the same call once it is approved. Void it in the provider too.
6. **What is owed?** `summarize_records invoice` with `groupBy: "status"` and `measures: [{op: "count"}, {op: "sum", field: "amount"}]`. The **Receivables** view shows the same, live.

## Rules

- One record per provider invoice. Search by number first (`list_records invoice` with `search`).
- File it under the right customer: a restricted agent or person sees only their customers' invoices.
- Amounts are what the invoice says, tax included. Do not compute or round them yourself.
