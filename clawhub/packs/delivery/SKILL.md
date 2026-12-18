---
name: emperor-delivery
description: "Track client work in Emperor Claw with the Client delivery pack: engagements (retainers, fixed-scope and hourly work, linked to the won deal and the Emperor project) and the deliverables in each, from planned through internal review, client sign-off and acceptance. Use when a deal is won, a deliverable is ready or sent, a client asks for changes, or someone asks how a client's work is going."
---

# Emperor client delivery pack

Client work lives in two Emperor collections that the Client delivery pack installs (it installs the CRM pack too, because an engagement points at the won deal):

- **engagement**: name, customer, deal, project, kind, status, account lead, value, start, end, renewal, hours included, health, health note, scope.
- **deliverable**: name, engagement, customer, status, assignee, due date, file, client feedback, accepted on.

The current state lives in the records; the process lives in the knowledge note **How we deliver**, so read it first (`search_knowledge "How we deliver"`). Tasks stay tasks: link them to the deliverable they produce.

## Is the pack installed?

`list_collections`. If `engagement` is there, use it. If not, ask a person to install Client delivery (Collections → Packs).

## Everyday moves

1. **Deal won.** `create_record engagement` with `name`, `customer`, `deal` (the deal's record id), `kind`, `value`, dates, `scope` from the proposal, and `status: "proposed"`. Tell the account lead; a person moves it to `active`. Set `project` to the Emperor project for the work.
2. **Plan the work.** One `create_record deliverable` per thing the client receives, with `engagement`, the same `customer`, `due_date` and `status: "planned"`. Link the tasks that produce it with `update_record` `links.add`.
3. **Ready for review.** `status: "internal_review"` with a note on what to check.
4. **Send to the client.** Upload the file to Storage and set `file: "emperor://artifact/<id>"`. Moving to `sent` asks a person (`approval_pending`): draft the message for them, never send it yourself. Repeat the same call once it is approved.
5. **Client asks for changes.** Put them in `client_feedback`, in the client's words, and move to `changes_requested`. Anything outside the engagement's `scope` goes to the account lead first.
6. **Accepted.** `status: "accepted"` and `accepted_date`. **Accepted locks the record**: no more changes or archiving. A later change is a new deliverable.
7. **Monday health check.** For each active engagement, set `health` (`on_track`, `at_risk`, `off_track`) and a short `health_note`. Deliverables due soon: `list_records deliverable` with `where: [{field: "due_date", op: "lte", value: "$today+7"}, {field: "status", op: "nin", value: ["accepted", "dropped"]}]`.
8. **Renewals.** `list_records engagement` with `renewal_date` between `$today` and `$today+60`; remind the account lead.

## Billing

Set the engagement's `hourly_rate` and each priced deliverable's `price` when they are agreed. Accepted deliverables with a price, and approved billable hours at that rate, are what `prepare_invoice` / `draft_invoice` bill (Invoice tracking pack). Never edit `invoice_ref`: Emperor sets it when an item goes on an invoice.

## Rules

- Never send anything to a client yourself, and never mark something sent that a person did not send.
- Cancelling an engagement asks a person.
- File deliverables under the engagement's customer, so people who see only that client see them.
- A locked record is refused with a message; add a note instead and ask an owner or admin to reopen it if it really must change.
