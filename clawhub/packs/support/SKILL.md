---
name: emperor-support-requests
description: "Log, triage and follow through client requests and feedback in Emperor Claw with the Support & requests pack: requests (customer, contact, channel, type, priority, owner, promised days, calculated due date, resolution, new-scope flag) and feedback (feature requests, complaints, praise, times asked). Use when a client asks for something in any channel, chases an answer, or suggests an idea."
---

# Emperor support & requests pack

Two Emperor collections, installed by the Support & requests pack (it needs the CRM pack):

- **request**: subject, customer, contact, channel, type, priority, status, owner, received, promised in (days), **due** (calculated), first reply, resolved on, description, resolution, new scope.
- **feedback**: subject, kind, customer, from request, also asked by, times asked, status, owner, clients told, notes.

The process lives in the knowledge note **How we handle requests**; read it first (`search_knowledge "How we handle requests"`).

## Is the pack installed?

`list_collections`. If `request` is there, use it. If not, ask a person to install Support & requests (Collections → Packs).

## Everyday moves

1. **A client asks for something** (email, chat, call, meeting). Search first (`list_records request` with `search` and the customer). Chasing an existing request: add a note to it. New: `create_record request` with `subject` (the client's need), `customer`, `contact`, `channel`, `received_date`, `description` in the client's words, `status: "new"`.
2. **Triage the same working day.** Set `type`, `priority`, `owner_person` and `response_days` (urgent 0, high 2, normal 5, low 10 unless the contract says otherwise), `status: "triaged"`. Never set `due_date`: Emperor calculates it.
3. **New work the client has not paid for:** set `new_scope: true` and tell the account lead. Do not start it.
4. **Overdue:** `list_records request` with `where: [{field: "status", op: "in", value: ["new", "triaged", "in_progress"]}, {field: "due_date", op: "lt", value: "$today"}]`. Tell each owner.
5. **Answering.** Draft the reply for a person to send when it commits us to a date, price or new work. Record `first_reply_date`; when done, `resolution`, `resolved_date` and `status: "resolved"`.
6. **Feedback.** Search `feedback` first. Existing: raise `votes` and add the client to `also_asked_by`. New: `create_record feedback` linking `request`.

## Rules

- Declining a request, and moving feedback to `planned` or `declined`, asks a person. Saying no or promising a feature is a person's call.
- When feedback ships or is declined, tell every client who asked, then set `client_told`.
