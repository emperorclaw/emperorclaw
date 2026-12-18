---
name: emperor-people-ops
description: "Run joiners, leavers and company equipment in Emperor Claw with the People ops pack: team members (role, team, manager, start, calculated probation end, right-to-work check, joiner and leaver checklists) and equipment (serial, holder, calculated warranty end, encryption). Use when someone accepts an offer, starts, leaves, or gets or returns a device. Never stores salaries, ID numbers or health details."
---

# Emperor people ops pack

Two Emperor collections, installed by the People ops pack:

- **employee** (Team member): name, Emperor user, role, team, manager, employment, location, status, starts, probation days, **probation ends** (calculated), right to work checked, contract, accounts ready, equipment ready, last day, leaving, access removed, equipment returned, notes.
- **equipment**: name, kind, serial number, held by (team member), status, bought, cost, warranty days, **warranty until** (calculated), disk encrypted, notes.

The process lives in the knowledge note **How we bring people in and out**; read it first.

## Is the pack installed?

`list_collections`. If `employee` is there, use it. If not, ask a person to install People ops (Collections → Packs). Usually only owners, admins and HR can see it; a 404 means it is not shared with you.

## Everyday moves

1. **Offer accepted.** `create_record employee` with `name`, `role`, `team`, `manager`, `employment`, `start_date`, `probation_days`, `status: "offer_accepted"`. Never set `probation_end`.
2. **Before day one.** Create a task per step (accounts, equipment, first-week plan, buddy) owned by the right person. Tick `accounts_ready` and `equipment_ready` when done; `update_record equipment` with `holder` and `status: "assigned"`. Move to `onboarding`, then `active` after the first week.
3. **Right to work.** Only a person checks documents and ticks `right_to_work`. Remind them if it is not ticked a week before the start date.
4. **Probation.** 30 days before `probation_end`, remind the manager.
5. **Leaving.** A person decides; moving to `offboarding` asks for approval. Then create tasks: hand over, close accounts, collect equipment. Tick `access_removed` and `equipment_returned` only when done. A person moves them to `left`, which locks the record.
6. **Equipment.** Every laptop, phone and monitor gets a record with serial, purchase date, cost and `warranty_days`. Laptops and phones need `encrypted: true`.

## Rules

- Never store salary, bank details, ID or passport numbers, health or performance details, here or in notes.
- Never tell anyone they are leaving, and never close their accounts before a person approves.
- Retiring an item or marking it lost asks a person.
