---
name: emperor-spend
description: "Handle expenses and purchase requests in Emperor Claw with the Spend pack: read a receipt and log the expense (amount, VAT, date, category, who paid, project, rebillable), ask before buying with a purchase request, and prepare the month for the accountant. Use when someone sends a receipt, wants to buy something, or asks what we owe or spent."
---

# Emperor spend pack

Two Emperor collections, installed by the Spend pack:

- **expense**: what, paid by, date, amount, VAT, category, paid with, receipt, project, customer, rebill to client, status, why rejected, notes.
- **purchase** (Purchase requests): what, asked by, estimated cost, from, link, why, needed by, recurring, status, expense.

The process lives in the knowledge note **How we spend**; read it first.

## Is the pack installed?

`list_collections`. If `expense` is there, use it. If not, ask a person to install Spend (Collections → Packs).

## Everyday moves

1. **A receipt arrives** (photo or PDF in chat or email). Upload it with `upload_artifact` to `Finance/Receipts/<year>-<month>`. Read it: merchant, item, date, total, VAT, currency. Then `create_record expense` with `name` ("Merchant — item"), `spender`, `spent_on`, `amount: {amount, currency}`, `vat`, `category`, `paid_with`, `receipt: "emperor://artifact/<id>"`, `project` or `customer`, `rebillable`, `status: "submitted"`. Unreadable or unclear: ask; never guess a number.
2. **Meals and gifts:** put the business purpose and who was there in `notes`.
3. **Someone wants to buy something:** `create_record purchase` with `name`, `requester`, `amount`, `reason`, `needed_by`, `status: "requested"`. A person approves or declines. Once bought: `ordered`, then `received`, and link the `expense`.
4. **Missing receipts:** `list_records expense` with `{field: "receipt", op: "empty"}`; ask each person for theirs.
5. **What we owe people:** status `approved` and `paid_with` "Personal card or cash". After a person pays them back, set `reimbursed`. Company card or invoice: set `booked` once the accountant has it.
6. **Month end:** list the month's approved expenses (`spent_on` `gte` the 1st) with amount, VAT, category and receipt link as one message or CSV for the accountant; flag those without a receipt. Rebillable ones go on the client's next invoice.

## Billing

Approved expenses with `rebillable` and a `customer` go on that client's next invoice through `prepare_invoice` / `draft_invoice` (Invoice tracking pack). Set both when the cost is the client's.

## Rules

- Approving and rejecting an expense, and approving or declining a purchase, ask a person; never approve someone's own expense.
- Never store card numbers, bank details or logins; `paid_with` says how, never the number.
- Reimbursed and booked expenses are locked: fix mistakes with a note and a new record.
