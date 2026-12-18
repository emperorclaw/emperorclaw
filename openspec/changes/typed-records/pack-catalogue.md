# Pack catalogue: problems first

Status: proposal for review, 2026-12-18. Nothing here is built except the
baseline.

Every pack below can be expressed with today's building blocks: field types
(text, longtext, number, currency, percent, date, datetime, boolean, select,
multiselect, stage, email, url, phone, person, record, customer, project),
one stage field per collection with terminal and approval-gated options,
`record` links between collections, `customer`/`project` scoping, live view
table panels (`source` with `where`, `groupBy`, count/sum measures,
`$today`), and a knowledge note. Where a pack needs something that does not
exist, it says so under "Missing".

Users in mind: agencies, studios, consultancies and small startups with a
handful of people and several AI agents doing day-to-day work.

## Baseline (shipped)

**CRM** — "Leads come in from everywhere and follow-ups slip." Contacts
and deals; deal stage Lead → Qualified → Proposal → Negotiation → Won
(terminal, approval) / Lost (terminal). Pipeline view: value by stage,
overdue next steps, open deals by close date. Agents log every touch as a
note and keep `next_step_date` set.

**Invoice tracking** (requires CRM) — "We don't know what's owed or late."
Invoice issued by the provider; Draft → Sent → Overdue → Paid (terminal) /
Void (terminal, approval). Receivables view. Agents run a daily overdue
check. Emperor never issues invoice numbers.

## Candidates

### 1. Client delivery (projects & retainers)

- **Problem:** "We sold it, now nobody knows what was promised, by when,
  or whether the retainer hours are burnt." Agencies, consultancies.
- **Collections:** `engagement` (name, customer scoped, deal → deal,
  type select Project/Retainer, stage Kickoff → Active → Review → Done
  (terminal) / Paused / Cancelled (terminal, approval), budget currency,
  hours_sold number, hours_used number, start/end date, owner person,
  next_milestone text + date). `milestone` (title, engagement → record,
  due date, status stage Planned → In progress → Waiting on client →
  Delivered (terminal) / Accepted (terminal, approval)).
- **Dashboard:** active engagements by stage with budget sum; milestones
  due in the next 14 days; milestones overdue; engagements where
  hours_used ≥ hours_sold (needs a computed filter, see Missing).
- **Rules note:** "How we deliver" — kickoff checklist, what counts as
  accepted, how change requests are handled.
- **Agent routine:** on a Won deal, propose the engagement; each morning
  flag overdue milestones to the owner; log client sign-offs as notes;
  ask before marking Accepted.
- **Not doing:** time tracking itself (hours_used is fed by the time tool
  or a person), project management of tasks (Emperor tasks already do it;
  engagement links to the Emperor project).
- **Missing:** comparing two fields in a filter (used vs sold); automatic
  "create engagement when deal is Won" needs an event automation template
  the pack can install with an owning agent.

### 2. Hiring

- **Problem:** "Hiring lives in someone's inbox; candidates wait weeks for
  an answer." Any team hiring more than once a quarter.
- **Collections:** `role` (title, team select, status stage Draft → Open
  → Closed (terminal) / Filled (terminal), hiring manager person,
  salary range text). `candidate` (name, email, role → record, source
  select, stage Applied → Screen → Interview → Offer (approval) → Hired
  (terminal, approval) / Rejected (terminal), cv url (Storage file),
  next step + date, rating select).
- **Dashboard:** candidates by stage per open role; candidates with no
  activity for 7 days; offers pending.
- **Rules note:** "How we hire" — stages, who interviews, response time
  promise, rejection wording.
- **Agent routine:** screen incoming CVs against the role note and
  summarise; schedule nudges when a candidate waits too long; draft
  rejection and offer emails for a person to send.
- **Not doing:** sending offers or rejections itself (approval gated,
  person sends); storing personal data beyond what the stages need.
- **Missing:** a "days since last update" filter (`updated_at lt
  $today-7`, relative dates beyond `$today`); retention rule to archive
  rejected candidates after N months.

### 3. Content calendar

- **Problem:** "We promise clients/ourselves regular posts and miss half
  of them." Marketing agencies, founders doing their own marketing.
- **Collections:** `post` (title, customer scoped optional, channel
  multiselect, stage Idea → Drafting → Review (approval to leave) →
  Scheduled → Published (terminal) / Dropped (terminal), publish date,
  draft url (Storage), owner person, published url).
- **Dashboard:** this week's posts by stage; posts due in 3 days still in
  Drafting; published per channel this month.
- **Rules note:** brand voice, approval rules per client, channel specs.
- **Agent routine:** draft from ideas, move to Review and wait; after
  publishing, record the URL; weekly: propose next week's ideas.
- **Not doing:** posting to social networks (Review → Scheduled is a
  person's or a publishing tool's step).
- **Missing:** date-range filters by week/month (`$startOfWeek`); a
  calendar view (today table/board only).

### 4. Support & requests

- **Problem:** "Client requests come by email, Slack and WhatsApp and some
  just disappear." Agencies on retainers, SaaS startups.
- **Collections:** `request` (title, customer scoped, channel select,
  priority select, stage New → Triaged → In progress → Waiting on
  client → Resolved (terminal) / Won't do (terminal, approval), owner
  person, due date, linked task url).
- **Dashboard:** open by priority; past due; waiting on client > 5 days;
  resolved this month per customer.
- **Rules note:** response-time promises per plan, triage rules, tone.
- **Agent routine:** turn incoming messages into requests, triage, open
  an Emperor task for real work, close the loop with the client.
- **Not doing:** being a full help desk (no email threading, no SLA
  clocks).
- **Missing:** link from request to Emperor task as a typed field (today
  a url); relative-date filters.

### 5. Vendors & subscriptions

- **Problem:** "We pay for tools nobody uses and contracts auto-renew."
  Every company past ~5 people.
- **Collections:** `subscription` (name, vendor text, cost currency,
  billing select Monthly/Yearly, renewal date, owner person, stage
  Trial → Active → Cancel requested (approval) → Cancelled (terminal),
  used by multiselect teams, contract url).
- **Dashboard:** monthly spend by team (sum); renewals in the next 30 days;
  trials ending.
- **Rules note:** who may buy, approval thresholds, how to cancel.
- **Agent routine:** 30/7 days before renewal, ask the owner keep or
  cancel; monthly spend summary.
- **Not doing:** paying or cancelling with the vendor.
- **Missing:** normalising yearly to monthly in a sum (computed field).

### 6. Objectives & KPIs (OKRs)

- **Problem:** "We set goals in January and look at them in December."
  Startups, agency leadership.
- **Collections:** `objective` (title, quarter select, owner person,
  stage Draft → Committed → Done (terminal) / Dropped (terminal)).
  `key_result` (title, objective → record, metric text, start/target/
  current number, confidence percent, owner person, updated date).
- **Dashboard:** key results by objective with current/target; key results
  not updated in 14 days; confidence < 50%.
- **Rules note:** how to write a KR, weekly check-in ritual.
- **Agent routine:** weekly ask each owner for the current number and
  confidence; agents pull numbers they have access to (analytics, Stripe)
  and update `current`.
- **Not doing:** setting the goals.
- **Missing:** progress as a computed percent; overlap with Emperor's
  existing objectives (decide: replace, or link).

### 7. Partners & referrals

- **Problem:** "Partners send us work and we never thank or pay them on
  time." Agencies with freelancer networks or referral partners.
- **Collections:** `partner` (name, type select Freelancer/Referrer/
  Agency, email, rate currency, skills multiselect, stage Vetting →
  Active → Paused / Ended (terminal)). Deal gets an optional `referred_by
  → partner` (needs CRM).
- **Dashboard:** active partners by skill; deals per referrer and value
  won.
- **Rules note:** referral terms, vetting checklist.
- **Agent routine:** suggest partners for a deal by skill; remind about
  referral payouts after a Won deal.
- **Not doing:** paying partners.
- **Missing:** a pack adding a field to another pack's collection (extend
  `deal`) — today packs only own their collections.

### 8. Incidents & postmortems

- **Problem:** "Same outage twice; nobody wrote down what happened."
  Startups and agencies hosting client sites.
- **Collections:** `incident` (title, customer scoped optional, severity
  select, stage Open → Mitigated → Resolved → Postmortem done (terminal),
  started/resolved datetime, owner person, postmortem url (knowledge note
  or Storage)).
- **Dashboard:** open by severity; resolved this month without
  postmortem.
- **Rules note:** severity levels, who is told, postmortem template.
- **Agent routine:** open the incident from an alert, keep the timeline
  as notes, draft the postmortem.
- **Not doing:** monitoring or paging.
- **Missing:** duration (resolved − started) as a computed field.

### 9. Assets & access (onboarding/offboarding)

- **Problem:** "When someone leaves we don't know which accounts and
  laptops they had." Any company with turnover.
- **Collections:** `asset` (name, type select Laptop/Account/Licence,
  assigned to person, status stage Available → Assigned → Returned →
  Retired (terminal)). Optional link to `subscription` (requires 5).
- **Dashboard:** assigned per person; licences unassigned.
- **Rules note:** onboarding and offboarding checklists.
- **Agent routine:** on offboarding, list everything assigned and open
  tasks to revoke each item.
- **Not doing:** revoking access itself; storing passwords (never).
- **Missing:** nothing structural; "per person" grouping on a person field
  must be checked in groupBy.

## Ranking

| Pack | How common | What agents can do | Effort | Depends on |
|---|---|---|---|---|
| Client delivery | Very high (every agency) | High: milestones, nudges, handover from Won | M | CRM |
| Support & requests | High | High: intake, triage, follow-up | M | — (CRM optional) |
| Content calendar | High for agencies | Very high: drafting is agent work | S | — |
| Hiring | Medium | High: screening, nudges, drafts | S | — |
| Vendors & subscriptions | High | Medium: reminders, summaries | S | — |
| Objectives & KPIs | Medium | Medium: chasing numbers | M | decide vs existing objectives |
| Partners & referrals | Medium (agencies) | Medium | M | CRM, pack field extension |
| Incidents | Low–medium | Medium | S | — |
| Assets & access | Medium | Low–medium | S | Vendors (optional) |

**Recommended next three**

1. **Client delivery** — closes the loop CRM → delivery → invoice, which is
   the core agency story.
2. **Content calendar** — small to build, and it's the pack where agents do
   most of the actual work, so it shows the product best.
3. **Support & requests** — every client-facing team has the "it got lost"
   problem, and it uses Emperor tasks well.

## What several packs need that doesn't exist

- Relative dates beyond `$today` (`$today-7`, start of week/month).
- Computed values: field vs field filters, simple formulas (used/sold,
  duration, yearly→monthly).
- A pack installing an event automation with an owning agent chosen at
  install time (e.g. Won deal → propose engagement).
- A pack adding fields to another pack's collection.
- A calendar view for date-driven collections.

## Open questions

1. Are these the right users, or should packs also target solo founders /
   non-agency startups?
2. Should Objectives & KPIs replace Emperor's existing objectives or stay
   separate?
3. Is "agents never act outside Emperor without a person" (no posting, no
   paying, no emailing candidates) the right line for every pack?
4. Which of the missing building blocks is worth building before the next
   pack: relative dates, computed fields, or pack-installed automations?
