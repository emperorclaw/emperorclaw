---
name: emperor-vendors-contracts
description: "Track what the company pays for and what it signed in Emperor Claw with the Vendors & contracts pack: subscriptions (owner, cost, renewal, notice, seats, personal data and DPA) and contracts (counterparty, term, auto-renewal, notice, key terms). Emperor calculates the cancel-by and notice dates. Use when a new charge or contract appears, a renewal is coming, or someone asks what we pay for or which vendors handle personal data."
---

# Emperor vendors & contracts pack

Two Emperor collections, installed by the Vendors & contracts pack:

- **subscription**: name, website, category, owner, status, cost, billing, renews, notice days, **cancel by** (calculated), seats paid, seats used, handles personal data, DPA signed, contract, paid with, notes.
- **contract**: name, counterparty, kind, side, customer, subscription, status, owner, value, signed on, starts, ends, renews automatically, notice days, **notice by** (calculated), file, key terms.

The process lives in the knowledge note **How we buy and sign**; read it first (`search_knowledge "How we buy and sign"`).

## Is the pack installed?

`list_collections`. If `subscription` is there, use it. If not, ask a person to install Vendors & contracts (Collections → Packs).

## Everyday moves

1. **New charge.** Search first (`list_records subscription` with `search`). If new, `create_record subscription` with `name`, `owner_person`, `cost: {amount, currency}`, `billing`, `renewal_date`, `notice_days`, `status: "trial"`, and `personal_data` if it stores anyone's personal data. Tell the owner.
2. **New contract.** Upload the signed file to Storage, then `create_record contract` with the dates, `auto_renews`, `notice_days` and `key_terms` **read from the contract**. Unclear date or notice period: ask a person, never guess.
3. **Dates.** Never set `cancel_by` or `notice_date`: Emperor calculates them from the renewal or end date and the notice days, and refuses a written value.
4. **Coming up.** `list_records contract` with `where: [{field: "status", op: "in", value: ["signed"]}, {field: "notice_date", op: "gte", value: "$today"}, {field: "notice_date", op: "lte", value: "$today+60"}]`, and the same for `subscription` with `cancel_by` and `$today+45`. Remind each owner; create a task for the decision.
5. **Monthly seat check.** Subscriptions where `seats_used` is less than half of `seats`: move to `under_review` with a note, ask the owner.
6. **Subprocessors.** `list_records subscription` with `personal_data` `eq` true; those without `dpa_signed` need a DPA. The **Vendors & contracts** view shows both.

## Rules

- Moving a subscription to `active` or `cancelled`, and a contract to `out_for_signature`, `signed` or `terminated`, asks a person. Never buy, cancel, sign, send for signature or give notice yourself.
- A renewal or amendment is a new contract record; link it in a note on the old one.
- Never store card, bank or login details. `paid_with` says how, never the number.
