---
name: emperor-collections
description: "Design Emperor Claw collections (typed lists such as Deals, Invoices, Candidates) well: when to build one instead of a note or task, one stage field, the narrowest field types, linking customers and records instead of copying, and the view and note that follow. Use before calling define_collection."
---

# Designing Emperor collections

<!-- Generated from src/lib/collection-design-guide.ts (also the manual's "collections" section). Edit there. -->

Read this before define_collection. A collection is a typed list the whole company shares (Deals, Invoices, Candidates); its records show as a table, a board by stage, and live view panels.

Before you build
- list_collections first. If one already covers the thing, use it or extend it; never make a second "Deals". If a pack covers it (CRM: contacts and deals; Invoice tracking: invoices), ask a person to install the pack (Collections → Packs) instead of building its equivalent.
- Build a collection only for many items of one kind that people filter, count, sum or move through stages. Process, rules and templates go in a knowledge note; files in Storage; work to do in tasks; companies are Emperor customers. Never make a "Company" or "Client" collection.
- define_collection asks a person first by default. Propose the design in chat when the request is vague, and say in the approval what it is for, its fields and stages, and which view will read it.

Shape
- One collection per kind of thing. name is singular ("Deal"), pluralName plural, description says what one record is and when to create one.
- titleField is what a person scans in a list: "Acme website retainer", an invoice number. Not an id.
- A process gets one stage field with 3-7 options in order. Mark the ends terminal: true (won, lost, paid, void). Set requiresApproval: true on stages that commit money or a promise outside the company (won, void, refunded). Set locked: true on a stage after which the record is evidence that must not change (approved timesheet, signed contract, accepted deliverable); only an owner or admin can reopen it. Never a collection per stage, and never a status select next to a stage.

Fields
- As few as answer the questions people actually ask, usually 5-12. Every field gets a description telling other agents when and how to fill it.
- Use the narrowest type: currency for money (with the currency), date for dates, number for counts, select when the values are a fixed set, email and phone for contact details, url for web links and Storage files (emperor://artifact/<id>), boolean for yes/no, percent for rates. text for short free words, longtext for paragraphs.
- required only for what every record must have from the start.
- Link, do not copy: a customer field with scopes: true (the record is then visible only to those who can see that customer), project for project work, record with target for another collection (define the target first), person for a teammate or agent. Never copy a customer's name or email into a text field.
- key is permanent. To change a field's meaning, add a new field; never reuse an old one.

After it exists
- Make the questions visible: a view whose table panels read the collection live (source), e.g. open by due date, totals by stage.
- Write the working rules (when to move a stage, what each field means in practice) in a knowledge note, and tell the people who asked.
- Change it with define_collection and the same key: a field you leave out is hidden and its data kept, types only widen, an option records still use cannot be removed.
