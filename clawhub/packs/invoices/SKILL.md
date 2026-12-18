---
name: emperor-invoices
description: "Bill clients and track invoices in Emperor Claw with the Invoice tracking pack: prepare_invoice gathers a client's accepted deliverables, approved billable hours and rebillable expenses; draft_invoice turns them into a draft a person approves; you issue it in the billing tool and track it Sent → Overdue → Paid. Use when a client should be billed, an invoice is issued, sent or paid, or someone asks what is owed."
---

# Emperor invoice tracking pack

Invoices live in one Emperor collection that the Invoice tracking pack installs (with CRM, because an invoice can point at a deal):

- **invoice**: number, customer, deal, status (draft → approved to issue → sent → overdue → paid, or void), amount, issue date, due date, paid date, provider, PDF, reminders sent, lines.

**Emperor prepares and tracks; the billing tool issues.** The legal invoice and its number come from the company's billing tool (accounting software, Stripe, the accountant). Never invent a number. The process lives in the knowledge note **How we invoice**; read it first.

## Is the pack installed?

`list_collections`. If `invoice` is there, use it. If not, ask a person to install Invoice tracking (Collections → Packs). Billing draws on Client delivery, Time & leave and Spend when they are installed.

## Billing a client

1. **See what is billable.** `prepare_invoice` with the `customerId`. It lists accepted deliverables with a price, approved billable timesheet hours × the engagement's hourly rate, and rebillable approved expenses, none of them invoiced yet. Each has its amount or a `problem`.
2. **Fix what is flagged.** No price: ask the account lead for the deliverable's price. No hourly rate: ask for the engagement's rate. Another currency: it goes on its own invoice. Never guess a price.
3. **Draft.** `draft_invoice` with the `customerId` (and `recordIds` to bill only some; `dueDays`, `note` such as a PO number). Emperor writes the lines and total and marks the items billed so they are never billed twice.
4. **Approval.** `update_record` the draft with `status: "approved"`: it asks a person. Wait for the approval.
5. **Issue.** In the billing tool, create the invoice with exactly the draft's `lines` and total. Upload its PDF to Storage under `Clients/<customer>/Invoices`. Then `update_record`: `number` (the provider's), `issue_date`, `due_date`, `provider`, `pdf`, `status: "sent"`.

## After sending

1. **Daily overdue check.** `list_records invoice` with `where: [{field: "status", op: "eq", value: "sent"}, {field: "due_date", op: "lt", value: "$today"}]`. Move each to `overdue` and draft a reminder for its owner to approve; when one goes out, add 1 to `reminders`.
2. **Paid.** `status: "paid"` and `paid_date`. A payment that does not match: leave the status, note it, ask.
3. **Void.** Asks a person. Voiding frees its items to be billed again; void it in the billing tool too.
4. **What is owed?** `summarize_records invoice` with `groupBy: "status"` and `measures: [{op: "count"}, {op: "sum", field: "amount"}]`, or the **Receivables** view.

## Rules

- Invoices issued outside this flow: search by number first, then `create_record invoice` with the provider's number, customer, amount and dates.
- Amounts are what Emperor or the invoice says, tax included; never compute or round them yourself.
