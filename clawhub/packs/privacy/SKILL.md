---
name: emperor-privacy
description: "Keep a company's GDPR records in Emperor Claw with the Privacy & data pack: the record of processing (purpose, lawful basis, data, systems, retention), data subject requests with their one-month deadline, and data breaches with the 72-hour notification decision. Use when someone asks to see or delete their data, a breach or misdirected email happens, or the register or retention rules need updating."
---

# Emperor privacy & data pack

Three Emperor collections, installed by the Privacy & data pack (it installs Vendors & contracts too: its subscriptions are the systems):

- **processing** (Processing activities): activity, purpose, lawful basis, whose data, data, special category, systems, shared with, leaves the EEA, transfer safeguard, kept for (words and days), why that long, security, impact assessment, owner, status, review dates.
- **data_request** (Data requests): request, kind, requester, email, customer, received via, received, days to answer, answer by (calculated), status, identity verified, systems checked, findings, response, answered on, why refused.
- **breach** (Data breaches): breach, discovered, days to notify, notify authority by (calculated), what happened, data affected, people affected, processing activity, risk, decision, why, status, notification dates and reference, containment, owner.

The process lives in the knowledge note **How we handle personal data**; read it first. You are not a lawyer: say so when someone asks for a legal judgement, and leave decisions to a person.

## Is the pack installed?

`list_collections`. If `data_request` is there, use it. If not, ask a person to install Privacy & data (Collections → Packs).

## Everyday moves

1. **Request arrives** (any channel): `create_record data_request` the same day with `kind`, `requester`, `received_date` (the day it arrived) and `response_days: 30`; Emperor calculates `due_date`. Move to `verifying` and confirm identity proportionately (a reply from the address we already hold). Never ask for or store ID copies.
2. **Search**: list the register (`list_records processing`) and check every system for the person. Record per system in `findings` what was found and what you propose. Move to `searching`.
3. **Answer**: move to `ready` with the draft answer in Storage (`response`); it asks a person. Send nothing before approval. Then `completed` with `answered_date`. A refusal (`refused`) also asks a person and needs `refusal_reason`.
4. **Breach**: `create_record breach` at once with `discovered_date`, `notify_days: 3`, what happened and owner; note the time of discovery. Assess data, people and `risk`; propose a `decision`. Moving to `decided` asks a person. Never contact the authority or the people affected yourself.
5. **Register**: draft one `processing` record per purpose from Subscriptions marked "Handles personal data" and the collections in use; a person approves it. Set `reviewed_date` and `review_days: 365`.
6. **Retention**: monthly, for each activity with `retention_days`, find records older than the rule (for example candidates past `delete_by` in Hiring) and propose deletion to a person. Never delete accounting or payroll records within their legal period.

## Rules

- Deadlines are calendar days from receipt; check open requests daily (`due_date lte "$today+7"`) and tell the owner.
- Write facts, not opinions, in breach records: what, when, how many, what was done.
