# Five packs, designed

Proposal, 2026-12-18. Follows `pack-catalogue.md` (nine candidates); this picks
five and designs them to the level of a pack file. Nothing here is built yet.

## What companies actually track

Usage figures are not public, so this is triangulated from what template
galleries lead with and what owner surveys complain about.

- **Template galleries lead with the same few lists.** Airtable's small-business
  starters are a customer/contact tracker, a budget, a roadmap and an employee
  directory; its most-cited templates are the editorial (content) calendar and
  the CRM. Notion's business picks are CRM, projects & tasks, content calendar,
  and (less often) a hiring tracker. Softr groups the common Airtable uses as
  sales, marketing, project management, e-commerce/small business and product.
- **The work lives in spreadsheets, and they are fragile.** Xero's survey of
  1,000 US owners (Dec 2026): 77% track part of the business in spreadsheets,
  ~12 hours a week; 22% have lost one; 35% say they would last a month at most
  without them.
- **Things get lost between people.** Buddy Punch (2025, 534 operations
  respondents): 43% of leaders say the biggest breakdowns happen in project
  execution, 33% say work gets lost in hand-offs; informal tracking (sheets,
  email threads) is a named cause.
- **Money leaks quietly.** QuickBooks' small-business panel names manual
  processes as the top internal cause of late payment (covered by Invoices).
  Software spend: vendor studies put unused licences and forgotten renewals at
  roughly 25–35% of SaaS spend (directional: the sources sell SaaS tools).

Already shipped: **CRM** (contacts, deals) and **Invoices**. The five below
cover the rest of what keeps showing up: delivering the work, client
requests, content, software and vendors, and hiring.

## Design rules every pack follows

1. **The record is the current state; the note is how we work.** Each pack
   installs one knowledge note that tells agents the process and points them
   at the collection, so they never answer from an old note.
2. **One stage field, and the irreversible or outward-facing step is gated.**
   Anything that spends money, commits to a client, or affects a person's job
   needs a person's approval. Agents prepare it; a person moves it.
3. **Agents never act outside Emperor on these records** (no emailing
   clients or candidates, no posting, no paying, no cancelling a vendor).
   They draft and propose; a person sends.
4. **Link, never copy.** Customers, projects, people, deals and files are links
   (`customer`, `project`, `person`, `record`, `emperor://artifact/…`).
5. **One live view per pack**, built only from table panels with a live
   source (the only panel type that reads collections today).
6. **Sensitive packs ship with an access recommendation.** After install, the
   pack's note and the install screen say who should see it (Access, 0.43.7).

---

## 1. Client delivery

**Problem.** A deal is won and then the work disappears into chat: what was
sold, what is due, what the client has signed off. This is the 43% "breaks in
execution" and the 33% "lost in hand-offs".

**Needs:** CRM. **Who sees it:** everyone in delivery (default).

### Engagement (`engagement`, title `name`, stage `status`)

| Field | Type | Notes |
| --- | --- | --- |
| name | text, required | "Acme — website retainer" |
| customer | customer, required | |
| deal | record → deal | what was sold |
| project | project | the Emperor project where the tasks live |
| kind | select | retainer · fixed scope · hourly |
| status | stage | proposed → active → paused → **completed** (terminal) · **cancelled** (terminal, approval) |
| owner | person | account lead |
| value | currency | contract value or monthly fee |
| start_date / end_date | date | |
| renewal_date | date | retainers |
| hours_included | number | per month, retainers |
| health | select | on track · at risk · off track |
| health_note | longtext | why, one line, updated by the agent weekly |
| scope | longtext | what is in and out |

### Deliverable (`deliverable`, title `name`, stage `status`)

| Field | Type | Notes |
| --- | --- | --- |
| name | text, required | |
| engagement | record → engagement, required | |
| status | stage | planned → in progress → internal review → **sent to client** (approval) → changes requested → **accepted** (terminal) · dropped (terminal) |
| owner | person | agent or person doing it |
| due_date | date | |
| file | url | `emperor://artifact/…` the delivered file |
| client_feedback | longtext | |
| accepted_date | date | |

**Gates.** "Sent to client" (it leaves the company); "Cancelled" on an
engagement (a commercial decision).

**View: Delivery.** Deliverables due (not accepted, due ≤ today, sorted by
due date) · engagements by health (count) · deliverables waiting on the
client (status = sent / changes requested) · active engagements by owner.

**Agent's job (note "How we deliver").** When a deal is won, propose an
engagement (a person creates or approves it). Break scope into deliverables and
link Emperor tasks to each. Every Monday, set `health` + `health_note` from the
tasks' state. Prepare the client-facing message for a deliverable, never send
it.

**Later.** Hours used vs included needs a computed field; until then the agent
writes hours in `health_note`.

## 2. Support & requests

**Problem.** Client requests arrive by email, chat and calls and nobody owns
them; "it got lost" is the most common client complaint for service teams.

**Needs:** CRM (contact link). **Who sees it:** everyone (default).

### Request (`request`, title `title`, stage `status`)

| Field | Type | Notes |
| --- | --- | --- |
| title | text, required | one line, written as the client's need |
| customer | customer | |
| contact | record → contact | who asked |
| channel | select | email · chat · call · meeting · portal |
| type | select | question · bug · change request · access · billing |
| priority | select | urgent · high · normal · low |
| status | stage | new → triaged → in progress → waiting on client → **resolved** (terminal) · **declined** (terminal, approval) |
| owner | person | |
| received_at | datetime | |
| due_date | date | the promised answer date |
| first_reply_at | datetime | |
| description | longtext | the request in the client's words |
| resolution | longtext | what we did / told them |
| engagement | record → engagement | optional, if Client delivery is installed (see Later) |

**Gate.** "Declined": saying no to a client is a person's call.

**View: Requests.** Open by priority (count) · overdue (not resolved,
due < today) · waiting on client · new and untriaged (sorted by received).

**Agent's job (note "How we handle requests").** Log every request it sees in
chat as a record. Triage within the working day: type, priority, owner, a due
date by priority (urgent same day, high 2 days, normal 5). Draft the reply
for a person to send. A change request that is really new scope is flagged
to the account lead, not done.

**Later.** The `engagement` link needs "a pack field that depends on another
optional pack"; ship without it first.

## 3. Content calendar

**Problem.** The most popular template in every gallery, and the pack where
agents do the most real work: ideas, drafts, repurposing, reporting.

**Needs:** nothing. **Who sees it:** marketing (default everyone).

### Content piece (`content`, title `title`, stage `status`)

| Field | Type | Notes |
| --- | --- | --- |
| title | text, required | working title |
| channels | multiselect | blog · newsletter · LinkedIn · X · Instagram · YouTube · podcast |
| format | select | article · post · thread · video · carousel · email · case study |
| status | stage | idea → drafting → in review → **approved** (approval) → scheduled → **published** (terminal) · dropped (terminal) |
| owner | person | |
| campaign | text | groups pieces |
| customer | customer | for agencies doing client content |
| publish_date | date | |
| brief | longtext | audience, angle, call to action |
| keyword | text | |
| draft | url | `emperor://artifact/…` |
| published_url | url | |
| views / clicks / leads | number | filled by the agent a week after publishing |

**Gate.** "Approved": nothing goes public without a person's sign-off.

**View: Content.** This week and next (publish_date ≥ today, not published,
by date) · pipeline by status (count) · waiting for approval · published,
with views / clicks / leads.

**Agent's job (note "How we make content").** Keep at least three weeks of
ideas. Draft into Storage and link the draft. Never publish or schedule on
the channel itself. After publishing, fill the numbers once.

**Later.** A calendar layout (date-driven board) would suit this pack best.

## 4. Software & vendors

**Problem.** Roughly a quarter to a third of software spend is unused seats
and forgotten renewals, and nobody knows who owns which tool or contract.

**Needs:** nothing. **Who sees it:** owners/admins and finance: the pack
recommends restricting it at install.

### Subscription (`subscription`, title `name`, stage `status`)

| Field | Type | Notes |
| --- | --- | --- |
| name | text, required | "Figma" |
| vendor_url | url | |
| category | select | design · engineering · sales · marketing · finance · ops · AI · other |
| owner | person, required | who answers for it |
| status | stage | trial → **active** (approval) → under review → **cancelled** (terminal, approval) |
| cost | currency | per billing period |
| billing | select | monthly · annual · usage |
| renewal_date | date | |
| notice_days | number | days before renewal to cancel |
| seats | number | paid |
| seats_used | number | last check |
| contract | url | `emperor://artifact/…` |
| paid_with | text | "Company Visa" or similar, never the card number |
| notes | longtext | |

**Gates.** "Active" (starting to pay); "Cancelled" (the agent never
cancels; a person does it on the vendor's site and marks it).

**View: Software spend.** Spend by category (sum of cost, split by
currency) · next renewals (renewal_date ≥ today, by date) · under review ·
trials.

**Agent's job (note "How we buy software").** Add every tool that appears in
an invoice, receipt or chat. Each month, compare seats and seats_used and move
low-use tools to "under review" with a one-line reason. Create a task for the
owner `notice_days` before each renewal.

**Later.** "Renewing in the next 30 days" needs `$today+30`, which is small
to add; until then the view sorts upcoming renewals. Monthly-equivalent cost
needs a computed field.

## 5. Hiring

**Problem.** Small companies hire in bursts, with CVs in email and feedback in
chat. It is personal data, so it needs access control and care.

**Needs:** nothing. **Who sees it:** the pack recommends restricting it to
owners/admins and the hiring managers (Access, 0.43.7). This is the pack
that most needs it.

### Role (`role`, title `title`, stage `status`)

| Field | Type | Notes |
| --- | --- | --- |
| title | text, required | |
| team | select | engineering · sales · marketing · operations · design · other |
| hiring_manager | person, required | |
| status | stage | draft → **open** (approval) → on hold → **filled** (terminal) · closed (terminal) |
| location | select | remote · hybrid · on site |
| salary_range | text | |
| openings | number | |
| description | url | `emperor://artifact/…` job description |
| target_date | date | |

### Candidate (`candidate`, title `name`, stage `stage`)

| Field | Type | Notes |
| --- | --- | --- |
| name | text, required | |
| email / phone | email / phone | |
| linkedin | url | |
| role | record → role, required | |
| source | select | referral · job board · LinkedIn · agency · inbound |
| stage | stage | applied → screen → interview → **offer** (approval) → **hired** (terminal, approval) · **rejected** (terminal, approval) · withdrew (terminal) |
| cv | url | `emperor://artifact/…` |
| interviewers | person (multi) | |
| scorecard | longtext | structured: criteria and evidence |
| next_step_date | date | |

**Gates.** Opening a role (headcount is spend); an offer; hiring;
**and rejecting**. Agents may screen and summarise but never decide on a
person. Under the EU AI Act, AI that decides on candidates counts as
high-risk, so keeping the decision with a person is the safe default.

**View: Hiring.** Candidates by role and stage (count) · next steps due
(next_step_date ≤ today) · open roles with hiring manager.

**Agent's job (note "How we hire").** Turn an inbound CV into a candidate
record with the file linked. Prepare a screen summary against the role's
criteria. Schedule nothing and email no one: draft the message for the hiring
manager.

---

## Why not the other four candidates

- **Objectives & KPIs:** Emperor already has objectives; a pack would split
  them in two.
- **Incidents & postmortems:** valuable for software teams but narrow;
  Support & requests covers the client-facing half.
- **Partners & referrals:** CRM with a source field covers most of it.
- **Assets & access:** useful, but depends on the hiring/offboarding flow;
  better after Hiring proves out.

## Build order

1. **Support & requests**: smallest, useful to every client-facing company,
   no new building blocks.
2. **Client delivery**: closes CRM → delivery → invoice, the loop no
   spreadsheet does well.
3. **Content calendar**: most-used template, most agent leverage.
4. **Software & vendors**: clear money saved; better once `$today+N` exists
   (half a day).
5. **Hiring**: highest care (personal data, gated decisions); ships with an
   access prompt at install.

Building blocks, in order of value: `$today±N` relative dates (Vendors,
Support, Content); an access prompt at pack install (Hiring, Vendors); a
calendar layout (Content); computed fields (hours used, monthly cost).

## Sources

- Airtable, "Six starter templates for small businesses": https://blog.airtable.com/six-starter-templates-for-small-businesses/
- Softr, "Top 15 Airtable use cases": https://www.softr.io/airtable/airtable-use-cases
- Notion CRM templates: https://www.notion.com/use-case/crm
- Xero, "The Spreadsheet Tax" (survey): https://www.xero.com/nz/media-releases/spreadsheet-tax/
- Buddy Punch, "5 hidden causes of workplace slowdowns" (2025 survey): https://buddypunch.com/research-insights/5-hidden-causesof-workplace-slowdowns/
- QuickBooks Small Business Insights: https://quickbooks.intuit.com/r/small-business-data/small-business-insights
- ManageEngine, SaaS waste ebook: https://download.manageengine.com/saas-management/images/ebook-saas-ewaste.pdf
- Spendflo, SaaS spend management guide: https://spendflo.com/blog/complete-guide-saas-spend-management
