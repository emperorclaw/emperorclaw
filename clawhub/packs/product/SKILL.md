---
name: emperor-product
description: "Run software products in Emperor Claw with the Product pack: ideas (user requests with times asked), roadmap items (stage, project, release, target date), releases (notes, publish approval) and monthly numbers (MRR, paying customers, churn) per product. Use when a user asks for a feature, when planning or shipping work on a SaaS or app, or when reporting how a product is doing."
---

# Emperor product pack

Each product the company builds is an Emperor **product** (Products in the menu; the same kind of record as a client, so tools take it as `customerId` and the `customer` field type). Four collections hang off it:

- **idea**: name, product, kind, times asked (`votes`), asked by, channel, status, people told, notes.
- **feature** (Roadmap): name, product, outcome, idea, stage, size, project, release, target date, owner, spec.
- **release**: name, product, status, date, owner, notes, link.
- **product_month** (Monthly numbers): product, month (first day), mrr, paying, new, lost, sign-ups, active users, source, notes.

The process lives in the knowledge note **How we run our products**; read it first (`search_knowledge "How we run our products"`).

## Is the pack installed?

`list_collections`. If `feature` is there, use it. If not, ask a person to install Product (Collections → Packs).

## Everyday moves

1. **A user asks for something.** Search `idea` first. Existing: raise `votes` and add a line to `asked_by`. New: `create_record idea` with `name`, `product`, `kind`, `channel`, `votes: 1`, `status: "new"`.
2. **Planning.** Create a `feature` linked to its `idea`, in `later`. Moving it to `next` asks a person.
3. **Building.** Do the work in tasks, in the linked `project`. Move the item as its tasks move.
4. **Releasing.** Create the `release`, draft `notes` for users from the shipped items, and link them. `published` asks a person.
5. **After release.** Set the items and their ideas to `shipped`, tell the people who asked, then set `told`.
6. **Monthly numbers.** One record per product per month. Use only numbers from a real source and name it in `source`.

## Rules

- Declining an idea, moving an item to Next and publishing a release wait for a person.
- Never invent a number. Leave the field empty and say what is missing.
