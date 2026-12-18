---
name: emperor-time-leave
description: "Keep timesheets and leave in Emperor Claw with the Time & leave pack: weekly timesheets per person and project with hours per day, submitted and approved by a manager and then locked, and leave requests (holiday, sick, personal) approved by a person. Use when someone logs hours, asks for time off, or asks who is away or how many billable hours a client had."
---

# Emperor time & leave pack

Two Emperor collections, installed by the Time & leave pack:

- **timesheet**: name, person, week of (Monday), project, customer, billable, mon … sun, total hours, status, what was done, return reason.
- **leave**: name, person, type, from, to, working days, status, cover, note.

They are the company's working-time and holiday records, so be exact, and remember that **approved records are locked**. The process lives in the knowledge note **How we track time and leave**; read it first (`search_knowledge "How we track time and leave"`).

## Is the pack installed?

`list_collections`. If `timesheet` is there, use it. If not, ask a person to install Time & leave (Collections → Packs).

## Everyday moves

1. **Prepare a week.** One `create_record timesheet` per person, week and project: `person: {type: "user", id}`, `week_start` (the Monday, YYYY-MM-DD), `project` or `customer`, `billable`, the days worked (Emperor calculates `hours`; never set it), `status: "draft"`. Ask the person to check it; never invent hours.
2. **Submit.** When the person confirms, `update_record` with `status: "submitted"`.
3. **Approve.** Only a manager approves. If you move it to `approved` it becomes a request for a person (`approval_pending`); do not repeat it unless asked.
4. **Returned.** Fix what `return_reason` says, update the days, and submit again.
5. **Leave request.** `create_record leave` with `person`, `type`, `start_date`, `end_date` (inclusive), `days`, `cover`, `status: "requested"`. A manager approves or declines.
6. **Who is away?** `list_records leave` with `where: [{field: "status", op: "in", value: ["approved"]}, {field: "end_date", op: "gte", value: "$today"}, {field: "start_date", op: "lte", value: "$today+14"}]`.
7. **Billable hours for an invoice.** `summarize_records timesheet` with `where` billable true, status approved, the customer and `week_start` in range, `groupBy: "customer"`, `measures: [{op: "sum", field: "hours"}]`. Invoice only approved hours.
8. **Monday reminder.** `list_records timesheet` with status `draft` or `returned` and `week_start` `lt` `$today-6`; remind each person in chat.

## Billing

Approved timesheets with `billable` and a `customer` are billed at the customer's engagement `hourly_rate` (Client delivery) through `prepare_invoice` / `draft_invoice`. Mark hours billable only when the client pays for them.

## Rules

- Never approve, decline or change approved time or leave. A locked record is refused: add a note and ask an owner or admin.
- Sick leave: only the type and dates. Never write a diagnosis or health details anywhere in Emperor.
- Hours are what the person says they worked. Do not round, estimate or fill gaps.
