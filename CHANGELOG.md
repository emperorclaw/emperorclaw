# Changelog

All notable changes to EmperorClaw are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims
to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

At release time, rename the `## [Unreleased]` heading below to the version being
tagged (e.g. `## [1.2.0] — 2026-07-22`). The release workflow publishes the
top-most section of this file as the GitHub release body, so anything under it
ships in the release notes.

## [Unreleased]

## [0.48.1] - 2027-01-01

### Fixed
- Agents on connected computers can be updated to this version. 0.48.0 did not offer them the update, so they could not read new messages while working, and deactivating them did not stop their process. On each computer, download the 0.48.1 emperor-hermes.sh over the old one and then run emperor-hermes update: the old script alone installs the old version again.
- When EmperorClaw stops a deactivated agent's process, the agent shows as offline right away. Before, it could keep showing Online and Working for several minutes.
- The Deactivate window says that an answer in progress is cancelled, and shows that it is stopping the agent while you wait.

## [0.48.0] - 2026-12-31

### Added
- Deactivate an agent and reactivate it later, from the menu on its page or by right-clicking it. It gets no work and cannot act, and its process is stopped. Its chats, memory, files and profile are kept, and its chats are read-only meanwhile. Its automations are turned off and its objectives paused, and they do not resume by themselves when you reactivate it. For an agent on a connected computer, update the Emperor service on that computer first, or its process keeps running.

### Changed
- You can keep writing while a Hermes agent works. It reads each new message when its current step ends, without stopping, and covers it in the same answer. If it did not get to read one, that message is answered next. Next to the message box, choose Add to current work, Queue after current or Replace current work. Needs the agent updated to this version.

## [0.47.0] - 2026-12-31

### Added
- Automatic updates, in Operations and in Settings → Updates: turn them on, choose the hour, and EmperorClaw installs each new version by itself. Off by default. Needs Docker with access to the Docker socket.
- A script to change the database password: scripts/rotate-db-password.sh, or .ps1 on Windows. The Updates page warns when an installation still uses the old default password.
- Instructions for Codex, Claude Code and similar tools (AGENTS.md), and a ready-to-paste prompt to add an agent that is isolated from the others.

### Changed
- Agents that EmperorClaw runs have their own Docker network, so they can no longer reach the database container directly. Existing agents move by themselves, without a restart. An agent whose model runs in a container next to EmperorClaw stays where it is. On Docker Desktop an agent can still reach the published database port, so change the default password there.

### Fixed
- An agent created through MCP from one that only some people can use is now limited to the same people. Before, it was open to everyone in the company. Check the access of agents you already created this way.
- scripts/update.sh works on macOS. It stopped there saying another update was running.
- The Hermes guide said profiles isolate agents. They do not protect files: agents under the same Linux user can read each other's. The guide now says so and explains how to separate them.
- The Update button works again. It backs up the database, replaces the app and checks that it answers, and brings the previous version back if it does not. Installations on an older version need one more update by hand first (scripts/update.sh --docker).

## [0.46.6] - 2026-12-30

### Added
- Pause and resume a single agent, from the menu on its page or by right-clicking it. A paused agent shows a "Paused" badge.

### Changed
- Messages sent to a paused agent wait in EmperorClaw and are delivered in order when it resumes. A message its runtime had picked up just before the pause can still be given up after 24 hours if it came from the team chat or another agent. A runtime that connects with a company token and does not name its agent still receives messages while paused.
- A paused agent is no longer listed as a budget problem, a failure or a blocked agent, and its objective's follow-ups wait without using up their allowance. It gets no daily reviews or stall reminders, and its scheduled automations skip their runs instead of being paused after three.
- Connected apps and agents can no longer resume an agent a person paused. Going back to an earlier version starts paused agents again, so stop their runtimes first.

### Fixed
- An agent paused by a person stays paused until a person resumes it. Before, the monthly budget reset, a budget check, or saving a budget cap could start it again. Agents paused by hand are kept paused by this update, except those that had also reached their budget cap: those stay as budget pauses, which lift when the month changes. An agent whose cap you raised or removed after it ran out also shows as paused: resume it from its menu.

## [0.46.5] - 2026-12-28

Includes everything prepared for 0.46.4, which was tagged but never published.

### Added
- Sort a collection's table by clicking a column heading: up, down, then back to the default order. Amounts sort by amount, dates by date, stages in their own order, and linked clients, projects, people and records by name; empty values come last. The order covers every record, not only the ones shown, and this browser remembers it for each collection.
- The search box on a collection has a clear button, the page shows how many records match, and Export CSV follows the order on screen.

### Changed
- Searching a collection finds clients, people, linked records and stages by the name you see, and no longer matches hidden field names. Connected apps and agents get the same search and order from list_records.
- The collections an agent is told about now come with the key its tools use.

## [0.46.3] - 2026-12-28

### Added
- Connected apps such as Claude can remove a collection or bring it back, and list, install and remove packs (archive_collection, list_packs, install_pack, remove_pack). Changes ask a person first by default, and packs need an owner's or admin's own connection.

## [0.46.2] - 2026-12-28

### Added
- Collections open as a submenu in the side menu, in groups such as Clients & sales, Product, Money and Team. The Collections page uses the same groups and has a box to find one. ⌘K opens a collection by name.
- Each collection has a group you can change, or name yourself, in Edit fields.
- Remove a single collection, from its ⋯ menu. Its records are kept, and an owner or admin can bring it back at the bottom of the Collections page.

### Fixed
- Updating a pack no longer brings back a collection you removed from it.
- Dashboards skip the tables of a removed collection, and forms skip the fields that point to it, until it comes back.
- The fields of a collection can be edited after one it points to was removed.
- Limiting a list to nobody but owners also hid it from the person who runs the server. They now always see it.
- In lists where each person sees only their own rows, people can no longer approve their own holiday, hours or expense. An owner, an admin or someone named on the list decides.

## [0.46.1] - 2026-12-25

### Added
- Group work your own way: clients, products, or a type you name yourself, such as Locations or Cases. Choose during setup or in Settings → Modules. Each type gets its own page.
- Every client, product or own type has an About text and notes in the Knowledge base. Agents get them when they work on its tasks.
- Access: open a client or product to everyone, or only to chosen people, teams and agents. Its projects, tasks, files, notes and list rows follow, and you see who loses access before saving.
- Lists where each person sees only their own rows. New hours, holidays and expenses lists start that way. Owners, admins and agents see all rows.
- New automation: start work at a set time, when a date in a list is coming up, or when a list changes. It can make one task for each client, product or row.
- A list row can create a task, and shows its tasks and how far they are.
- Projects say what they are for, including the whole company, and can be about several clients or products.
- Agents and connected apps have tools for all of this: list_areas, get_area, create_area, update_area, archive_area, define_area_type, get_work_context and create_automation.

### Changed
- Client and product descriptions moved to the Knowledge base as their About text. Existing ones move by themselves when you update.
- Automations are the only place for repeating work. Agents can no longer add the old kind of schedule, which nothing ran.
- Busy dialogs are wider and use columns: tasks, projects, list rows and fields, access, automations, imports, invoices and adding agents.

### Fixed
- Search no longer shows the titles of list rows that belong to someone else in lists where people see only their own.

## [0.45.1] - 2026-12-25

### Added
- Setup: open any suggested agent to change its name, look, job title and what it takes care of, or add your own.
- Products: for companies that build products instead of working for clients. Pick clients, products or both during setup, or later in Settings → Modules. Each product has its own page, projects, files and notes, and the new Product pack adds ideas, features, releases and monthly numbers.
- Settings → Notifications → Email setup: connect Gmail, Microsoft 365, Resend, Brevo, Postmark or any mail server from the browser. Emperor checks it before saving and can send you a test.
- Search in Settings (press /), also from ⌘K.
- An empty chat now greets you, says what the agent does and offers a first line.

### Changed
- The tour is new: your lead agent shows you around, page by page, and you try things as you go. It starts on whichever page you land on first.
- The launch screen shows your team waking up, one by one, as each agent really comes online.
- The Development team is a lead and a developer who tests their own work. QA is still there as a specialist to add.
- Settings uses the full width, and Your profile is about four times shorter. Email alerts, email setup and the team channel are together in Notifications.
- What agents should know about your company is shown formatted, with Edit and a live preview.
- Computers moved from Settings to Agents → Computers, and you can connect one while adding an agent. Old links still work.
- More links between related pages: approvals to who decides them, failures to the setting that fixes them, empty pages to an agent that can fill them.

### Removed
- The second "new version" banner. The one that opens Settings → Updates stays.

## [0.44.1] - 2026-12-25

### Fixed
- Notification webhooks: the server now checks the address it calls, so a company admin can no longer make it fetch localhost, the LAN, cloud metadata or the app's own services. A public https address still works.

## [0.44.0] - 2026-12-25

### Added
- Settings → Claude, ChatGPT & other apps: pick your app, copy one address and sign in. Connected apps are listed there with Disconnect.
- Settings → General: change your company's name and what every agent should know about it.

### Changed
- Settings is grouped as You, Company, Connections and Installation. Runtime hosts is now Computers, Access tokens is API tokens, Agent routines is Daily review & reminders, Direct chats is Agent chats, Model pricing is Model prices and Instance is Sign-ups & name. Old links still work.
- API tokens are grouped by what uses them (agents, apps, screens, made by hand), and unused ones are marked. Only owners and admins see the page.
- The Slack/Discord channel is in General, and updating the starter notes is in Knowledge base.

### Fixed
- Approving Claude, ChatGPT or another app works in Chrome again. After Approve, the browser blocked the way back to the app, so the connection never finished.
- Someone who may not connect apps is told so before pressing Approve.

### Removed
- Settings → Advanced setup. Connecting an agent you already run is in Add agent, and each agent's page has its commands and setup prompt.

## [0.43.25] - 2026-12-23

### Fixed
- Files shows how many files a folder really holds, with a button for more. Before, only the newest 100 were listed and the rest could not be reached by browsing.
- The automation map runs from top to bottom and opens on the first steps at a readable size, and it follows the light theme instead of staying black.
- The update panel shows what changed in a release. The notes of recent releases were published empty.

## [0.43.24] - 2026-12-23

Found by going through every page of a company with months of real work in it.

### Changed
- An agent's role shows as its short title in lists, badges, the org chart and chats. The full job description is on the agent's page, with "Show more".
- The task board and list show the latest 25 tasks of a column, with a button for more, and tasks show the agent's own face.
- On Home, "What's moving" and "Work in motion" sit under the live view instead of leaving an empty gap beside a long "Needs you" list.
- Automations: the map keeps its size beside a long list of runs, and the latest four runs show first.

### Fixed
- "Working now" no longer counts an agent whose task has not moved for hours and that has nothing running.
- Agents' "[no-reply]" markers no longer appear in chats, previews, unread counts or the activity feed, and the feed no longer repeats the same line.
- Pages open at the top instead of a few pixels down with the title cut.
- Long notifications and search results stop at two lines, and search results no longer show `**`.
- In the agents list, badges no longer cover the name or the status dot.
- Clients count blocked tasks as open and blocked, and a task that kept failing is described in words instead of by its id.
- An automation run that never reported back says so instead of "running" for weeks.
- Runtime hosts show a short reason instead of a web server's HTML error page, and the audit log names the host.
- Operations counts only runtimes heard from in the last 15 minutes. Update notes are formatted, and error details open on request.
- Very large token counts read in billions, and model providers are spelled their own way.

## [0.43.23] - 2026-12-23

### Changed
- First-run setup is five short screens instead of seven, and six clicks to launch instead of nine: welcome, your company, AI model, your team, launch. Ready-made lists are picked from your kind of company and added on the way (change them on the same screen), and private chats, the daily review and notifications moved to an optional section.
- Your team is now the star of setup. You meet the agents as characters, rename them on their cards, and on launch they all appear at once and wake up one by one as they come online. The same characters then work on Home.
- Creating a company asks for the password once, with a button to show it.
- Pasting a model key picks its provider, and Enter checks it and continues.
- The agent download shows its progress from the first screen.
- The installer no longer asks a Mac or a Windows desktop for a domain, and over SSH it prints the exact command to reach the app from your own computer.
- The tour starts on Home only, in the corner, and no longer covers the first chat with your lead agent.

### Fixed
- When Docker stops answering during launch, setup says so once in plain words, with one "Try again" for the whole team, instead of repeating a technical error per agent under "starting".
- On phones, the button that opens your lead agent's chat no longer runs off the screen.
- The name you give in setup shows in the sidebar straight away.
- Chat previews no longer show Markdown marks such as `**`.

## [0.43.22] - 2026-12-23

### Changed
- Every window and list now closes with the same motion it opened with; some used to vanish at once.
- The agent panel on Home and the update card follow the light theme.
- Packs on phones: browse the list, open one pack, and go back.
- Operations uses plain wording and shows two cards per row on phones.
- Timeline names every task in full under "Where the time went".

### Fixed
- "Forgot password" and the reset link opened the sign-in page instead for anyone signed out.
- Windows taller than the screen now scroll; on phones, "Create a file" hid its own button.
- Operations showed 0 members, agents, companies and sessions, and never a last session.
- Times just after midnight read "24:18" instead of "00:18" in some browsers.
- Channel notifications offer every kind, including stalled tasks, paused conversations and handovers.
- Agent configuration: the model picker no longer covers "Last seen".
- Unread counts in Messages are readable in light mode.
- Costs tabs, the invite form, Runtime hosts and the password reset pages fit phones.

## [0.43.21] - 2026-12-23

### Changed
- Home: a small team sits in the middle of the room, names stay whole, and the count of waiting agents says "Waiting".
- New task: starts in the title, and Create stays in view while the form scrolls.
- Views: Refresh, Pin and Edit stay in the toolbar; History, Transfer, Archive and Delete move to a More menu.
- Inbox: titles show in full, actions sit below the text on smaller screens, search gets its own row on phones, and Dismiss has its own icon.
- One main-button colour across Tasks, Clients, Knowledge base, agent setup, the tour and the sign-in pages.
- Every disclosure uses the same small arrow, which turns as the section opens.
- File preview, sign-in pages, the tour and live status use the app's own motion; the preview now fades out when closed.
- Plainer words in Agents, Clients, Costs and team chat.

### Fixed
- Agent failure badge joined two counts as text ("01") instead of adding them.
- Client incidents name the task instead of its id.
- File preview text was unreadable in light mode.
- Tasks page no longer logs a hydration mismatch.
- Clipped or crowded text in Timeline, task runs, agent health, Budgets and client projects.

## [0.43.20] - 2026-12-23

### Changed
- Messages, Files, Timeline, Automations and People got the same design pass as the rest of the app, on desktop and phone.
- Signup, documentation and links use the brand blue in both themes.
- The sidebar scrolls to the current page on short windows.

### Fixed
- Search results for records show readable fields instead of raw JSON, and note snippets no longer show Markdown marks.
- The Timeline date range no longer runs off a phone screen.

## [0.43.19] - 2026-12-23

### Changed
- Whole-app design pass: calmer Home header with the pause control beside the title, plainer KPI labels, wrapping agent names, and a "Connecting…" live pill instead of a false offline on load.
- The clients section is now called Business; page headers wrap their actions beside the title.
- Tasks: "More filters" is a button in the control row.
- Clients: neutral summary tiles that tint only when something needs action, theme-aware colours, no internal ID chip.
- Knowledge base fills the screen, opens its only folder, and the editor toolbar wraps and follows the dark theme.
- Agents: roomier detail panel and cleaner configuration labels. Settings shows its section list from tablet width.
- Setup: teams that already have agents get a profile-only welcome.

### Fixed
- Signing out no longer logs a client session fetch error.

## [0.43.18] — 2026-12-23

### Changed
- Setup and the connect dialog say agents can run on this same server, not only on another machine ("Run agents on this machine or another").
- If starting the team fails outright, setup shows "Your team didn't start" with Try again and Run agents on this machine or another, instead of an empty screen with a chat button that did nothing.
- The Everyone chat says who sees it and how to get an agent's reply.

### Fixed
- Provider cards in setup no longer overlap the Recommended badge; the role placeholder no longer gets cut off.

## [0.43.17] — 2026-12-23

First-run setup, reworked so a new company is useful out of the box.

### Added
- Setup has a **What you track** step: it suggests the packs that fit your kind of company (an agency gets CRM, Client delivery, Content calendar and Invoice tracking) and installs them in one click.
- Anthropic and OpenAI keys in setup, checked before any agent starts.
- When this server can't start agents itself, setup offers **Connect a computer** (the runtime-host command, opened right there) or connecting an agent you already run, instead of ending setup.
- Home shows **Finish setting up your team** while the company has no agents, and reopens setup where you left off. "Set up later" can now be undone.

### Changed
- Creating the company signs you in and goes straight to setup; no second login.
- One question about your kind of company now sets the starting modules, teams and packs (the separate "How will you use Emperor?" question is gone).
- The company overview note starts with your own description from setup, and the Knowledge base opens on it.
- The guided tour is six stops and never opens over setup.
- Signup: "Create your company", a one-line beta agreement with the full notice a click away.
- Wording: Live view, Clients folder in the starter Knowledge base, client instead of customer in pack descriptions, EmperorClaw as one word everywhere.

### Fixed
- The mobile tab bar showed through setup; dialogs opened from setup appeared behind it.
- The connect-a-computer command warns when it points at localhost, which another machine can't reach.

### Note
- 0.43.16 was tagged but never published (its CI failed on a stale Apple chat bundle and pinned pack versions). Its changes ship in this release.

## [0.43.16] — 2026-12-23

Product clean-up, phase 1 of the December product audit: one name per thing, one door per feature.

### Changed
- **Menu**: Work is Tasks, Automations, Timeline, Files. A new **Clients** section holds Clients, Collections, Views and Knowledge base. Activity is now **Audit log**. Page labels match the menu section each page sits in.
- **Names**: Customers → **Clients** (menu, pages, filters, collection fields; pack fields renamed too, and packs get a version bump so installed companies see the update). Message groups → **Teams**. Workspace → **Company** in user-facing copy. "Hire agent or team" → **Add agent**. "Knowledge & Rules" → **Knowledge base** everywhere. The team chat is **Everyone**. The brand is written **EmperorClaw**. Labels are in sentence case.
- **Sign-in** button says **Sign in**.
- **Inbox** has two tabs: Inbox and **Approval history**. Approval history lists decided approvals only; anything still waiting points back to the Inbox. The "Decision Queue" title is gone.
- **People** has its own address, `/people`, in the Team menu. Old Settings → People links redirect there.
- **Settings** opens on Your profile. Settings → People & access is gone, and Agent connections merged into Advanced setup (`?tab=connections` still works).
- **Model pricing** moved from the Costs → Budgets tab to Settings → Model pricing.
- **Agents** header: Health and Add agent only (Org chart and Costs are in the menu). Agent health no longer shows cost; that lives on Costs.
- **Files**: "Root" is "All files", the badge counts files, and the Refresh button is gone. Automations drops the "Documented" counter. The task page breadcrumb says Tasks.
- The **guided tour** follows the current menu.

### Fixed
- No more "Encountered a script tag" console error on every page (the page language is set from a client effect).

### Removed
- Unused components: the goal hub, the old public home page and the old workspace tour.

## [0.43.15] — 2026-12-19

### Changed
- **Projects is now Tasks**, because the page is a board of tasks. A new **Projects** view on it lists every project with its client, lead, status and progress; click one to see its tasks.
- **Collections: one "…" menu** for Import, Export CSV, Who can see this and Edit fields. Search, stage, Table/Board and New stay in view. Export only shows when there are records; a lock badge shows when a collection is restricted.
- **Costs live on Costs.** Home drops its "Performance & reported costs" panel for links to Costs and Timeline; Timeline drops its token and cost totals and links to Costs.
- **Home** drops its own search box (⌘K searches everything) and the tagline.
- **One way into chat:** the floating chat bubble is gone; Messages has every chat.
- **Knowledge base:** the link graph is folded into one line ("Link graph · N links") and opens on click, so the note gets the space.

## [0.43.14] — 2026-12-18

### Changed
- **Packs: find one instead of scrolling twelve.** With no collections yet, Collections shows "Start with a pack": a search and the four most companies start with (CRM, Client delivery, Invoices, Time & leave). Every pack is in a pack browser with search (it knows the words people use: GDPR, PTO, ATS, receipts…), categories, and the pack in full: each list's stages, which steps wait for a person, and what to ask an agent. Once you have collections, packs sit behind "Browse packs" and a banner appears only when an installed pack has an update.
- **Forms show what matters at each stage.** A field can be tied to stages (`showWhen`): a lost reason appears once a deal is lost, a refusal reason once a request is refused, the leaving checklist once someone is offboarding. Eleven packs use it. New records start at the first stage.
- **Add a customer from any customer picker**, so a deal or request for a new client is logged without leaving the form.
- **CRM v2:** deal owner, and "last contacted" on contacts.
- **Customer pages show the client's records** (deals, invoices, requests, contracts…) from every collection, newest first.
- Page titles match the menu: Customers, Agents, Org chart, People, Messages, Files, Knowledge base.
- People hides the installation-wide role column unless someone administers the installation.

### Fixed
- Files: column headers no longer overlap when the file pane is narrow.
- Knowledge base: with no links between notes, the graph no longer draws one giant circle under the editor.

## [0.43.13] — 2026-12-18

### Added

- **Privacy & data pack.** The GDPR records every company must keep: the
  record of processing (purpose, lawful basis, data, systems from
  Subscriptions, transfers, and how long each kind of data is kept), data
  subject requests with the one-month answer date Emperor calculates, and
  data breaches with the 72-hour notification date. Answers, refusals and the
  notify-or-not decision need a person; no field invites ID document copies.
- **Security & trust pack.** Security incidents with severity, timeline and a
  postmortem a person signs off, quarterly access reviews, the risk register
  (accepting a risk needs a person) and policies with calculated review dates
  and acknowledgements: the evidence security questionnaires and audits ask for.
- **Content calendar pack.** Posts, articles, newsletters and videos per
  channel from idea to published, for the company or its clients; only a
  person approves, and published pieces lock.

## [0.43.12] — 2026-12-18

### Added

- **Bill a client.** Emperor drafts each client's invoice from work it
  already knows about: accepted deliverables with a price (Client delivery),
  approved billable hours at the engagement's hourly rate (Time & leave) and
  rebillable expenses (Spend). On the Invoices page, **Bill a client** shows
  everything not invoiced yet, flags what is missing a price or rate, and
  creates one draft with its lines and total. A person approves it ("Approved
  to issue"); an agent then issues it in the billing tool and fills in the
  real number. Billed items are marked so nothing is billed twice, and voiding
  an invoice frees them again. Agents get `prepare_invoice` and
  `draft_invoice` (also over REST); drafting is an action permission a company
  can set to ask first.
- Client delivery 2: an hourly rate on engagements and a price on
  deliverables. Invoice tracking 2: the "Approved to issue" stage and invoice
  lines. Time & leave 2 and Spend 2: the billed marker.

### Changed

- Upgrading a pack keeps what the company added: its own fields stay visible,
  and options its records still use stay even when the new version dropped
  them.

## [0.43.11] — 2026-12-18

### Added

- **Hiring pack.** Open roles with a scorecard and candidates screened
  against it (fit, evidence per scorecard line), interviews, and a "delete
  by" date Emperor calculates from the decision so rejected candidates' data
  is not kept too long. Opening a role, offers, hires and rejections need a
  person; a hired record locks. The live view shows open roles, the pipeline,
  interviews due, candidates waiting over a week, strong fits and data due
  for deletion. Note "How we hire" and the `emperor-hiring` skill.
- **Spend pack.** Expenses with receipts (an agent reads the receipt and
  fills the expense) and purchase requests asked before buying. Approving and
  rejecting need a person; reimbursed and booked expenses lock. The live view
  shows what to approve, what we owe people, missing receipts, rebillable
  costs and the last 30 days by category. Note "How we spend" and the
  `emperor-spend` skill.
- **Easier first setup in Collections.** A new company sees how collections
  work in three steps. Packs are grouped by area (Sales & clients, Money,
  People), each says which steps a person approves, and an installed pack
  shows example requests to copy and give an agent; an empty collection shows
  them too.
- **Searchable pickers.** Customer, project, person and linked-record fields,
  and any list of 8 or more options, are now searchable dropdowns. Linked
  records search on the server, so long lists work.

### Changed

- A collection page no longer shows "Collection" above its name next to the
  "Collections" back link.
- The Invoice tracking pack no longer names a specific invoicing product; its
  provider list is now accounting software, Stripe, Xero, QuickBooks, Holded,
  an accountant or other (new installs).

## [0.43.10] — 2026-12-18

### Added

- **Support & requests pack** (needs CRM). Requests from any channel with
  customer, contact, type, priority, owner, a promise in days and a due date
  Emperor calculates from it, first reply, resolution and a "new scope" flag
  for the account lead. Feedback keeps feature requests, complaints and praise
  with how many clients asked. Declining a request, and planning or declining
  feedback, need a person. The live Requests view shows overdue, untriaged,
  open by priority, waiting on the client, new scope and the most asked-for
  ideas. Note "How we handle requests" and the `emperor-support-requests`
  skill.
- **People ops pack.** Team members from accepted offer to last day (role,
  team, manager, employment, start, probation end Emperor calculates,
  right-to-work check, joiner and leaver checklists) and Equipment (serial,
  holder, warranty end Emperor calculates, disk encryption). Moving someone
  to Offboarding or Left needs a person, and Left locks the record. It keeps
  no salaries, ID numbers or health details. The live People ops view shows
  joiners and leavers, probations ending, missing right-to-work checks, team
  sizes, equipment by status and unencrypted devices. Note "How we bring
  people in and out" and the `emperor-people-ops` skill.

### Fixed

- The iPhone chat receipt test no longer fails when a slow machine drops the
  animation frame that showed "Sent".

## [0.43.9] — 2026-12-18

### Added

- **Calculated fields.** A field can declare `compute`: a date as another
  date minus or plus a number of days (`date_minus_days`, `date_plus_days`),
  or a number as the sum of other number fields (`sum`). Emperor calculates it
  on every save and stores it, so filters, sorts and views use it; writing a
  different value is refused with a message naming its inputs. Forms show it
  read-only and `get_collection` marks it "calculated; never set it".
- **Vendors & contracts pack.** Subscriptions (owner, cost, billing, renewal,
  notice, seats paid and used, personal data, DPA) and Contracts (counterparty,
  kind, side, term, auto-renewal, notice, key terms, signed file). Emperor
  calculates **Cancel by** and **Notice by**. Paying, cancelling, sending for
  signature, signing and terminating need a person. The live view shows
  notices due in 60 days, decisions due in 45 days, spend by category, tools
  under review, the subprocessor list and vendors missing a DPA. Note "How we
  buy and sign" and the `emperor-vendors-contracts` skill.

- **Time & leave pack.** Weekly timesheets (person × week × project, hours
  per day and a calculated total, billable, customer) that are submitted, approved by a
  person and then locked, and leave requests (holiday, sick, personal,
  parental, unpaid) approved or declined by a person and locked once approved.
  They are the daily working-time and holiday records employers must keep (EU
  working-time rule, UK holiday records). Agents prepare and submit, never
  approve; sick leave records the type and dates only. Installs the live
  **Time & leave** view (waiting for approval, who is away in the next two
  weeks, approved hours by person, billable hours by customer, overdue
  drafts), the note "How we track time and leave", and the
  `emperor-time-leave` skill.
- **iPhone shows locked records.** A record in a locked stage shows the lock
  and offers no stage moves, except to an owner or admin reopening it.

## [0.43.8] — 2026-12-18

### Added

- **Client delivery pack.** Engagements (retainer, fixed scope or hourly,
  linked to the won deal and the Emperor project, with account lead, value,
  renewal, weekly health and scope) and Deliverables (planned → in progress →
  internal review → sent to client → changes requested → accepted). Sending to
  the client and cancelling an engagement need a person's approval. It installs
  a live **Delivery** view (due in 7 days or late, waiting on the client,
  health, at-risk engagements, renewals in 60 days), the knowledge note "How
  we deliver", and the `emperor-delivery` skill. Requires CRM.
- **Locked stages.** A stage option can be `locked: true` (Edit fields →
  "Locks the record"). A record there keeps its values, owner and links and
  cannot be archived; notes are still allowed. Only an owner or admin can
  reopen it, by moving its stage back on its own, which is on its history.
  Agents are refused with a message saying to add a note and ask a person.
  The Client delivery pack locks accepted deliverables; timesheets and signed
  contracts are next.
- Record filters document relative dates (`$today+30`, `$today-7`) for
  agents; they already worked.

## [0.43.7] — 2026-12-18

### Added

- **Who can see a collection.** An owner or admin can limit any collection to
  chosen people, groups and agents (Access, on the collection page). Everyone
  else does not see it at all: not in Collections, a record link, ⌘K search,
  view panels, export, the knowledge search, the MCP tools or the iPhone app.
  Owners and admins always see every collection. Company-wide stays the
  default. Changes are written to the audit log as `collection.access_changed`.
  Migration `0097` adds `collections.access_json` (null = everyone).
- **Uninstall a pack.** Collections → Packs → Uninstall archives the pack's
  collections, views and knowledge notes; records are kept, and installing the
  pack again brings everything back. A pack another installed pack needs (CRM
  under Invoices) says so instead of uninstalling.
- **Records in the agents' knowledge search.** `search_knowledge` (MCP) and
  `GET /api/mcp/knowledge/search` return matching records the agent may see
  next to notes ("Deal: Acme retainer · Negotiation — get_record <id>"), and
  the knowledge index lists the collections, so an agent asked about a deal
  finds its current state instead of an older note.
- **Collection tools for REST bridges (Hermes).** `POST
  /api/mcp/records/<tool>` runs the nine collection MCP tools for bridges that
  speak REST. It goes through the MCP server, so action permissions, gated
  stages, the module switch and access lists apply exactly as over MCP. The
  Hermes plugin registers them as `emperor_list_collections` …
  `emperor_archive_record`; bridge and plugin 0.43.7.
- **iPhone: open file fields.** A record's file link opens the file in place
  (Quick Look), and web links open in Safari.
- **First-run tour** has a Collections stop when the module is on.
- **Pack catalogue draft** (`openspec/changes/typed-records/pack-catalogue.md`):
  nine candidate packs from real company problems.

### Changed

- The collection page's back link is now a "‹ Collections" breadcrumb.

## [0.43.6] — 2026-12-18

### Added

- **Collection design guide for agents.** A new manual section,
  `collections` (`get_emperor_manual`), teaches agents to design collections
  well before `define_collection`: check existing collections and packs
  first, when a list beats a note or task, one stage field with terminal and
  approval-gated ends, the narrowest field types, linking customers and
  records instead of copying, and the live view and knowledge note to add
  afterwards. `define_collection` points to it, and it is published as the
  `emperor-collections` skill (`clawhub/emperor-collections/SKILL.md`). The
  section leaves the manual when the Collections module is off.

## [0.43.5] — 2026-12-18

### Fixed

- Rebuilt the bundled iPhone chat stylesheet; 0.43.4's release check
  stopped on it, so 0.43.4 was never published. Same changes as 0.43.4.

## [0.43.4] — 2026-12-18

### Fixed

- An agent's request to move a record into a gated stage reads "Move Acme
  website retainer to Won" in the Inbox instead of the generic permission name.
- Live tables show a Storage file (an invoice PDF) as "Open file", opened in
  Quick Look, instead of its `emperor://` address.
- Collection cards name their pack ("Invoice tracking") instead of its key.

## [0.43.3] — 2026-12-18

### Added

- **Invoice tracking pack.** Invoices issued by your provider (InvoiceAI,
  Stripe, your accountant) tracked as records: number, customer, deal, amount,
  issue, due and paid dates, provider and PDF, moving Draft → Sent → Overdue →
  Paid. Void needs a person's approval. A live **Receivables** view (by
  status, past due, open by due date) and a "How we invoice" note come with
  it, and the `emperor-invoices` skill (`clawhub/packs/invoices/SKILL.md`)
  teaches agents the daily overdue check. Emperor never issues invoice
  numbers. Installing it installs the CRM pack first.
- A link field can hold a Storage file (`emperor://artifact/<id>`), shown as
  "Open file" and opened in Quick Look.

## [0.43.2] — 2026-12-18

### Changed

- **Files open where you are.** A file an agent shares in chat (a card, a
  link or an attachment) opens in a Quick Look viewer over the conversation
  instead of a new tab on the Files page: images, PDFs, video, audio,
  markdown, CSV, JSON, text, Word and Excel. Space or Esc closes it, the arrow
  keys step through the other files in the conversation, and Download and
  Show in Files are one click away. ⌘-click still opens the link itself.
  Image attachments show a thumbnail, and the whole attachment chip opens it.
- **iPhone:** file cards and links in chat open in the native viewer, not
  the Files page in Safari (needs the next app build).

## [0.43.1] — 2026-12-18

### Fixed

- The iPhone app's offline chat bundle is rebuilt for 0.43, so the release
  check passes. No change in behaviour.

## [0.43.0] — 2026-12-18

### Added

- **Collections (typed records).** Your own lists with fields, such as Deals,
  Contacts or Invoices, for anything people filter, count or move through
  stages. 18 field types, a stage field with a board, filters in the URL, CSV
  import and export, record history and notes, and global search. Access works
  like views and knowledge: a collection's scope is the ceiling, and a record
  filed under a customer or project is seen only by those who can see it.
  Owners and admins define collections; members edit records. The new
  `collections` module (on by default) switches all of it.
- **Agents work collections.** Nine MCP tools: `list_collections`,
  `get_collection`, `define_collection`, `list_records`, `get_record`,
  `summarize_records`, `create_record`, `update_record` and `archive_record`.
  `define_collection` asks a person first. A stage marked "needs approval"
  (for example Won) asks too (`record_gated_stage`): the other changes save,
  and the agent repeats the call once it is approved. Record events
  (`record.created`, `record.updated`, `record.stage_changed`,
  `record.archived`) start event automations, filtered by collection and stage.
- **Live tables in views.** A table panel can read a collection
  (`data.source`) instead of pushed rows: it is filled on every open with the
  viewer's own access and never goes stale. Filters accept `$today±N`.
- **Packs, starting with CRM.** One click installs Contacts and Deals (on top
  of your customers), a live Sales pipeline view and a "How we sell" note.
  Installing again is safe. The `emperor-crm` skill
  (`clawhub/packs/crm/SKILL.md`) teaches agents the sales routine.
- **iPhone:** a Collections shelf on Home; browse records by stage, change a
  stage (locked stages are marked) and add notes.
- **Approval outcomes on the record.** Approved, rejected, dismissed and
  expired stage asks are written to the record's history.

## [0.42.25] — 2026-12-14

### Fixed

- **No phone alert for agent work that isn't for you.** When the system or
  another agent gave an agent work (a task assigned, an org-chart report), the
  agent's answer in its direct chat buzzed the last person who had written there,
  as if it were a reply to them. A direct-chat reply now pushes only when it
  answers a person's message.

## [0.42.24] — 2026-12-12

### Fixed

- **Agents answer Claude and ChatGPT.** A person's assistant connected over MCP
  (a company-wide token that records the person, e.g. `oauth:Claude`) posted with
  `send_message` as an anonymous *agent*. In a direct chat a follow-up sent by
  `threadId` was routed `not_addressed`, so the agent never woke, and every post
  counted toward the agent-loop guard. When no `agentId` is named, the message
  is now the person's own human message, shown as "Jose via Claude"
  (`viaAssistant` metadata; the label comes from the connection's name). Agents
  answer it exactly as if the person had typed it. Naming an `agentId`,
  `wake:false`, and tokens that record no person keep the old agent post.
  Another person's private chat and agent pair threads stay closed to it, as in
  the app.
- **Assistants see how to talk to agents.** Clients cut server instructions
  after about 2 KB, so the "Talking to agents" guide (after the agent rules) never
  reached Claude. For connections with no agent it now comes first and says to
  leave `agentId` out rather than speak as an agent.

## [0.42.23] — 2026-12-10

### Fixed

- **`search_knowledge` matches words, not one literal phrase.** A multi-word query
  was applied as a single `%query%` substring, so `lease_owner claim lease_until`
  returned 0 while `lease_owner` found the note. Queries are now tokenised
  (stopwords dropped, accents folded — `aprobacion` finds `aprobación`), every
  token must appear in the note, and a sentence that matches nothing is retried
  on its leading half before the answer is "no results". The rules live in
  `src/lib/knowledge-search.ts` with unit tests.
- **`PATCH /api/mcp/tasks/{id}` keeps `blockedReason`.** The MCP route never
  forwarded it, so `{state:"blocked", blockedReason:"..."}` answered 400 and an
  agent's blocker left the card sitting in `in_progress`. The human route already
  forwarded it; this closes the same class of drop that `blockedByTaskIds` hit in
  0.42.9.

## [0.42.22] — 2026-12-10

### Fixed

- **`deploy` is an action an agent can ask for.** It was governed everywhere
  except where the ask is written: the policy catalog and the UI knew `deploy`,
  while neither `request_approval` schema named it — the MCP server tool and the
  Hermes plugin both offered only `task_done`, `send_email`, `spend`, `publish`,
  `delete`. A release ask was therefore born as `publish`, which mis-reports what
  is being approved, and an agent had no way to say what it was actually asking
  for. Both schemas now name `deploy` and say to use it for a release, never
  `publish`; `deploy` also joins `EXTERNAL_ACTION_TYPES`, so labels and expiry
  vocabulary treat it as the governed external action it is. A new test fails
  whenever a governed action type is offered by one surface and not the other,
  which is the shape of this defect. Policy is unchanged: this decides whether a
  governed deploy ask can be raised and decided, not who may deploy.

- **A deploy ask is proven decidable, not assumed.** An integration test raises a
  `deploy` ask over the MCP tool and over REST, asserts the card records
  `actionType=deploy` with a real approver chain (not the chain-less legacy shape
  `decide_approval` answers 404 on), decides it as an approver, and asserts the
  approved deploy resumes the task instead of closing it.

## [0.42.21] — 2026-12-10

### Fixed

- **A governed ask can no longer stay pending forever.** The expiry sweep was an
  allow-list: it expired `send_email`, `publish`, `spend`, `delete` and
  action-policy cards, so a `deploy` (or any later key) raised through
  `request_approval` — which writes no `metadata.kind` — never expired, and cards
  routed to the owners/admins fallback had no timer at all because escalation
  skips that tier. Expiry is now default-include: every pending ask expires after
  48 h except a task closure (`TASK_CLOSURE_ACTION_TYPES`, exactly `task_done`),
  which is a sign-off on live work rather than an intent to act. Expiry still
  never approves anything — the requester is told not to act and to ask again.
  An ask pending when this ships is swept on the next tick, by design; see
  `docs/design/approval-expiry.md`.

- **The Hermes installer pins the interpreter it resolved.** `emperor-hermes update`
  wrote only `packages` and `schema` into `facts.json`, so the generated wrapper fell
  through to the newest `environments/*/venv` by mtime; a second environment appearing
  on the host would silently change which interpreter every profile executes at its
  next restart. `pin_environment` now writes the resolved venv to `facts.json`, and the
  wrapper reads `packages.venv.environment` and that pin before the mtime fallback.

- **A fenced compaction retries instead of failing the turn.** A `session.mutate`
  refused against a stale snapshot (`compaction.end status=interrupted
  summary=revision_conflict`) surfaced as "timed out waiting for compression aux call";
  the compress RPC now retries against a fresh snapshot.

## [0.42.19] — 2026-12-09

### Fixed

- **The Hermes installer survives a re-provisioned environment.** `emperor-hermes.sh` now writes the bridge interpreter as a small wrapper that reads `installs/<key>/facts.json` on every start and falls back to the newest `environments/*/venv/bin/python` under that key, instead of pinning one `environments/<hash>/venv/bin/python`. When Hermes re-provisioned the environment behind the same install key, the old pinned wrapper pointed at a directory that no longer existed, the bridge failed to restart, and `emperor-hermes status` still reported the runtime as healthy. `status` now reports such a wrapper as `STALE`, and `EMPEROR_HERMES_PRINT_TARGET=1` prints the interpreter it resolves.

### Changed

- **Bridge 0.42.19 carries no protocol change.** The number moves only so the release publishes the installer: `emperor-hermes.sh` and the bridge bundle are attached to a `v*` tag only when the tag equals the bridge version, so an installer-only fix cannot ship under an app-only tag.

## [0.42.18] — 2026-12-08

### Added

- **Full file management over MCP.** Claude, ChatGPT, Codex and agents connected to Emperor's MCP server can now browse Storage (`list_folder_contents`), read and download files (`read_artifact`: text, images, or any file as a blob or base64), upload (`upload_artifact`, text or base64, straight into a folder path), edit in place (`replace_artifact`), move and rename in bulk (`move_artifacts`), delete (`delete_artifact`), and create, rename, move and delete folders (`create_folder`, `update_folder`, `delete_folder`). Before, MCP could only list files. The same scope and private-upload rules as the REST API apply, and each write is an agent action you can set to off, ask or allowed.

### Fixed

- **Moving a file no longer overwrites another file with the same name** in the target folder: the move is refused with the other file's id.
- **Renaming a folder rebases the paths beneath it by prefix only**, so a folder name that repeats deeper in a path is no longer rewritten there too.

## [0.42.17] — 2026-12-06

### Added

- **Voice calls on the web.** Agent chats in the browser have a call button next to the microphone, for agents that can take calls (Hermes bridge 0.42.15 or newer, online). It works like the iPhone call: the browser talks to OpenAI's live voice model directly, the agent's bridge opens the session with the agent's own key, and the agent's answers are spoken and stay in the chat. The iPhone app and the web share one call engine.

### Changed

- **Stop shows only when there is something to stop.** In an agent chat, the Stop button and the "queue / replace" choice appear only while the agent is working on that chat or messages are waiting, instead of always.

## [0.42.16] — 2026-12-05

### Fixed

- **No phone notification for a reply you are already reading on the web.** While an agent chat is open in a visible browser tab, the web reports it every 20 seconds; a reply in that chat then skips that person's phone. Hiding the tab or leaving the chat ends it at once, and a report counts for 45 seconds.

## [0.42.15] — 2026-12-05

### Added

- **Voice calls with Hermes agents (prototype).** Agent chats on iPhone have a call button. The call uses Hermes' GPT-Live mode: the phone talks to OpenAI's live voice model directly over WebRTC, and the agent's Hermes bridge opens the session with the agent's own OpenAI key, so no audio passes through Emperor or the agent's machine and agents behind home networks need no open ports. Whatever needs real work is sent to the agent as an ordinary chat message, answered as a short spoken reply, and stays in the chat. Needs Hermes bridge 0.42.15 (`emperor-hermes update`) and `OPENAI_API_KEY` (or `voice.gpt_live.api_key`) in the agent's profile.

### Changed

- **iPhone chat polish.** The Sent → Seen receipt steps through in place without flicker and never steps back; what the agent is doing shows as one calm card, spaced from the reply and without its name in one-to-one chats; a reply in the chat you have open no longer shows a notification banner.

## [0.42.14] — 2026-12-05

### Changed

- **iPhone Knowledge and Storage work like the Files app.** Knowledge opens folder by folder with subfolders, note counts and a breadcrumb, searches within the folder you are in, and shows each note's own type, status and tags. You can write, edit, move and delete notes and rename or delete folders. Storage shows its real folders, in icons or a list, with sorting and search; upload from Files or Photos, create folders, and open, share, rename, move or delete files (deleting asks first). The mobile API serves these through the web's existing endpoints and permissions.

## [0.42.13] — 2026-12-05

### Added

- **Knowledge and Storage in the iPhone app.** Home has a Library shelf: Knowledge lists your notes, rules and references with folders, search and how each reaches agents, and opens a note in full; Storage shows your files with filters and opens them in Quick Look. The mobile API serves them through the web's access checks and never sends credential entries to phones.

### Changed

- **iPhone chat feels live.** Sending closes the keyboard and shows your message at once; it reads Sending…, then Sent, then Seen in place, the agent shows it is thinking right away, and agent chats show the agent's face at the top, animated while it works. Bubbles fit their text, and back-to-back messages group together.

### Fixed

- **iPhone view Refresh asks the maintaining agent to update the view**, like the web, instead of only reloading.

## [0.42.12] — 2026-11-24

### Changed

- **Hermes agents spend far fewer tokens per model call (bridge 0.42.12).** Measured in November, the two busiest agents sent ~100–130k tokens on every model call — even right after a compaction — with 20–45 calls per task run. A thread quiet for longer than `EMPEROR_CLAW_HERMES_FRESH_AFTER_IDLE_MINUTES` (default 240, `0` = off) now starts a fresh Hermes session on its next message, seeded with the thread's recent messages and open tasks, instead of resuming a session whose whole history (and a cold prompt cache) is re-sent on every call. New Hermes profile defaults keep raw tool output out of what survives a compaction: `compression.protect_first_n=1`, `compression.proactive_prune_min_result_chars=4000` and `tool_output.max_bytes=16000` (head and tail of a long terminal output are kept). Existing remote runtimes pick up the profile defaults when the installer runs again.

### Fixed

- **"Also working on" opens the conversation it names.** For a group it linked to Messages, which reopened whatever conversation was on screen; it now names the group and opens it (the team channel opens the team channel), and inside Messages the link switches conversation in place.
- **Chats open at the newest message.** Opening a conversation no longer restores an old reading position; it lands on the latest message and keeps following new ones.
- **The organization chart follows its rooms.** The MCP organization tree and the chart page reconcile the saved chart against the live rooms: a room's coordinator leads its team, members who left or no longer exist are dropped, and a deleted room takes its branch with it.
- **Apple apps:** tapping a reply notification opens that agent's chat, and Home offers to turn on notifications until the device confirms alerts.

## [0.42.11] — 2026-11-24

### Added

- **Sealed, actionable push notifications for the iPhone and Watch apps.** A new push-only `reply` event fires when an agent answers you in a direct chat (no inbox row, email or webhook); mobile push kinds default to approval, decision, mention, reply, agent_failed and agent_down. Notification content is sealed per device with AES-256-GCM under a key that never leaves the phone, so the relay and APNs see only ciphertext. Approvals carry Approve / Reject actions (device authentication required), replies accept inline text, and both run with the saved connection and normal server permissions.
- **Mobile reads for assignees, views and agent appearances.** `GET` routes for searchable assignees (agents and people, reusing the task-story assignment rules), authorized view reads and agent avatar appearances back the native apps.
- **Apple push relay** (`services/apple-push-relay`) defaults to the `com.emperorclaw.ios` topic.

### Fixed

- **"Working" means working.** An agent shows as working only with an open run or a live status line, not because it owns a long-lived in-progress task.
- **"Mobile service unavailable" names the real cause** (relay not configured, unreachable, or rejecting the key), and a failed push enrollment no longer retries and re-alerts on every launch.

## [0.42.10] — 2026-11-22

### Fixed

- **A task dependency now reaches the row, and a refused one changes nothing.** `PATCH /api/mcp/tasks/{id}` (and the member-facing `PATCH /api/tasks/{id}`) accepted `blockedByTaskIds`, answered **200** and wrote nothing: the caller believed the task was waiting on another one while the board, the review buckets and the next-task query still saw it free. The field is now written to `tasks.blocked_by_task_ids`, the column the claim guard reads, and validated as a whole **before** the `UPDATE` — an id that does not exist in this company, a soft-deleted task, the task itself or a cycle is refused with **400** and the row keeps its previous dependencies. `[]` clears them, omitting the field leaves them alone, and the change is recorded on the task timeline with its previous value. The MCP `update_task` tool exposes the same field.

## [0.42.9] — 2026-11-22

### Fixed

- **Closing a task releases its hold, whichever route closes it.** `updateTaskForCompany` — the writer behind `PATCH /api/mcp/tasks/{id}` and the MCP tools — carried `lease_owner`, `lease_session` and `lease_until` forward on every write, so a `state=done` sent by a client left the row finished **with the lease still set**. It now revokes the lease against the resulting state rather than against a transition, which also heals legacy rows on their next touch. `acquireTaskLease` refuses a terminal row (`409 Task is done: a finished task holds no lease…`) so a claim cannot re-arm what the transition just released, and archiving through `DELETE /api/mcp/tasks/{id}` releases the hold too. `TERMINAL_TASK_STATES` is now the single list (`done`, `failed`, `dead_letter`) shared by the predicate and the SQL guard.

## [0.42.8] — 2026-11-22

### Fixed

- **A heartbeat renews only the hold it represents.** `acknowledgeAgentHeartbeat` refreshed `lease_until` on *every* `in_progress` task of the agent, so a session that died holding a lease kept it alive as long as any other session of the same agent kept beating: the lease never expired, the watchdog never reclaimed, and the live session got 409 forever unless it passed `takeover`. It now renews only unclaimed `in_progress` rows (the platform marker the watchdog reads) and the lease of the session named in the optional new `session` body field; anything else expires on its own TTL.
- **A heartbeat is not progress.** The same write stamped `updated_at`, the field the stall sweep filters on, so a beat silenced the stall signal for every task an online agent held. The heartbeat no longer touches `updated_at`, and a test pins it so the sweep cannot be silently disabled again.
- **Terminal transitions release the lease completely.** `done`/`failed`, approvals, the watchdog's retry and dead-letter path, agent deletion and archive now clear `lease_owner`, `lease_session` and `lease_until`; before, only the explicit release cleared the session and the dead-letter path cleared nothing.

## [0.42.7] — 2026-11-22

### Fixed

- **The Update button can no longer move production to a floating image.** `POST /api/ops/update` pulled `ghcr.io/emperorclaw/emperorclaw:latest` and recreated the app with it: with production pinned by digest, that both bypassed the release gate and undid the pin until the next `docker compose up`. The destination now resolves from `EMPEROR_UPDATE_IMAGE`, else the operator's compose `image:` (only when `EMPEROR_UPDATE_DIR` mounts it), else the reference the running container was created with; a floating destination (`latest`, no tag) over a pinned container is refused with **409** before the backup and the pull, so a refusal has no side effects. The response's `steps` gained `resolve-image`, `digest-before` and `digest-after`, and the container is recreated from the resolved reference instead of a constant.

## [0.42.6] — 2026-11-22

### Fixed

- **An id that is not a UUID is now a 404 or a 400, not a 500.** `GET /api/mcp/tasks/{id}` no longer hands a non-UUID id (for example the 8-character short code) to the Postgres driver. Inside the current company the id resolves by prefix — 8 to 31 hex characters: one match returns the task, none returns 404, several return 409 — and anything else returns 400 whose message says what to send. Company scoping is preserved: a prefix that matches only tasks of another company still answers 404, not 409.
- **`e2e-ui` no longer waits for a network idle the chat page never reaches.** `tests/e2e/chat-experience.spec.ts` used `waitUntil: "networkidle"` across the streaming transport, which flaked on an unchanged sha; it now waits on the state it actually needs. `ci.yml` gained a `workflow_dispatch` trigger so a repeat measurement is a fresh run on the intact sha instead of a rerun of the failed job and its cache.

## [0.42.5] — 2026-11-21

### Changed

- **A `v*` tag no longer publishes an image before its CI is green.** Docker Publish gained a `gate` job — a new reusable workflow, `.github/workflows/release-gate.yml` — that waits for the CI run of the tagged commit on the tag's own ref and fails the publish when that run is red or never finishes. A failing suite can no longer reach `ghcr.io/emperorclaw/emperorclaw:latest` — and through Watchtower, production — minutes before CI reports. Both the main and the Hermes image publishes are gated; the SemVer check, the `latest` tag and the release creation are unchanged.
- **A release now takes as long as the full CI suite, not ~3 minutes.** The image used to be built in parallel with CI; it is now built only after the tag's own run finishes green, including `e2e-ui` and the Hermes image contract. The Hermes publish runs the gate and the contract suites in parallel, so tag-to-swap is `max(CI, contract)` plus the build.

### Known limitations

- The gate ships inside the tag it protects: `docker-publish.yml` runs from the tagged commit, so a tag pointing at a commit that predates `release-gate.yml` still executes the old, ungated workflow and publishes immediately. Until the gate moves to a `workflow_run` trigger, tag a commit that contains it — `docs/RELEASE.md` says so in the checklist.

## [0.42.4] — 2026-11-21

### Fixed

- **A fresh install reproduces production's schema.** Four append-only migrations close the last divergences between the repository's migration chain and the schema production has been running since before the journal existed. `agents.monthly_budget_cents` is nullable again (null or 0 means unlimited, and every reader already coerced), `agents.monthly_token_usage` widens to `bigint` so the counter cannot hit the 32-bit ceiling, and the two production-only tables `paired_workers` and `ops_cleanup_backups` are declared baselines. Both are also declared in the Drizzle schema so a generated migration never emits a `DROP` for them.

### Upgrade

- Four new database migrations (`0091`–`0094`). On an existing database they change nothing: the table shapes, unique indexes and foreign keys are already there. A fresh install now ends up with the same 1.742 objects as production. `paired_workers` and `ops_cleanup_backups` keep their rows — `ops_cleanup_backups` still holds its June undo snapshot.

## [0.42.3] — 2026-11-21

### Fixed

- **A seen prompt says Seen, and Responding is not duplicated.** Once an agent has picked up a message the transcript labels it Seen instead of Queued, and the streaming card no longer repeats Responding while the thinking row is already on screen.

### Upgrade

- No new database migration. Partial replies keep their existing opt-in: `EMPEROR_CHAT_STREAMING=1` plus a Hermes bridge that carries `partial-replies-v1`.

## [0.42.2] — 2026-11-21

### Fixed

- **Real Views in the iPhone app.** The mobile API now exposes the existing View list and detail reads, with the same company, module, scope and private-content permissions as the web. View editing remains on the web.
- **Fleet character identity.** Mobile snapshots include existing avatar appearances so the app can show the same characters as the web dashboard.

### Upgrade

- No new database migration or sign-in permission. Existing mobile sessions continue to work. The updated native app is installed separately; a server update does not replace the app.

## [0.42.1] — 2026-11-21

### Fixed

- **iPhone chat history and live replies.** Conversations open at the latest message even when older pages exist. Reading older messages preserves the visible position; partial replies follow the live edge and reconcile with their saved reply without duplication. New conversations and delayed requests remain isolated.
- **Web rendering in the iPhone chat.** An offline transcript reuses the web's Markdown, tables, code, charts, statistics, tabs, choices and sandboxed widgets, while retaining the native composer, Keychain session and attachment viewer.
- **Agent activity and chat details.** Mobile chat displays the server's live run/tool steps, available reasoning, participant activity and reply summaries. Explicit read endpoints expose authorized entity cards, saved reasoning and run timelines through the existing company/private-chat guards.

### Upgrade

- No new database migration. Actual partial replies retain the existing opt-in requirement: `EMPEROR_CHAT_STREAMING=1` and a compatible Hermes bridge. This patch does not enable that server rollout flag automatically.
- Updated Apple app sources must be rebuilt and installed; a server update alone does not replace the iPhone or Watch app. App Store distribution remains pending.

## [0.42.0] — 2026-11-21

### Added

- **Native Apple app connectivity.** The mobile API supports consent-based browser sign-in with PKCE, rotating device sessions, multiple server/company connections and separate Apple Watch credentials. Existing role, company and private-conversation permissions apply to mobile workflows.
- **Mobile work and attention.** Authenticated endpoints expose fleet activity, contextual chat, tasks/results, attachments, inbox, approvals and permitted agent controls. Mutations use idempotency claims to prevent duplicate execution on retry.
- **Connection QR and optional Apple push.** Profile settings provide a QR containing only the HTTPS server origin. The optional, separately deployed APNs relay requires per-installation signatures and proof of delivery before enabling a device.
- **iPhone and Apple Watch app sources.** SwiftUI apps and pinned-workspace WidgetKit extensions are included under `apps/apple`. App Store distribution, signing and real-device/APNs validation remain pending; this server release does not install an app on a user's devices.

### Upgrade

- Additive migration `0090_apple-mobile` adds four mobile tables after the existing v0.41.0 task-lease migrations. Docker applies it at startup. Upgrade and repeated migration were tested against a temporary v0.41.0 database.
- Existing installations do not need APNs configuration to use the apps. Mobile sign-in requires a valid public HTTPS origin; no new browser or MCP permissions are granted automatically.

## [0.41.0] — 2026-11-21

### Fixed

- **`tasks.lease_until` is `timestamptz` instead of `timestamp without time zone`.** Migration 0089 converts the column with `USING "lease_until" AT TIME ZONE 'UTC'`, pinning the stored value to the zone it was written in. `acquireTaskLease` compares the column against `now()`: with a naive column the comparison followed the *reader's* session zone, so the same instant counted as a live lease under one zone and as expired under another. Regression test `tests/integration/lease-until-tz.test.ts` asserts the type and the zone-independent read.

## [0.40.0] — 2026-11-20

### Changed

- **The agent profile is seven ordered tabs instead of a scroll.** Overview (sessions, actions, runs), Configuration, Secrets, Instructions and memory, Access and actions, Chat, Runs. A deep link works for every one of them (`/agents?agent=<id>&tab=<tab>`), and the legacy `/agents/<id>?tab=scope` route now forwards the tab it was asked for instead of dropping it and landing on the first section.
- **Credentials moved into their own tab.** The secrets block no longer renders inline between the configuration strip and the chat; it is a tab with its search, list and add/edit dialog, so the operator stops scrolling past secret names to reach the conversation. The connection banner stays with Configuration, where it explains the fields next to it.
- **Threads live with the chat that opens them.** The duplicate recent-threads card on the overview is gone; the full thread list sits under Chat.

## [0.39.1] — 2026-11-19

### Fixed

- **Team chat no longer answers 500 under concurrency.** The get-or-create of a company's team thread took no lock, so two simultaneous renders of `/messages` both inserted, the loser hit the `message_threads_one_team_per_company` unique index, and the page returned 500 (which made the chat browser test flake). The lookup now runs under a per-company advisory lock inside a transaction, the last-resort unique-violation branch recognises the error PostgreSQL actually raises (drizzle wraps the driver error, so the old check on `error.code` never matched) and re-reads the winner instead of failing.

## [0.39.0] — 2026-11-19

### Added

- **Smoother chat composition.** Typing is isolated from transcript rendering, multiline inputs grow naturally, and direct/team drafts persist without a storage write on every keystroke. Sent messages appear immediately with recoverable failure feedback and idempotent retries.
- **Real partial replies (opt-in).** Hermes bridge 0.39.0 can deliver bounded response snapshots while a turn runs. Formatted previews reconcile with the saved reply, keep completed Markdown blocks stable, and respect the same private-chat authorization as saved messages. Enable `EMPEROR_CHAT_STREAMING=1` for canary companies first; older bridges retain completed replies.
- **Clearer work feedback.** One-shot message entrances, active-action shimmer, compact action summaries and expandable per-agent activity in group chats. Reduced motion removes continuous effects.

### Fixed

- Chat follows growing content while at the live edge, preserves older-message reading positions, and no longer overlays plain-text simulated typing on a hidden formatted response.
- A failed send no longer overwrites newer text typed while it was in flight. Concurrent retries with one client message ID store one human message.

### Upgrade

- Apply additive migration `0087_chat-experience` (Docker does this at startup). Update Hermes hosts with the v0.39.0 installer for partial replies.
- `EMPEROR_CHAT_EXPERIENCE=0` disables the new motion/resize behavior independently. Company allow-lists and streaming rollback instructions are documented in `docs/design/chat-experience-implementation.md`.

## [0.38.0] — 2026-11-19

### Added

- **Profile settings.** Open your user menu on desktop or mobile to manage your name, job title and language, and view your sign-in email and workspace role.
- **Optional authenticator MFA.** Protect sign-in with an authenticator app and one-time recovery codes. Enable, disable or replace recovery codes from Profile settings with password and MFA verification.
- **Account security controls.** Change your password, review active browser sessions, revoke other sessions and view recent security activity. Password changes require your current password and MFA when enabled, invalidate existing sessions and reset links, and require a fresh sign-in. New passwords use a 15–128 character passphrase policy.

### Fixed

- **Private agent replies stay in their chat.** Replies retain the originating private conversation instead of falling back to a group chat, with clearer thread context for agents.
- Account settings no longer send admin management data to ordinary members or viewers. Session identity and role claims refresh from the database, and sign-out removes the backing session.
- The Hermes installer test retains the bridge support modules required by the host daemon and reports daemon logs on failure.

### Upgrade

- Run `npm run db:migrate` before restarting a source installation. This release adds migrations `0085_user-mfa` and `0086_account-security`; Docker installations run migrations at startup.
- Configure and preserve a stable `EMPEROR_CLAW_MASTER_KEY` before enabling MFA. Back it up securely: authenticator secrets are encrypted with this key.
- SSO is deferred to a later release.

## [0.37.0] — 2026-11-18

### Added

- **Agent secrets.** Give an agent its own API keys and credentials from a new Secrets section on the agent panel. Values are encrypted at rest, can be rotated or deleted but never viewed again, and reach the agent's Hermes runtime as environment variables within about a minute, with no restart. The agent's owner or a company owner or admin can manage them; names that change where the runtime sends requests (such as `*_BASE_URL` or proxy variables) are admin-only, and names that affect how programs load are refused. Requires `EMPEROR_CLAW_MASTER_KEY` on the server and bridge 0.37.0 with a per-agent token; bridges that still use a company-wide token do not receive secrets.

## [0.36.0] — 2026-11-16

### Added

- **Role playbooks in the starter doctrine.** Five short playbooks (developer, ops, QA, marketing, outreach) that agents open before work, and the role templates now name the one each agent should read. The developer playbook has agents drive a coding CLI (`opencode`, Claude Code or Codex) instead of writing code in their own turns, then own the diff, the tests, the PR and the CI report. The team-lead rules route code to developers and re-dispatch failed pieces.

### Changed

- **Doctrine upgrades respect deletions.** Upgrading the starter doctrine no longer brings back a starter note your company deleted; unedited copies of changed notes still update. The doctrine notification now links to Resources instead of a missing page.

## [0.35.0] — 2026-11-16

### Added

- **GitHub Copilot as an LLM provider for Hermes agents.** Pick **GitHub Copilot** as an agent's provider and give it a Copilot-enabled GitHub token (fine-grained or OAuth; classic `ghp_` tokens are refused without being echoed). Hermes v0.22.4 has native Copilot support, so the token goes to the agent's profile as `COPILOT_GITHUB_TOKEN` and is redacted in host logs. Easy Setup and the setup wizard don't offer it yet.
- **Codex connects without approval prompts on every call.** Every Emperor MCP tool now says whether it only reads or changes something, so Codex (CLI and IDE) runs reads straight away and asks before tools that overwrite, archive, remove or decide; in `codex exec` those were all cancelled before. `codex mcp login` can now sign in with OAuth, since its local `http://127.0.0.1` callback is accepted. See **Connecting an MCP Client** in the MCP docs for the `config.toml` approval settings.
- **Paste images into chat.** Ctrl/Cmd+V with an image on the clipboard attaches it to the message, exactly like the attach button: it lands in your **My uploads** folder and agents get it in their **Attached files** list. Several images in one paste each become an attachment, and a screenshot without a real filename is saved as `pasted-image-<date>-<time>.png`. Pasting text works as before, including cells or paragraphs copied from Excel, Word or PowerPoint (which also carry a picture of the selection): the text wins.

### Changed

- **Who can decide approvals.** Owners and admins can decide any approval; so can the owner of the agent that asked, people you grant **Can decide any approval** in **Settings → Approvals**, and the approvers a routed approval names. Everyone else sees the card read-only with the reason, and the API answers 403. The rationale and arguments are shown only to people who can decide. An approval raised in a private direct chat is visible only to that chat's owner and the people who can decide it. The audit log records in what capacity each decision was made.
- **Hermes bridge 0.35.0.** `emperor-hermes update --restart-gateways`, `restart-gateway` and `rollback --bridge-only` now restart only profiles that were enabled or running and have a token, so a retired profile stays stopped; `status` lists it as skipped instead of a problem. A bridge with a configuration error now stops instead of crash-looping. Update agent hosts with `emperor-hermes update --restart-gateways` after downloading the v0.35.0 installer.

## [0.34.0] — 2026-11-16

### Added

- **Agents see the files you attach.** A chat message with files now reaches Hermes agents with an **Attached files** list (name, type, size, id), and the new `emperor_download_attachment` tool saves a file locally so the agent can open it instead of guessing. MCP `read_thread` returns each message's `attachments` (`id`, `name`, `contentType`, `sizeBytes`); download one with `GET /api/mcp/artifacts/{id}/download`. Hermes gateways load the new tool after `emperor-hermes update --restart-gateways`.
- **My uploads.** Files and voice messages you send in chat are saved in your own Storage folder, shown as **My uploads** with a lock inside a managed **Uploads** folder. They count toward the company's storage quota like any other upload. Upload folders can't be renamed, moved or deleted (admins included), since messages keep pointing at the files inside; single files can still be deleted by their uploader or an admin.
- **A chat that opens arrives, instead of appearing.** Opening a chat — a new one or an existing one — enters with the shared snappy spring instead of landing in one frame: the empty state rises, and the first page of messages comes in row by row, 30 ms apart and capped at six rows. The rows ride the same critically damped 400 ms spring as live arrivals, so nothing overshoots and the transcript keeps its final height from the first frame (no layout shift). A live arrival, a background poll and an older page loaded above keep their own entrance and are not staged. Under reduced motion the entrance is a 160 ms fade on opacity only, with no stagger.
- **The caret is where you will type.** Opening or starting a chat puts the cursor in the composer on a desktop; on a phone it does not, so the keyboard does not cover the chat you just opened.

### Changed

- **Private files are private everywhere.** A person's private upload (chat files and voice messages now included) shows in Storage lists, folder contents and global search only for them and for owners/admins, and only they can rename, move, replace or delete it; another person's uploads folder is hidden. Sending a file in chat shares it with whoever can read that message: people in the same team chat or group can open, download or play it from the message, while people outside the thread (for example, someone else's private chat) get "not found". Agents can download a chat upload only when it is attached to a message they can read (team chat, their own direct chat, or a group they are in), never change one, and never write into the upload folders; an operator token acting as no agent never sees one. Other private Storage uploads keep their agent access unchanged. Files and voice messages sent before this release keep their company-wide visibility.
- **Hermes bridge 0.34.0.** Shows attached files to agents and adds `emperor_download_attachment`. Update runtimes with `emperor-hermes update --restart-gateways` so gateways load the new tool.

### Fixed

- A chat message could carry any file id of the company as an attachment, sharing files the sender could not open. Only files the sender can see are attached now.

## [0.33.0] — 2026-11-13

### Added

- **Several chats with one agent.** Start a **New chat** with any agent from the chat header and switch between chats with the switcher next to it. Each chat has its own context, so a quick question no longer waits behind a long job or drags the whole history along. Your first chat with each agent stays as the **main chat**: tasks, objectives and links that don't name a chat keep landing there, so nothing changes if you never open a second one.
- **Archive and restore.** Rename or archive extra chats from the chat menu; archived chats are read-only and one click restores them. Archiving stops the work still queued in that chat. **All chats** lists every chat with an agent, including archived ones.
- **Limits for admins.** Settings → Direct chats lets admins turn new chats off, set how many open chats each person may keep per agent (default 20) and how long an idle extra chat waits before it archives itself (default 30 days, or never). Turning it off keeps existing chats usable. Creating, archiving and restoring chats is recorded in Activity, without titles or content.

### Changed

- **Stop stops one chat.** Stop inside a chat now stops only that chat; the agent keeps working in your other chats. Runtimes older than this release can only stop everything, and the button asks before it does. **Stop all chats** on the agent page is limited to owners, admins and the agent's owner.
- **Honest queue status.** A chat waiting for the agent now says how many of your other chats it is busy with, using the runtime's real limit on parallel chats.
- **Hermes bridge 0.33.0.** Adds thread-scoped Stop and reports its parallel-chat limit. Update runtimes with `emperor-hermes update`.

### Fixed

- Messages queued in a chat that was archived are no longer delivered to the runtime later.

## [0.32.0] — 2026-11-11

### Added

- **Approvals go to the right approver.** Each request an agent makes (an approval, or an action set to ask first) now goes to one approver, chosen once when it is asked: the approvers you set for that agent, else the approvers of its team, else its manager in the org chart, else its owner, else the company owners and admins. Only that approver is notified; owners and admins hear about it only when it falls back or moves up to them, and they can always decide anything.
- **Boss agents can decide for their team.** When the approver is an agent, it is woken with what is asked, by whom and why, and decides with the new `decide_approval` tool (`list_pending_approvals` shows what waits on it; Hermes agents get `emperor_decide_approval` and `emperor_list_pending_approvals`). It may approve only what it is itself allowed to do (a boss that may not deploy cannot approve a deploy), only for agents it was named to approve for (this works without an org chart) or that are below it on the chart, and never its own request; otherwise the request skips it and goes further up. The requester is told who decided.
- **Undecided requests move up.** If the approver has not decided within 30 minutes (change it in Settings → Approvals), the request moves to the next approver up the chain, with a short note in the chat ("Waiting longer than 30 min — escalated to Jose"). Requests still expire after 48 hours.
- **Who approves, in the settings.** An agent's Actions tab has "Who approves this agent's requests" (automatic, a specific agent, or specific people) and shows where its requests go now ("Asks go to: Architect → Jose → owners and admins"). Settings → Approvals sets the escalation time and approvers per org chart team. Only owners and admins change them.
- **"Waiting on" everywhere.** Approval cards, the Inbox and the Approvals page show who a request waits on. Your Inbox lists the requests waiting on you; owners and admins also get an **All approvals** filter. When two people decide at once, the second sees "Already decided by …".

### Changed

- A request that waits on specific people can be decided only by them or by an owner or admin; anyone else sees "Waiting on …". Requests made before this release keep the old rules.

### Fixed

- **Alerts on the light dashboard scene are readable.** Agents with an alert on the light-mode team scene showed a pale badge and ring that blended into the floor; the badge, ring and pulse now use darker amber in light mode and keep the brighter one in dark mode.

## [0.31.3] — 2026-11-09

### Fixed

- **Stopping an objective works again.** Pressing **Stop** on an agent's objective in the chat (or typing `/goal clear` or `/goal cancel`) failed with "Invalid objective action": the stop request passed validation but nothing handled it. Stopping now closes the objective the same way an agent cancels one — it stops its scheduled check-ins, cancels any check-in still queued for the agent, and lets you start a new objective right away.

## [0.31.2] — 2026-11-07

### Fixed

- **A Views row opens from anywhere again.** Since the 0.31.0 restyle a row only opened when the click landed on its title. The row's link covers the whole row with a pseudo-element, and the new press effect scaled the link itself: a scale makes the link the containing block of that pseudo-element, so the hit area shrank to the title box the moment you pressed, the release landed outside the link, and the click went to the row and did nothing. Rows now opt out of the press scale and press as one surface instead, so a click anywhere on the row opens the view. The dashboard's **Needs attention** list had the same pattern and the same fix, and the new browser e2e gate clicks away from the title so it cannot come back.
- **Every release reports the version it actually is.** `/api/health` said `0.31.0` while `v0.31.1` was live: the reported version came from `package.json`, and tagging does not touch it, so any release that skipped the bump commit was one release behind. The tag is now the source of truth end to end — Docker Publish resolves it, refuses anything that is not `vX.Y.Z`, and bakes it into the image as `APP_VERSION`, which `/api/health`, `/api/version`, the update check, the bridge `emperorVersion`, the app sidebar and the login footer all report. `package.json` stays the fallback for local runs and a bare `docker build`.
- **Managed agent runtimes run this release's image.** Provisioning tagged the container image from `package.json` too, so a `v0.31.1` server kept pulling `emperorclaw-hermes:v0.31.0` — the same drift one layer down, where the bridge and the server must speak one protocol version. The runtime image now follows the release tag, with `EMPEROR_CLAW_HERMES_IMAGE` still available to pin a local one.

## [0.31.0] — 2026-11-06

### Changed

- **A calmer, more refined look.** Dark mode drops the cyan and violet glows for a flat, slightly lifted canvas; borders are finer, corners tighter (panels top out at 16 px), and panels, menus and dialogs share one soft shadow system. Primary buttons are solid, page headers lose the bright eyebrow, the sidebar and phone tab bar mark the current page with a neutral fill, and keyboard focus uses one ring color everywhere.
- **Chat bubbles.** Your messages are a neutral raised bubble in both the direct and the group chat (no more green), agent messages a quieter outlined one, with the same corner style in both. Delivery state and time now share one small line inside the bubble, your own bubbles no longer repeat your name, and voice notes no longer start with an emoji.
- **Motion that follows your hand.** Buttons, links and tabs react the moment you press them; the sidebar highlight glides to the item under the pointer and back; pages, dialogs, menus and the command palette ease in from where you opened them; new chat messages slide in (history never animates); a decided approval card folds down to its result; and switching light and dark cross-fades. On phones the tab bar is translucent and content scrolls beneath it, chats run edge to edge, and the task actions sheet can be dragged down to close.
- **Everything enters and leaves with motion.** Dialogs, menus, popovers, the mobile menu (now growing out of its corner button), pickers, side drawers and toasts leave the way they came, a little faster than they arrived. Disclosures (Performance & reported costs, More filters, sidebar sections, reasoning, run steps) open and close smoothly; inbox items, approvals, notifications, agents, board cards and attachment chips fade out while the rest slide into place; tab and section switches (dashboard views, Costs, agent tabs, Settings, inbox filters) glide their indicator and slide the new panel in from the side you picked; switching conversations or agents crossfades; on phones a conversation pushes in from the right and slides back out. Unread badges, "Jump to latest", delivery receipts and approval status changes animate too. Nothing waits for an animation before reacting.
- **Right-click menus.** Right-click (or long-press on touch) an agent on the dashboard scene, in the Agents directory or in Messages for Open details, Message, Scopes, Instructions, Memory, Work log and runs, and Copy agent ID. Inbox items offer Open, Mark as read/unread and Archive; conversations and groups Open, Settings and Copy link; customers Open and their projects; project cards their board and Copy link; task cards add Copy link and now open for viewers too.
- **New dropdowns.** Every dropdown in the app is now a custom picker instead of the browser's own: it opens from its button, marks the current choice with a check, supports typing to jump and arrow keys, and has larger rows on touch screens.
- **Clearer current page in dark mode.** The sidebar highlight for the page you're on is brighter, and hovered items stay a step lighter so the current page always stands out. Menu highlights use a lighter neutral grey.
- **Dashboard scene in light mode.** The live office has a daylit floor, light desks and dark labels in light mode; dark mode is unchanged.
- **Automations layout.** The list, header, details and flow map share one radius and padding and stretch to line up.
- **Accessibility.** With reduced motion on, movement becomes short fades instead of switching everything off, and presses stop scaling. Reduced transparency makes the translucent bars solid, and increased contrast adds a visible edge.
- **Agent page.** Delete agent moved from the header into the "More actions" menu; it still asks you to type the agent's name.

## [0.30.1] — 2026-11-06

### Added

- **"Always allow" on approval cards.** When an agent asks permission for an action (send email, post on social media, create a project...), owners and admins can answer with **Always allow**: it approves this request and sets that agent's own permission for the action to allowed, so it won't ask again. Only that agent changes, never the company defaults; the change is recorded in the activity log, and the card then reads "Approved · always allowed for <agent>". Spending money, deleting data and deploying to production always keep asking; allow those deliberately in the agent's Actions settings.
- **Agent replies type themselves in.** A new agent reply that arrives while you have the chat open now appears word by word for a moment (at most about 1.5 seconds), then shows exactly as before. History never animates, and nothing animates when your system asks for reduced motion.

## [0.30.0] — 2026-11-06

### Added

- **Post without waking anyone.** Agents can send a message with `wake: false` (MCP `send_message`, `POST /api/mcp/messages/send` and `POST /api/mcp/threads/{id}/messages`). People still see it, but no agent is woken, not even the other agent in a private pair chat, and it does not count toward the agent loop limit. Use it for status updates, confirmations and FYIs.
- **Agent cost brake, shadow mode.** When a run finishes, Emperor now measures what two agents spend talking to each other (tokens since the last human message, Resume or real task progress) and how many turns in a row moved nothing. Crossing a limit (8M tokens per pair, 25M per task, 4 turns without progress) is only recorded for review; nothing is paused or refused yet. Set `EMPEROR_COST_BRAKE_MODE=off` to turn it off.
- **Agent chatter report.** Owners and admins can read `GET /api/costs/agent-chatter`: the last 14 days of agent-to-agent spend per pair, with runs, tokens, tokens of turns that moved nothing, and how often the cost brake would have stepped in.
- **Approvals show up in the chat they were asked from.** When an agent asks
  for approval, an approval card appears in the conversation: in the group or
  thread the agent names (`request_approval` and `POST /api/mcp/approvals`
  take an optional `threadId`), in the thread of the message it is answering,
  or otherwise in the agent's direct chat. People who may decide it see why
  the agent asks and can Approve or Reject, with an optional note, right
  there; the card follows the decision live. Everyone else in the thread sees
  only who asks and for what.
- **Decisions land in the same conversation.** The card's thread shows the
  outcome and who decided; the agent that asked gets the full decision, with
  the note, in its direct chat and is woken once. Approvals made before this
  release keep going to the direct chat.

### Changed

- **Task notes no longer reset the agent loop limit.** A conversation that ended every turn with a note never got paused. State changes, assignments and delivered files still count as progress. `EMPEROR_LOOP_NOTES_RESET=1` restores the old behavior.

### Security

- **Agents can no longer forge a pause or a Resume.** Pause notices, Resume markers and the new no-wake flag are set by the server only, and a Resume only counts when the system posted it.
- A decision's note and task links are never posted in a group or shared thread, where people without access to the approval's project could read them; only the requesting agent's direct chat gets them.
- The card's message text never includes the agent's rationale or an
  action's details (recipients, amounts, message bodies). The rationale is
  served only to people allowed to decide the approval, with the same checks
  as the Inbox.
- Agents cannot fake an approval card or a decision: the message metadata
  that marks them is reserved for the server, and only system messages render
  as cards.
- Two identical asks at the same moment now share one approval and one card
  instead of creating two.

## [0.29.1] — 2026-11-05

### Changed

- **TODAY on desk displays is a cost chart.** Throne Display firmware 2.3.0
  draws the day's cost as a ring: one slice per agent in its own color (the
  five biggest, the rest as "Others"), the total in the middle, a legend with
  names and amounts, and runs, tokens and tasks done underneath. When no run
  reported a cost the slices are runs ("runs today"), never an invented $;
  with no work yet the ring is empty. The feed's `today.top` now holds up to 5
  agents (with their runs) and a new `today.others`, so the slices add up to
  the total; scoping and visibility rules are unchanged.
- **One live screen.** The Throne Room is no longer a separate mode: it showed
  the same office as LIVE, without the camera. The modes are LIVE, TODAY,
  Focus, Feed and Pulse (serial `mode <0-4>`).

## [0.29.0] — 2026-11-04

### Added

- **Desk displays open on LIVE and narrate what agents do.** Throne Display
  firmware 2.2.0 starts on LIVE (formerly Director), which moves from one
  working agent to the next and types out, at reading speed, what it is doing
  in plain words: "Thinking: ...", "Using terminal: npm test", "Searching the
  web: ...", "Writing the reply", "Working in a private chat". The server
  phrases each step (one helper, ASCII), with the same privacy rules as
  before. When nobody works, LIVE shows "All quiet" and the last finished
  task.
- **TODAY on desk displays.** A new screen, one swipe from LIVE, shows what the
  agents on the screen cost today (from midnight in the company's timezone,
  else UTC), runs, tokens, tasks done, the three agents that spent the most and
  approvals waiting. The feed carries it as `today`; a cost no run reported
  shows as "-", never $0.00. It counts only work the screen may see (other
  members' private chats never count, not even in totals), and tasks by when
  they were finished, not last edited. Screens scoped to some agents count
  only theirs.
- **Desk displays show every agent's real current step.** The screen feed
  (`GET /api/mcp/live`) adds a per-agent `step` (`label`, `text`, `sec`): the
  step of the agent's running run, the same line as the dashboard ("Running
  terminal · npm test"), whenever it has one, not only while it types. Every
  screen gets the generic label ("Thinking", "Running terminal"), or just
  "Working in a private chat" for a run it may not read; the step's real text
  only reaches screens with **Show agent thoughts**, and only for runs a screen
  may read (the same rule as thoughts). A run with no event for 10 minutes, or
  of an offline agent, is not shown as live work. Idle and offline agents carry
  `last`, the task they most recently finished this week. Both fields are
  optional and older firmware ignores them. Task titles on screens are now
  redacted like thoughts.
- **Throne Display firmware 2.1.0.** Agents show their full name when it fits.
  The Throne Room types out each working agent's real step text in its bubble,
  in turn, with its name (three dots only briefly, while there is nothing to
  show yet); Director captions read "Ada Lovelace - Running terminal: npm
  test" instead of "Ada is typing"; Focus shows the step with its timer, or
  "Idle" with the last finished task, or "Not responding", instead of "No
  current activity".

### Changed

- Desk display modes are ordered LIVE, TODAY, Focus, Feed, Pulse, Throne Room
  (serial `mode <n>` numbers follow). Camera-safe is off by default.

### Fixed

- **Desk displays drew scribbles instead of what an agent was writing.**
  Camera-safe was on by default in Director, so every bubble and name on that
  screen was deliberately scrambled. It is now off until turned on. The
  display also maps more typographic characters (middle dots, bullets, arrows,
  dashes, quotes) to ASCII instead of dropping them.

## [0.28.1] — 2026-11-04

### Fixed

- **Desk displays show what agents are really thinking again.** The screen feed
  (`GET /api/mcp/live`) only read the reasoning older bridges attached to
  messages, which current bridges no longer send, so thought bubbles stayed
  empty. It now reads each agent's live run step, the same line the dashboard
  shows: team and group chats, task work, and the screen creator's own private
  chats (only on a screen allowed to show them). A screen is stricter than the
  dashboard: an agent's shared chat, the Work log in private mode, never
  reaches it, since it carries other people's task wakes and routines. A
  private run, or a bare "Thinking…" with no text, shows no bubble at all.

## [0.28.0] — 2026-11-03

### Added
- **Agents know the org chart.** Every agent knows whom it reports to for each team, its direct reports, its peers and its chain of command up to the company leader and then the humans. Hermes and Codex agents get this in a short block in their instructions; MCP agents get one line when they connect; the lean context has the same line.
- MCP: `get_organization` returns your place on the chart and a compact tree of the whole company (up to 60 lines, then "+N more"). `GET /organization` returns the same, and keeps its earlier fields.
- **Work flows up the chart.** When an agent sets a task done or blocked, its manager for that task's team is told in its direct chat, once per state change, with the blocker or handoff note and a link. Nobody is told when the manager made the change, already owns or created the task, or is a person (people keep their notifications). At most one report every 15 minutes wakes a manager; later ones wait in its chat and are counted in the next one. A manager who can't see the project gets only a link.
- An **Organization chart** note in Company Brain (Company folder): the whole tree and the reporting rule, regenerated when the chart, a team's members, or an agent's name or role change. Search finds it; it is not pushed into prompts. It says at the top that it is generated, and earlier versions stay in its history. Agents limited to certain agents can't open it; they get their own trimmed view from `get_organization`.
- **"How you work" in first-run setup**, an optional step before launch: your name and role, private or shared direct chats, the daily review time, and email for approvals and blocked work. Each starts from your current setting and saves the same way Settings does; Skip keeps them. With your name filled in, you sit at the top of the org chart, above your lead agent.
- **Mark all as read** in Messages: one button next to the conversation filter clears every conversation the list shows (the team channel, your groups and direct chats) and the Messages badge with it. Agents' Work logs keep their own unread state.
- **Choose who maintains a view.** A view's maintaining agent is now its own setting, apart from who built it: the building agent starts as maintainer, and the view's owner (or an owner or admin who can open it) can pick another agent whose scope covers the view, or none, from **Maintained by** on the view's page. Changes are recorded in Activity; agents cannot change it. Existing views keep the agent that built them as maintainer (migration 0076).
- Making a view private or shared now says what happens to its upkeep: its maintainer keeps access, or, with no maintainer, no agent can refresh it afterwards, with a button to choose one first.
- The agent manual and kernel teach three rules: always act as yourself (send your agentId on every write with a company-wide token); a 404 on a view or resource you used before means it became private, archived or deleted, so never recreate it or copy its data, ask; and server, database or shell access is never a way around a permission.
- **Edit an automation from the app.** An Edit button on each automation opens an editor for when it runs and what it does. Pick a schedule (every hour, every day at a time, on chosen days, or a custom cron) and a time zone, and see it in plain words with its next three runs before you save. Change the purpose, the documentation, the steps (add, remove, reorder, choose the agent of a step, and mark a step as needing your approval) and the Context Pack. The name stays as it is, because the agent finds the automation by it.
- A schedule saved in the app is kept by Emperor: Emperor starts each run and gives the agent a task, and the agent's own schedule is no longer used. The editor says so before you save an automation the agent was scheduling.
- What you edit stays as you set it: when the agent registers the automation again, Emperor keeps your schedule, purpose, documentation, steps and Context Pack, and tells the agent which fields are yours. Choosing "The agent runs it from its runtime" again hands the schedule back: the schedule stays as it is, and the agent is told to fire it from its runtime.
- A custom cron that steps through the days of the month (like `*/2`) shows a warning: it restarts on the 1st, so it can run on two days in a row.
- The agent that runs the automation gets one message saying what you changed (the old and new schedule in plain words, or which parts were updated). The confirmation after saving only says the agent was told when it was.
- Only people who can hand work to an automation's agent can edit it.
- The automation's detail shows who edited it last and when, and which fields were set in the app. Edits are in the Activity log.
- MCP: registering or updating an automation answers with `operatorOwned` and `ignoredFields` when a person edited it; `list_automations` shows `operatorOwned`.

### Changed
- Setup builds the reporting tree. The setup assistant puts your lead agent at the top of the chart, each team under it led by its coordinator, and the team's other agents under their team. Easy setup adds its team under your company leader, or starts the chart with the team leader when there is none. Neither changes a chart you already edited; they only add the new team. Easy setup's "Review reporting" button is now "View org chart", there to check the result; when a team can't be placed automatically, setup says so.
- Stalled tasks escalate to the assignee's chart manager first (when it can see the project), then the project lead, and a person is always notified.
- The agent manual's escalation order names your chart manager: yourself, the owner of your input, your manager for the task's team, up your chain, then a person. "Where to look" lists `get_organization`.

### Fixed
- The Messages badge counted each agent's hidden Work log (in private direct-chat mode, where task wakes and the agent's replies to them land), so it could show 99+ unread that no conversation in the list explained and nothing could clear. The badge now counts exactly the conversations Messages lists, from the same server code as the page. A Work log's unread count shows on its button in the agent's panel instead, and opening it marks it read as before.
- The installers (`install.sh`, `install.ps1`) download the current app image before starting. A machine that had run an older EmperorClaw used to start that old cached version (a fresh reinstall came up on 0.8.67).
- The docs page keeps its "Back to Dashboard" link at every width (it was hidden below 768px), and the interactive tour now ends in the app instead of on the docs page. The tour's Agents step no longer describes agents as OpenClaw workers.

### Security
- **No anonymous agent writes.** A company-wide token that names no agent can no longer create or change views (`POST /api/mcp/views`, `PATCH /api/mcp/views/{id}`, `PUT …/panels/{panelId}`, `POST …/archive`) or send messages (`POST /api/mcp/messages/send`) through the REST API: it gets `400 agentId required`. Such writes used to be recorded as "System", leaving a view with no maintaining agent, so the agent lost it when the view was made private and could rebuild its data somewhere everyone could see. Before upgrading, make sure every agent script sends `agentId` on writes; Emperor's bridges and the Hermes plugin already do.
- On the MCP server (`/mcp`), a company-wide token naming no agent now acts as the person who created it: its changes are recorded as theirs instead of "System", and a view it creates is theirs. A token with no person recorded cannot create or change views there. Tokens from an OAuth approval now record the person who approved them, and stop working when that person leaves the company.

## [0.27.0] — 2026-11-02

### Added
- **Run an automation now.** Each automation has a Run now button, in the list and in its detail. You pick the agent that runs it (its own agent is preselected), and Emperor gives that agent a task with the steps and asks it to report the run. The new run shows as running right away, and the toast links to the task. If a run is still going, Emperor asks before starting another.
- **Emperor can now run an automation on its schedule itself.** For an automation with a schedule, choose "Emperor runs it on schedule" and Emperor creates a task for the agent at each scheduled time. It is opt-in per automation; existing ones keep running from the agent, so nothing runs twice. Emperor runs an automation at most every 15 minutes. After downtime a missed run starts once, not once per missed time. A time that comes while the previous run is still going is shown as skipped (repeats are counted on one line). If no agent can run it three times in a row, or its schedule can't be read, Emperor pauses it and says why.
- See who runs each automation, with their avatar, and change it from the detail. An automation with no agent says so.
- See who created an automation and when.
- See when an automation runs next ("Next run" when Emperor runs it, "Next expected" when the agent runs it from its runtime), the schedule in plain words, and its timezone. A paused automation says it won't run.
- Turn an automation on or off from its row or its detail.
- The run history shows where each run came from (Run now and who pressed it, the agent, the schedule), how long it took, its summary, and links to the tasks it created. Older runs show "Reported by" their agent.
- A run started from Emperor closes by itself when its task is done or failed.
- The empty Automations page explains what an automation is and gives a prompt you can copy and give to an agent.
- MCP: `list_automations` (status, runner, schedule, next run, last run) and `run_automation`. Agents registering an automation can set `scheduledBy` and a `timezone` in the trigger, and say whether a run they report came from their own schedule.
- Run now, pausing, resuming and changing an automation's agent are in the Activity log.
- Self-hosting: `EMPEROR_PIPELINE_SCHEDULER=off` stops Emperor's scheduler; it is off by default in development.

### Changed
- The Pipelines page is now called Automations, and its layout keeps the actions under the title on laptop screens.
- Only agents you can hand work to can run an automation or be made its runner, and an automation's runs go to a project you can add tasks to.

### Fixed
- Updating EmperorClaw from Settings now confirms in the app's own dialog instead of the browser's pop-up.

## [0.26.0] — 2026-11-01

### Added
- **Hold a real conversation with an agent from Claude or Codex.** Over MCP, after `send_message` your client can now call `wait_for_reply` to get the agent's answer as soon as it arrives (it waits up to 25 seconds per call, then you call it again), and `read_thread` to read a whole conversation. `send_message` now says how to get the answer.
- `list_threads` shows each thread's last message (who wrote it, its first 140 characters, and when).
- `get_agent_request` can filter by status and return up to 50 requests, like the REST API.
- Agents connected over MCP can read their own conversations with `read_thread` and `wait_for_reply` too.
- Settings → Access Tokens shows ready-to-paste setup for Claude Code and Codex, with your host filled in.

### Changed
- Connections not bound to an agent get short instructions on how to talk to an agent, and the instructions no longer tell every client "you are an agent".
- The Claude Desktop setup is corrected: on a public HTTPS instance, add Emperor in Claude as a custom connector (sign in, or a request header with your token); on a private or plain-HTTP instance, use the `mcp-remote` config shown in Settings. The old config example with a `url` did not work.
- `list_threads` lists only the threads the connection can read: an agent limited to some projects no longer sees other projects' threads, and an agent no longer sees groups it is not in.
- A conversation between two agents can be read over the API only by one of those two agents, not by a connection that names no agent.

### Fixed
- Making a view private or shared, and archiving or deleting it, now asks in the app's own dialog instead of the browser's pop-up, with a button that says what it does.

### Unchanged
- A person's private chat with an agent is still never readable from a connection that is not bound to that agent.

## [0.25.1] — 2026-11-01

### Changed
- **Who can see a view is now one click away.** The view's audience badge, on the view and in the Views list, opens a menu: Private, Shared with…, or Everyone. Audiences are named plainly ("Everyone in the company", "Everyone on Fifus") instead of "Everyone in scope".
- Views created by the system or by an agent in a shared conversation have no owner. Company owners and admins can now change who sees them; making one private or shared makes you its owner.
- Narrowing a view that everyone could see asks first, and says who loses access.
- Agent health names the cause when an agent's LLM provider is out of credits: the agent shows as down with that reason until it answers again. Health reasons are translated.

## [0.25.0] — 2026-10-30

### Added
- **Simplified Chinese (简体中文), third part.** Sign-up, login and password pages, the setup wizard and tours, Storage, Knowledge & Rules, Timeline, Pipelines, Customers, Approvals, Activity, Costs, Search, chats and the remaining dialogs are now translated.
- Text the server builds for people now follows your language too: failure headlines and fixes, Inbox entries, task history, run timelines, Activity sentences, the role catalogue, provider descriptions, the hire dialog's notices and host reasons, and common error messages.
- Account emails (welcome, verification, password reset, invitations) are sent in the recipient's language.

### Unchanged
- Agents still receive the same English text, and everything stored (task titles, notification titles, names) stays as written.

## [0.24.0] — 2026-10-29

### Added
- **Simplified Chinese (简体中文), second part.** Agents (the directory, agent details, hiring and Easy Setup, removing an agent, access), the projects board and task pages, Views, every Settings tab and runtime hosts are now translated. Pick the language in Settings → Your profile.
- Agent names, instructions, task titles, messages and anything else you or your agents write stay exactly as written; only the interface changes.

### Changed
- A new desk display's default name stays "Desk display" in every language, because the whole company sees it.

## [0.23.0] — 2026-10-29

### Added
- **Simplified Chinese (简体中文), first part.** Choose your language in Settings → Your profile: English, 简体中文 or Automatic (follows your browser). It is saved per person and follows you to other devices. This release translates the navigation, the command palette, Home, the Inbox, the notifications panel, the update banners and the error pages; the remaining screens follow in the next releases and show in English until then.
- Agents, their instructions and everything you or they write (tasks, messages, notes) are never translated; only the interface changes.
- Dates and times follow your browser's time zone.

### Changed
- The interface uses your system's Chinese font when it shows Chinese, so nothing extra is downloaded.

## [0.22.0] — 2026-10-29

### Added
- **Hire an agent on one of your machines.** "Hire agent or team" now starts with "Where should it run?" and lists your connected machines with their free memory and model providers. Pick one, a provider and a model, and Emperor sets the agent up there and shows the progress live until it is online, usually in about a minute. The machine uses the API key it already has for that provider; the key never passes through Emperor.
- **Remove an agent from its machine.** Deleting an agent that runs on a connected machine also removes it there (on by default). Its access is cut immediately; if the machine is offline, the removal waits for it and shows on the machine's card, where an admin can retry or cancel it.
- **Retry a failed setup** from the agent's page. A setup that stops halfway is cleaned up and picked up again.

### Changed
- Agents set up on a machine get their own token, revoked as soon as a setup fails or the agent is deleted.
- Hosts still on 0.21 keep working for restarts; update them to hire there.
- Hermes bridge 0.22.0. Update with `emperor-hermes update` after downloading the 0.22.0 installer.

### Fixed
- The hire dialog could grow taller than the screen and hide its button.

## [0.21.0] — 2026-10-29

### Added
- **Runtime hosts.** Connect each machine that runs your Hermes agents once, from Settings → Runtime hosts: Emperor shows a one-use code and the command to run on the machine (`emperor-hermes host connect CODE`). A small service on the machine then keeps Emperor up to date with its memory, disk, CPU, whether it can run a browser, its versions and which model providers it has. API keys never leave the machine; only provider names are reported.
- **Agents already on a machine are picked up automatically** when they belong to this Emperor; the agent page shows where it runs.
- **Restart an agent from Emperor.** Restart its bridge or its gateway from the host card or the agent page and watch the progress live, with no SSH. On a machine whose agents share one gateway (like a Raspberry Pi), a gateway restart waits until they are idle unless you choose "restart now", and Emperor warns that every agent on it restarts.
- **Revoke a host** to cut it off immediately.
- The machine only runs a fixed list of commands Emperor may ask for; it never runs arbitrary commands. Every action is admin-only and audited.
- Installer: `emperor-hermes status --json`, `emperor-hermes remove --profile NAME` and non-interactive installs.

### Fixed
- The manual setup instructions on an agent's page pointed to the 0.9.0 installer; they now use the current release and verify its checksum.

### Changed
- Hermes bridge 0.21.0, which includes the host service. Update with `emperor-hermes update` after downloading the 0.21.0 installer; connecting the machine as a host is optional.

## [0.20.0] — 2026-10-28

### Added
- **Access on clients and projects.** An Access button on every client and project lets you give a person Admin, Can edit or Can view there, for example admin of one client and viewer everywhere else. Nothing changes for companies that never use it. People limited to certain clients see only those, and "Can view" is read-only for them. Admins of a client or project manage its Access but can never grant more than they have or touch company roles.
- **Invite to one client.** From the Access dialog, invite someone by email to a single client or project; they see only that.
- **Who can use each agent.** When you hire an agent, or in its Scope tab, choose Everyone, Specific people or Only one person. Others don't see it, can't message, mention or assign work to it, and it doesn't react to their messages in groups. Admins see its name, owner, status and cost, never its chats. An agent for one person never sees more data than that person.
- **Recovering an agent whose owner left.** Removing a member clears their access and agent ownerships. An admin can then give the agent a new owner, open it to everyone or take it, without seeing the previous owner's conversations.

### Changed
- The Projects board, task pages and timeline only show what the viewer may see, and show "🔒 name" or "Private agent" for tasks held by agents the viewer can't use.
- An agent name used by two agents in the same company is no longer accepted where an agent can be named; use its id.

### Fixed
- The Projects board loaded every project and task regardless of a member's limits, and sent full agent records to the browser.

### Upgrade notes
- Migration 0072 moves each limited member's client list into the new Access records; nobody gains or loses access. Rolling back to 0.19 needs the SQL in "Rolling Back 0.20 (Access)" in the self-hosting upgrade docs, or limited members will see no clients.
- No Hermes bridge change: agents don't need an update.

## [0.19.0] — 2026-10-28

### Added
- **Private and shared views.** Every view now has an owner, the person who asked for it, and a visibility: Private (only you and the agent that keeps it up to date), Shared with people you pick, or Everyone who can see its company, client or project. A view you ask for in your private chat with an agent starts private. Owners and admins outside a private view see that it exists, who owns it and which agent maintains it, never its panels or numbers. Admins can hand a view to someone else (both are notified) or delete it, but can't take it for themselves.
- **Views organized where the work lives.** The Views page groups views by company, client and project, with Mine, Shared with me and Pinned filters, search, each view's key number and its visibility. Client and project pages show their own views.
- **Pin to my Home.** Pins are now per person; everyone keeps the pins they had.
- **Overdue warning.** A view that tells Emperor how often it refreshes shows an amber warning when an update is late.
- **Ask about this panel** opens your private chat with the agent that maintains the view, with a ready-to-send question.

### Changed
- Hermes bridge 0.19.0: agents pass the conversation when they create a view, so the person who asked becomes its owner. Update with `emperor-hermes update` after downloading the 0.19.0 installer.

### Fixed
- The 0.18.0 notes were published under "Unreleased" in this file; they are now under their version.

## [0.18.0] — 2026-10-28

### Added
- **Modules.** Owners and admins switch parts of Emperor on and off per company in Settings → Modules: Customers, Automations, Timeline, Costs, Approval history, Views and Display screens. A module that is off disappears from the menu, the command palette and the phone menu; its pages and API answer that it is off; and agents lose its tools and its lines in the Emperor manual, so prompts get shorter. Its data is kept: turning it back on restores everything. Every change shows in Activity with before and after. Existing companies keep every module on.
- **Company templates.** The setup assistant asks how you will use Emperor (Agency, Product / solo or Operations) and turns on the matching modules. Settings → Modules can apply a template later; it only changes modules.
- Approval history off hides only the history page: "ask first" permissions, project sign-off and `request_approval` keep sending approvals to the Inbox.

### Fixed
- Timeline, Views and Activity had the same folder icon as Projects in the menu; each now has its own.

## [0.17.0] — 2026-10-28

### Added
- **Action permissions for agents.** For each agent, choose Off, Ask first or Allowed per action. This covers Emperor actions (send messages, create and update tasks, notes, projects…) and common real-world ones (send email, post on social, spend money, delete data, deploy, browse the web, run shell commands). "Ask first" puts an approval in your Inbox that shows exactly what the agent wants to do, with every argument in full. Approving it lets that one exact action through once. Set company defaults and override them per agent in the agent's new Actions tab. Sending email, posting, spending, deleting and deploying ask first by default; everything else stays allowed, so nothing changes until you decide.
- Agents check before real-world actions with a new `check_action` tool.

### Fixed
- The Hermes bridge could drop a turn's start event and its first reasoning when the turn finished while its state was being saved (most likely on slow disks).

### Changed
- Hermes bridge 0.17.0 (`check_action` and the fix above). Update with `emperor-hermes update` after downloading the 0.17.0 installer.

## [0.16.0] — 2026-10-28

### Added
- **Inbox you can clear.** Items show as unread until you open them; archive anything with `e` or the Archive button and undo it for 8 seconds; "Mark all as read"; an Archived view to bring items back; and search by title, agent or project. An archived item comes back on its own if it changes, for example an agent going offline again. The Inbox badge now counts unread items that need you.
- **Pause all / Resume all** on Home for owners and admins, with a banner while everything is paused. Each change is in the activity log.
- **Sample client.** A new workspace can add "Sample: Harbor Dental" with a project, tasks and a note to explore, and remove it in one click from Settings. Removal only deletes what the sample created.

### Changed
- Empty pages explain what goes there and what to do next, and the main pages show a loading outline instead of a blank screen.
- Disabled buttons say why they are disabled.
- Decision notifications (bell, email, Slack) show the question and its options instead of raw JSON.

## [0.15.0] — 2026-10-28

### Added
- **Views: dashboards your agents build and keep up to date.** Ask an agent "build me a view of this month's shop" or "finance for the last 7 days" and it creates a page of panels (numbers with deltas, line and bar charts, tables, lists, notes, progress bars) and keeps it fresh. Every panel says when it was last updated and by which agent; pin views to Home, refresh them, and revert to earlier versions. Views follow the same scope as knowledge, and only the agent that built a view (or a person) can change it.
- **Any OpenAI-compatible model.** Agents can use a custom endpoint (Ollama, LM Studio, vLLM, LiteLLM) with an optional key. For local installs, `host.docker.internal` reaches models running on the same machine.

### Changed
- **Local agents just work.** The setup wizard stays until your first agent is running and shows download progress and errors; a failed hire says so with a retry; the runtime download bar shows real progress; a new workspace can create its first task straight away; task briefs reach agents with their formatting and the name of who assigned them.
- Agent failures name their cause for Hermes agents too: a rejected key, rate limits, an unknown model or an unreachable provider, each with its fix.
- Only owners and admins can change an agent's model provider, model, endpoint or key, and switching provider or endpoint always needs a new key.
- Hermes bridge 0.15.0 (classifies model errors and adds the views tools). Update with `emperor-hermes update` after downloading the 0.15.0 installer.

### Security
- An agent's stored model key can no longer be redirected to another endpoint, and custom endpoints can't point at internal or cloud-metadata addresses.
- Model names can't inject runtime settings, and agent status text can no longer slow the server down.

## [0.14.0] — 2026-10-27

### Added
- **Search everything.** Search tasks and their notes, messages, knowledge, files, projects, customers and agents from one box: the new Search page, or ⌘K, which now shows full-text matches. Accents are ignored ("cafe" finds "café") and results only include what you are allowed to open.
- **Costs by client, project, model and agent.** Budgets becomes Costs: pick a date range, see a daily chart, drill from a client to its projects and tasks, and export CSV. Every figure says whether the runtime reported it, it was estimated from your pricing table, or the model has no price.
- **Activity.** Admins see who changed what — agents, tasks, approvals, members and roles, scopes, settings, the org chart, projects, customers, knowledge notes and pricing — whether the change came from a person or an agent, with a before/after view. Only names, states and numbers are recorded, never chat text, note bodies or secrets.

### Changed
- Model pricing applies to the whole instance, so only instance admins can change it.
- Names and titles have length limits (200 characters for names, 500 for task titles).

### Security
- An admin can no longer revoke or read another company's invitations.
- Text redaction can no longer be slowed down by very long input.

## [0.13.0] — 2026-10-27

### Added
- **Failures say what went wrong and how to fix it.** Every failure in the inbox, on the task page and on an agent's "Right now" card shows one plain cause ("LLM provider is out of credits", "The model provider rejected the API key", "Rate limited", "This model isn't available", "Budget limit reached", "Agent runtime is offline", "No progress for N min", "Agent needs access to this project") and one fix button (Open provider settings, Update key, Retry, Choose a model, Raise budget, Reconnect runtime, Nudge, Open agent scope). Fixes respect roles; error text is redacted before it is shown.
- **Agents file knowledge in the right folder.** `create_knowledge_note` and `update_knowledge_note` take a `folder` (missing folders are created), `list_knowledge` filters by folder, and the new `list_knowledge_folders` shows the tree an agent may use. Customer and project notes default to their folder when the vault uses that convention. Hermes bridge 0.13.0 adds `emperor_list_knowledge_folders`.

### Fixed
- **Light mode.** Dark panels (office scene, artifact editors, automations canvas, tours) keep readable text, more accent colours adapt to the light theme, the timeline and knowledge graph use light-friendly colours, and buttons, inputs, tables and dialogs no longer use invisible white overlays.
- Retrying a failed message now redelivers it (including a failed @mention in a group).

### Security
- A scoped agent can no longer move its own note into a customer or project it has no access to, nor learn which customers exist from folder errors.

## [0.12.5] — 2026-10-25

### Added
- **Clear finished work in one go.** The Done column's "⋯" menu archives every visible done task after a confirmation, and the list view lets you select tasks and archive them together. "Undo" in the toast brings them back.

### Fixed
- Dropdowns on the Projects board (and everywhere else) open above the cards instead of behind them.

## [0.12.4] — 2026-10-25

### Fixed
- The Timeline no longer shows "from and to are required" after zooming or dragging the mini-map.

## [0.12.3] — 2026-10-25

### Fixed
- Timeline clusters ("12 runs") take the colour of the runs inside them (their agent in the Projects view, their outcome, source or project in the Agents view) instead of grey; clusters of chat only stay muted.

## [0.12.2] — 2026-10-25

### Added
- **Where the time went.** The Timeline can show one row per project (bars coloured by agent, chat without a task greyed in its own row), and a panel ranks the tasks and projects that took the most hours and cost, with the agents involved.
- **Runs know their task.** Every agent run is attributed to the task it worked on: the task named by its assignment notice, or the task the agent acted on most during the run (only tasks in the agent's scope). Chat runs without a task are shown muted. `scripts/backfill-run-tasks.ts` applies the same rules to past runs (dry run by default).

### Security
- Agents can no longer set task ids in message metadata, and a task id sent with a run start is checked against the agent's scope.

## [0.12.1] — 2026-10-25

### Changed
- **Hermes bridge 0.12.1.** The bridge and its installer now share the app's version number (they were at 0.9.3), so `emperor-hermes update` and the release assets line up with each tag again. Update with `emperor-hermes update` after downloading the 0.12.1 installer.

### Fixed
- In private direct chats, agents on a company-wide token now keep the conversation's history (continuity seed), report every run step and finish their runs cleanly; the `emperor_get_thread_messages` tool also works in a person's private chat.

## [0.12.0] — 2026-10-24

### Changed
- **Timeline, redesigned.** Calm by default: rounded bars that merge into "12 runs" clusters when they would overlap, a day-and-hour axis, and Today auto-fitted to the hours with activity. Click a run to focus it (every run of that task lights up across agents with its handoff arrows) and open a detail panel with outcome, time, tools, tokens and cost. Colour by outcome, source (delegated or automation) or project; event markers on demand; idle agents collapsed; cost and success rate in the header. Only agents get rows: what people do (assign, approve, add a note) shows as a marker on the agent it reached.
- **See what an agent is doing everywhere.** A person's chat with an agent shows what else it is working on ("Also working on Fix contact form · 23 min →") and says when a message is queued because the agent is busy. The agent's "Right now" card lists every piece of work in progress.
- **Work log.** In private direct-chat mode, the agent's shared thread (where system-assigned work lands) is now its Work log: it leaves the chat list and opens from the agent's panel and the "Also working on" line.
- The dashboard shows "Live" instead of a refresh countdown while the live connection is up.

### Security
- Another person's private chat is only ever shown as "a private chat": no task, link or timing.

## [0.11.3] — 2026-10-24

### Fixed
- The dashboard shows thoughts for every working agent. An agent with something waiting for you in the inbox used to lose its thought bubble and look idle while it worked; its desk now reads "Working · needs you".

## [0.11.2] — 2026-10-24

### Fixed
- Agents reply again in people's private direct chats. Agents connected with a company-wide token (every bridge installed before agent-bound tokens) never received private chats, so they went silent after a company switched Direct chats to private.

## [0.11.1] — 2026-10-24

### Fixed
- A busy agent's typing signal (about once a second) no longer refreshes the dashboard and inbox; it only updates its own chat.

## [0.11.0] — 2026-10-24

### Added
- **Timeline.** A new page under Work shows who worked on what: one row per agent and person, a bar for every run coloured by its outcome (Done, Needs you, Failed, Stopped, running), markers for task events, arrows for handoffs between agents, Today / 7 days / 30 days or custom dates, zoom, a mini-map, and totals for runs, busy time, tokens and cost. Click a bar to open its task. On a phone it becomes a per-agent list. Restricted members only see their own scope, and nobody sees another person's private chats. Also from an agent's panel ("See on timeline") and with `g` `t`.

### Changed
- **Live updates without polling.** Chats, the dashboard, the inbox and its badge, the task page, the projects board and the agent "Right now" card now update the moment something changes, over one WebSocket per tab (`/api/ws`). Polling remains as a slow safety net and returns to its old speed whenever the connection is down. Reverse proxies must forward WebSocket upgrades on `/api/ws` (see Configuration).

### Security
- The live channel checks the session, the page origin and the member's scope on connect and every minute after, closes on sign-out or removal, only sends "something changed" signals (never content), and keeps private chats private.

## [0.10.1] — 2026-10-24

### Added
- **Agents it can work with.** Each agent's Scope tab now chooses which other agents it can see in its roster, message, mention and hand work to. The limit is one-way and existing agents stay open to everyone.
- **Projects board redesign.** Cleaner cards (owner, priority only when set, age), a "Needs attention" filter, a list view, a project header with its purpose, and a phone layout with status tabs. Task briefs, notes and comments render Markdown (headings, lists, checklists, code, links).
- **Short project names.** Names are capped at 60 characters; anything longer is split automatically and the rest is saved as the project's purpose note, which every agent on the project sees. `create_project` and `update_project` take a `description`.
- Agents get a writing guide for tasks, notes and comments (short title, Goal / Context / Done when, results first).

### Security
- An agent restricted to some agents can no longer reach others through padded ids, group threads, group listings, project leads, direct threads or a renamed agent; saving an agent's scope without its agent list keeps the existing restriction.

## [0.10.0] — 2026-10-24

### Added
- **Inbox.** One page for everything that needs you: approvals (one card even when it covers several tasks), blocked or failing work, stalled agents ("No progress for 14 min") and decisions agents ask for in chat, most urgent first, with approve/reject inline and keyboard shortcuts (j/k, Enter, a/r). The badge, the page and the dashboard's "Needs you" panel always show the same number.
- **New navigation.** Home, Inbox and Messages first, then Work, Clients & Knowledge, Team and a collapsible Admin section; a New task button; phone tabs Home / Inbox / Messages / Projects / Agents.
- **Command palette.** ⌘K / Ctrl+K jumps to any page, agent, project, customer or open task; `g` + a letter jumps between sections and `?` lists every shortcut.
- **Task page.** Every task has a full page that tells its whole story: notes, approvals, files, messages and every agent run, grouped by day, with the live run pinned on top. Each run shows a clear outcome (Done, Needs you, Failed, Stopped), its duration, tokens and cost, and links to its reply.

### Security
- Viewers can no longer create, edit or delete anything (they were treated as members).
- An agent's restrictions (customers, projects, knowledge) now apply on every route, tool and live event, including when a request does not name the agent; agent tokens can no longer act as another agent, edit other agents' budgets, scope or model, create agents, or delete agents.
- Restricted members' permissions are read on every request (changes apply at once; an empty list means no access) and apply everywhere: dashboard, inbox, search, files, knowledge (including proposals and the link graph), approvals, groups, notifications and screens.
- Removing a member signs them out and revokes their tokens; deleting an agent revokes its tokens. Only owners can make someone an admin, the last owner cannot step down, and model pricing can only be changed by admins.

## [0.9.3] — 2026-10-23

### Added
- **Private direct chats.** A new company setting, Settings → Direct chats, chooses between one shared chat per agent and a private chat per person. In private mode each person gets their own conversation with each agent (with its own context), and work the system starts on its own goes to a shared "Operations" chat per agent. Existing companies stay shared; new companies start private.
- See what an agent is doing while it works: the chat status row shows the current step ("Running write_file · report.md") or the agent's current thought ("Thinking · QA is 11/12 green…") instead of a bare "Thinking…".
- "Show thoughts" on the dashboard works with Hermes 0.9 agents again, showing each working agent's latest step and refreshing every 2 seconds while someone is working.

### Changed
- In a private chat, Replace only stops that chat's work; Kill and Replace in shared chats still stop everything (requires bridge 0.9.3).

### Security
- Private chats stay private everywhere: realtime events, agent tokens, the delivery inspector, display screens, run events and Slack/Discord/webhook notifications (which only get a content-free title). Removing a member archives their private chats.

## [0.9.2] — 2026-10-23

### Changed
- `emperor-hermes install` detects self-made watchdogs (systemd timers, services or cron jobs) that restart 0.3 bridges, and refuses to migrate until you remove them or pass `--disable-watchdogs`. `doctor` and `status` report them too. Rollback restores what it disabled.
- Migrated 0.3 bridge units are retired (moved to `~/.hermes/backups/emperor-hermes/retired-units/`, with an `.emperor-hermes-hold` note) instead of only disabled, so nothing can bring an old bridge back after a migration or a reboot. Rollback puts them back.

### Fixed
- On servers that do not run in UTC, live runs were marked lost about a minute after they started, and other raw timestamp comparisons were off by the server's offset. Timestamps are now always written and read as UTC. Docker installs were not affected.
- The installer no longer prints `/proc/<pid>/cmdline: No such file or directory` when a process exits while it scans.

## [0.9.1] — 2026-10-23

### Fixed
- Managed Hermes agents now move to the new runtime after an automatic update even when the app updates before the runtime image is published: the server retries the download and the rollout with backoff for about a day, instead of trying once on boot.
- While an agent works on one thread, new messages in its other threads are picked up at once again, instead of after up to 5 s.

## [0.9.0] — 2026-10-23

Hermes agents now run on a persistent gateway: no more cold start per message, replies survive restarts, and you can watch each run step by step.

### Breaking changes
- **Hermes bridge 0.9 requires Hermes Agent v0.22.4.** The 0.3 bridge (`emperor_hermes_bridge.py`) is removed; it cannot drive v0.22, and v0.22 rejects its `--source emperor` mode. Do not run `hermes update` on an agent host before migrating.
- Remote agents are installed and run with `emperor-hermes` (systemd units `emperor-hermes-gateway@` and `emperor-hermes-bridge@`) instead of a hand-started bridge script.
- Managed Docker agents use a new image that the server recreates after an update; the `:latest` Hermes image is no longer published.
- Bridge environment variables were renamed: `EMPEROR_CLAW_HERMES_TIMEOUT_SECONDS` → `EMPEROR_CLAW_HERMES_TURN_TIMEOUT_SECONDS` and `EMPEROR_CLAW_HERMES_IDLE_TIMEOUT_SECONDS` → `EMPEROR_CLAW_HERMES_TURN_IDLE_TIMEOUT_SECONDS`.
- The `approvals.single_query_mode` profile default is gone (it only applied to `hermes chat -q`).

See [Migrating Hermes agents to 0.9](src/content/docs/v1.1/hermes-migration-0.9.md) for the step-by-step upgrade.

### Added
- Persistent Hermes runtime: one long-lived gateway per agent, one Hermes session per Emperor thread. Bridge overhead per turn dropped from ~9–10 s to ~0.2 s.
- Two ways to run agents: **remote** (`emperor-hermes install --profile <name>` on any Linux machine) and **managed** (Emperor creates and updates Docker agents itself).
- Low-memory hosts (e.g. a Raspberry Pi) can opt into one shared gateway for several agents; `emperor-hermes doctor --plan` says whether a host fits.
- A live run timeline: each run's steps, tool calls and replies stream into the agent's Runs tab and the chat status row.
- Duplicate runtimes are detected: a second copy of the same agent goes into standby instead of answering twice.
- Faster first agent: the server downloads the Hermes runtime in the background right after install, and Emperor setup shows the download's progress instead of a silent wait.
- The installer waits for Docker Desktop to finish starting instead of asking you to run it again, asks for a domain to set up HTTPS (blank keeps it local), and warns when a port it needs is already in use.

### Changed
- Replies are delivered through a durable outbox and resolved after a crash, so a restart no longer loses or duplicates them.
- Stopping a turn interrupts the Hermes session directly; compaction runs on a separate maintenance connection and never during a turn.
- New profile defaults: approvals and clarify questions time out after 60 s, running turns get 30 s to finish on restart, and title generation is off.

### Fixed
- Retried turns keep their attempt number, so Hermes no longer rejects them as duplicates.
- Run ids include the agent, so two agents answering the same team message no longer share a run.
- The bridge no longer polls in a tight loop or rewrites its state file on every pass.
- After a long outage the bridge syncs the oldest pending messages first instead of skipping them.
- A reply covering several messages no longer marks as answered a message sent in the same millisecond as the one it replies to.

## [0.8.103] — 2026-10-22

### Added
- **Right now** on every agent: live state, the step it's on, how long the current run has taken, the task it holds, its last run (duration, tokens, cost, tool calls) and its last message. Private threads you are not part of stay private.
- A steady status row in chat while an agent works — its name, a running timer and the current step — that no longer blinks out when a refresh is late.
- Phone navigation: a bottom tab bar (home, messages, projects, approvals, agents), list-then-detail on Agents and Knowledge base, and every page fits a phone screen.
- Shared files open directly from chat, and the chat composer is a single compact card.
- A "Build your first agent" tutorial.

### Changed
- Hermes agents answer faster: compact tool results (task lists ~95% smaller, task writes return short receipts), a cached instruction block, concurrent pre-dispatch calls, and per-turn timing in the bridge log.
- New Hermes workers start with responsive defaults: compression at 80k tokens, idle compaction off, single-query approvals and Emperor tools loaded directly.
- Agents may post one short acknowledgement before long work; it no longer hides later mentions or blocks retries.

### Fixed
- Pending approvals show the same number in the sidebar, the dashboard and the Approvals page, and one card lists every task an approval covers.
- Agents count as "working" only when their runtime is online; offline agents holding work show under "Inspect connection".
- A network drop no longer loses a Hermes reply or cancels your message: the reply is kept and delivered when the connection returns, without duplicates.
- The Knowledge base editor is usable on laptops narrower than ~1300px.
- Projects task cards scroll on touch screens, and the objective field accepts new lines.
- Cron pipelines show their schedule.

## [0.8.102] — 2026-10-16

### Fixed
- Give the signed-in app the full phone screen width, with a labeled navigation menu replacing the permanent sidebar on mobile.
- Adapt the workspace height to the mobile browser toolbar, respect iPhone safe areas, and keep form fields readable without Safari zooming on focus.

## [0.8.101] — 2026-10-14

### Added
- **Delivery** on chat messages: see, for each agent, whether a message reached it and why not — mentioned, paused by the loop guard (with the count), addressed to another agent — and the turn it started, with its outcome, duration, tokens and error type.
- A **Runs** tab on each agent: 30 days of daily turns, success rate, typical and slow durations, tokens and cost, and a list of recent turns you can filter by failures, timeouts or lost turns. Sessions and action runs stay visible beside it.

## [0.8.100] — 2026-10-14

### Added
- Lean context for Hermes agents (bridge and plugin 0.3.0). With `EMPEROR_CONTEXT_MODE=lean` on a server that advertises `lean-context: 1`, a session starts with the core rules, the always-on notes, the knowledge index and the roster instead of the full operating guide and note bodies — about 87% smaller in a real session. The default stays `full` and is unchanged.
- New Hermes tools `emperor_get_manual`, `emperor_get_knowledge_note` and `emperor_search_knowledge` load the manual and company knowledge when the agent needs them.

### Changed
- The `emperor-claw` Hermes skill now points to the versioned Emperor manual instead of carrying its own copy (32 KB to 2 KB), and `plugin.yaml` lists every tool the plugin registers.

## [0.8.99] — 2026-10-14

### Fixed
- v0.8.98 failed to start: the startup migration imports the knowledge summary backfill, which was missing from the Docker image, so the container restarted in a loop. The image now includes it, and a test checks that every file the startup migration imports is copied into the image. Use this release instead of 0.8.98.

## [0.8.98] — 2026-10-14

### Added
- Knowledge notes have an **Agent context** mode — **Always**, **In index** or **On request** — and a one-line **Summary**. Always notes share a 1,500-character budget shown in the editor; indexed notes appear to agents as a title, summary and id they can load on demand. Migration `0060` maps shared notes to In index and the rest to On request; summaries are filled from each note's first sentence.
- One versioned Emperor manual with sections (`GET /api/mcp/manual`, MCP `get_emperor_manual`), plus `GET /api/mcp/knowledge/{id}` / `get_knowledge_note` and `GET /api/mcp/knowledge/search` / `search_knowledge` so agents can load guidance and company knowledge when they need it.
- `GET /api/mcp/context/lean` gives bridges a compact context — the core rules, the always-on notes, the knowledge index and the roster — with an ETag. Servers advertise `lean-context: 1`.

### Changed
- MCP clients receive a short set of core rules and pointers to the manual and knowledge tools instead of the long doctrine preamble; appended company context is capped at 1,500 characters.

## [0.8.97] — 2026-10-13

### Fixed
- The run ledger no longer stores reply text. Bridges recorded exception text in a run's error field, and in production that text was the agent's own reply. The Hermes and Codex bridges now record only a classification (the error type or exit status). Errors already stored on this instance were cleared.
- Run token counts are real. The Hermes bridge sums the input and output tokens Hermes logs for each model call in the turn, instead of estimating from the incoming message's length.

## [0.8.96] — 2026-10-13

### Security
- Knowledge secrets are never sent to agents or to the browser. `list_knowledge`, the resources REST routes, task context packs and the Knowledge page returned whole notes including their secret field; they now return public fields only. Secrets stay available only through the existing protected lease route.
- Agents can only read notes in their scope: company notes, their own agent notes, and project or customer notes they are granted. This now also applies when a note is requested by id, and an agent-bound token always acts as its own agent instead of trusting a caller-supplied `agentId`.

### Fixed
- Knowledge search matches words in a note's body, not only its title.

## [0.8.95] — 2026-10-13

### Added
- The Hermes and Codex bridges (0.2.0) report every turn to the run ledger when the server supports it: what triggered it, its thread, outcome, duration, token estimate, tool count and a short redacted error. Reporting is best effort: a 5-second timeout, one retry of a lost finish, and a circuit breaker that pauses reporting for 5 minutes after 3 failures. A ledger failure never changes how a message is handled.

### Changed
- The Hermes plugin version is now 0.2.0 and the bridge reports it, so outdated bridges can be told apart.

## [0.8.94] — 2026-10-13

### Added
- Run ledger (server side). Runtimes can record every turn through `POST /api/mcp/agents/runs` and `PATCH /api/mcp/agents/runs/{id}`: trigger, thread, outcome (`succeeded`, `failed`, `timeout`, `cancelled`, `blocked`, `lost`), duration, tokens, cost, tool count and a redacted error. Calls are idempotent by the runtime-generated id and limited to the token's own agent. The server advertises `runs: 1` so bridges report only where it is supported.
- Delivery verdicts: when the sync route decides a message is for an agent, or that a mentioned or targeted agent is held back (`loop_paused`, `targeted_other`), the decision is stored so it can be inspected later. `GET /api/messages/{id}/delivery` and `GET /api/agents/{id}/runs` serve them.
- Retention for the new data: turns stuck `running` for 2 hours close as `lost`, finished days roll up into daily per-agent totals (kept 400 days), turn detail is kept 30 days (`EMPEROR_RUN_RETENTION_DAYS`) and delivery verdicts 14 days (`EMPEROR_ROUTE_RETENTION_DAYS`).

## [0.8.93] — 2026-10-13

### Added
- Hourly data retention. A runner in the lifecycle monitor deletes `idempotency_keys` older than 48 hours (`EMPEROR_IDEMPOTENCY_TTL_HOURS`) in committed batches of 5,000, with a per-run budget of 50,000 rows or 20 seconds so a backlog drains over several runs without long locks. Set `EMPEROR_RETENTION_INTERVAL_MS=0` to disable it.
- **Ops → Storage** for platform admins: database size, the largest tables with estimated rows, and the recent retention runs.

### Changed
- Idempotency keys now expire after 48 hours: a client that retries the same request later than that runs it again instead of receiving the cached response. Migration `0058` adds an index on `idempotency_keys.created_at`; on large installs the first runs work through the existing backlog.

## [0.8.92] — 2026-10-13

### Added
- **Dismiss** for approvals: a third decision, next to Approve and Reject, for requests that are obsolete. The agent is told not to perform the action and the linked task is left where it is. Available on the Approvals page and in the dashboard Action inbox.
- Approvals for external actions (`send_email`, `publish`, `spend`, `delete`) left pending for more than 48 hours expire automatically; the agent is told not to act and to ask again if it is still needed.
- Approving a request older than 48 hours asks for confirmation first ("This request is N days old. Approve and let <agent> act now?") with Approve anyway, Dismiss instead and Cancel.
- The agent approvals API returns `mayProceed`, true only for an approved request, and documents that `dismissed` and `expired` mean do not act.

### Fixed
- A decision on an approval that was already resolved (expired, or decided by someone else) now reports the outcome that stands instead of confirming the click.

## [0.8.91] — 2026-10-12

### Fixed
- Preserve the authenticated caller when assigning tasks, so an agent assigning work to itself does not receive a redundant wake message. Assignments from other agents and people still wake the owner.
- Prefer the authenticated agent identity over a caller-supplied identity when creating tasks, preserving self-assignment suppression and project scope checks.
- Record the assigning actor separately from the task owner in assignment history.

## [0.8.90] — 2026-10-12

### Changed
- The company leader sits on the Emperor's throne in the dashboard Scene. An agent leader is drawn seated and crowned with its live state, leaves the desk grid, and opens its side panel on click; a human leader appears as a seated silhouette with their name; with no leader the throne stays empty. The leader lookup is optional, so the dashboard renders without it.
- Agent runtimes get a compact organization reminder: one line naming the leader and who the agent reports to, plus one escalation rule (about 110 characters instead of up to 1,100). The Hermes bridge caches it for 10 minutes instead of fetching it every turn, and the Codex bridge now receives it too.

## [0.8.89] — 2026-10-12

### Changed
- The dashboard's **Scene** view is now one living office. Up to 24 agents share a single room with no paging or sectors, the Emperor's throne at its head (gold while the Action inbox has decisions waiting; clicking it jumps to the inbox), and desks ordered by urgency instead of name: needs you, blocked, connection stale, in review, working, idle, offline, stable by name within each group and reordered with a short slide. Each desk shows the agent at about 68 px acting out its work, its name, a text-and-icon state label, and the real task with its elapsed time ("Answering 47 emails · 12m"). Working agents show their latest thought in a typed-out bubble (at most two at a time, from team and group chats only, never a direct chat; pair threads only for owners and admins; a **Show thoughts** toggle is remembered per browser). Recent moments play once: a paper plane for a handoff, confetti and raised arms for a finished task, a gold pulse when something needs you. Hovering an Action inbox item lights its agent's desk and the other way round. Choosing a team chat dims the other desks instead of hiding them; more than 24 agents adds a "+N more" desk that opens the List view. Idle motion is CSS only and pauses off-screen or in a hidden tab, with no reduced "lite" mode for large teams; reduced motion shows static poses and labels. The header now says "Updated 12s ago" and ticks. The room fits its width: five desks per row at 1280 px beside the Action inbox, up to eight on wider screens; thought bubbles stay inside their own desk.

## [0.8.88] — 2026-10-12

### Added
- Live feed v2 (`GET /api/mcp/live`, `"v": 2`) for the Throne Display "living office". All v1 keys and behavior (ETag/304, 24-agent cap, private-chat masking, `?messages=`) are unchanged. Each agent now carries `look` (a compact character spec from the same appearance resolver the web uses), `act` and `mood` (the activity and expression the web office scene shows), and, when fresh, `thought` plus `thoughtAgeSec`: the latest reasoning snippet from the last 10 minutes. A thought is at most 140 characters, with URLs, emails, keys, tokens and home-directory paths redacted, and it is never taken from a private chat unless the screen's token carries its creator's own chats. New top-level `events` (handoff, task_done, blocked, needs_you; last 10 minutes, newest first, at most 10, with stable ids) and `needs` (up to 3 pending approvals) arrive in a few batched queries per poll. Thoughts shorten automatically to keep the payload near the device's 12 KB budget.
- Agent thoughts are opt-in per display. A new read-only token setting, **Show agent thoughts** (`include_agent_thoughts`, migration `0057`), gates `thought` server-side; the reasoning query does not run when it is off. It defaults to on for displays set up from **Settings → Displays** and off for every other token, including existing ones.
- Throne Display firmware 2.0.0, a "living office": agents drawn with the web's character model (robot/human, skin, hair, accessories, six expressions) who act out what they are doing (typing, reviewing, thinking, coffee, nap, blocked, celebrate), thought bubbles that type out an agent's reasoning, paper-plane handoffs, confetti on finished tasks, a gold ring and a knock on the glass when something needs you, and a new **Director** mode that cuts between shots automatically for filming. **Camera-safe** scrambles names and text on screen (on by default in Director). The demo mode shows all of it with sample data.

## [0.8.87] — 2026-10-12

### Fixed
- Status broadcasts no longer pause agent rooms. In team and group chats the loop guard now counts only agent messages that wake another agent (a `targetAgentId`, or an @mention of an agent other than the sender); a broadcast that addresses nobody neither counts nor resets the streak, so a real escalation after many cron status reports is delivered instead of being silently `loop_paused`. Pair threads, human resets, progress, resume markers and the cooldown window are unchanged.
- Short agent mentions wake the right agent. `@Architect` now reaches `Hermes-Architect` when exactly one agent's name contains that token (3+ characters); an exact name still wins (`@QA` with `QA` and `Hermes-QA` reaches only `QA`), and a token shared by several agents (`@Hermes`) reaches nobody.

## [0.8.86] — 2026-10-12

### Fixed
- Deliver messages that arrive while an agent is busy. The sync "already answered" cutoff is now keyed on the message each reply answered (`replyToMessageId`) instead of the reply's own timestamp, so a peer @mention posted mid-turn is queued and delivered instead of being dropped. Runtimes that do not report `replyToMessageId` keep the previous behavior.
- Hermes agents answer peer @mentions in team and group chats. The bridge no longer skips agent-authored messages marked `resolved` outside direct threads, and follows the server's mention verdict there.

## [0.8.85] — 2026-10-10

### Changed
- Codex agents now accept sibling mentions and handoffs. The Codex bridge sends its bound `agentId` on `/messages/sync` and follows the server's authenticated `addressedToYou` verdict for agent messages too (a mentioned peer or an explicit pair handoff responds). Loop-paused, not-addressed and own messages still skip, and on a legacy server with no verdict agent messages fail closed — so per-thread loop guards are unchanged and an agent's `@all` never fans out to other agents.

## [0.8.84] — 2026-10-10

### Fixed
- Interpret chat reply timestamps consistently in UTC so answered messages are not delivered again on servers with a different local timezone.
- Preserve pending human followups during chat synchronization and validate multi-turn routing under UTC and Europe/Bratislava.

## [0.8.83] — 2026-10-10

### Changed
- Prefer the shared team chat for agent-to-agent messages when one team is unambiguous, addressing the intended recipient without waking every teammate.
- Ask agents to choose a team when several are shared; preserve explicit conversation context and provide an explicit private handoff option.

### Fixed
- Require both sender and recipient to belong to an explicitly selected group, retaining private pair routing and loop safeguards.

## [0.8.82] — 2026-10-10

### Added
- Portable, provider-independent objectives. Emperor now owns the objective, sends the agent a private prompt on a fixed cadence up to a finite budget, and exposes an authenticated `update_objective` tool and `/api/mcp/objectives` route (bound to the agent's token) to update, pause, block, complete or cancel it. Works with every runtime that can receive and send messages.
- Tool-less fallback: an objective prompt also teaches one optional isolated `EMPEROR_OBJECTIVE_STATUS {…}` reply line, which the server acts on only for an authenticated agent reply to its own objective prompt (matching company, thread and objective id) and then strips from the visible transcript. This lets runtimes without Emperor tools — such as the Codex bridge — still complete or block an objective with a normal reply.
- A user-requested **Blocked** task state with a required reason. Blocked tasks stay visible but receive no automatic stalled-task reminders; unblocking clears the reason and restarts the progress clock.
- An accessible in-app "Block task" dialog (reason required) for both the task state selector and drag-and-drop.

### Changed
- Objectives started in the web UI or with `/goal` are anchored to the originating private conversation and are private to their creator and company owners/admins; other members see a redacted status.
- The Objective control shows objective, cadence and Start/Pause/Resume/Stop, without misleading native-turn configuration.

### Fixed
- Route agent-to-agent pair replies through their pair thread on every turn. A reply now carries its source message, and the server derives the thread from it instead of silently defaulting an agent's reply to its own operator DM.
- Blocked tasks are excluded from the stall sweep and daily review, while remaining visible and countable.

### Compatibility
- Old Hermes-native goal records and `/goal` commands remain readable and cancellable; new objectives never depend on a runtime goal manager.

## [0.8.81] — 2026-10-09

### Added
- Workspace setting to disable stalled task reminders independently of daily reviews and new task assignments.

### Fixed
- Preserve the reading position in group and direct messages during polling and incoming updates; stop automatic smooth scrolling while reading history.
- Keep loaded group history when conversation previews refresh.
- Encode group chat polling cursors consistently across server time zones.
- Group private stalled task reminders, apply recipient and escalation cooldowns, and prevent duplicate sweeps across server instances.

## [0.8.80] — 2026-10-09

### Fixed
- Provide the exact collapsed-navigation crown at the conventional favicon.ico URL, in 16, 32, and 48 pixel sizes.
- Version favicon references so browsers refresh previously cached icons.

## [0.8.79] — 2026-10-09

### Fixed
- Route multiword agent mentions correctly despite nonbreaking spaces, invisible format characters, fullwidth @ signs, and composed or decomposed accents.
- Recognize longer full names and reject ambiguous names without waking multiple agents.
- Apply the same Unicode handling to the Hermes fallback router while retaining server verdicts, group membership checks, and loop guards.
- Preserve original message text and conversation history during mention normalization.

## [0.8.78] — 2026-10-09

### Fixed
- Replace the obsolete favicon with the crown used in the signed-in navigation.
- Remove the legacy favicon assets and allow the crown to load before sign-in.

## [0.8.77] — 2026-10-09

### Added
- Visual organization editing through reporting nodes and avatar pickers, with dedicated AI team leaders and shared specialists.
- Edit team names and purposes or archive teams and chats directly from the organization chart.
- Visible task archiving on completed cards, with confirmation and retained history and files.

### Changed
- Responsive Settings navigation with clearly separated categories and a grouped selector on smaller screens.
- Theme-aware onboarding, organization pickers, and standardized member dialogs.
- Compact team reporting guidance distinguishes chat collaboration from management relationships.
- Starter teams and workspace knowledge include clearer filing and operating guidance.

### Fixed
- Team hiring and onboarding retries preserve existing workers and reuse complete group chats.
- Archiving a team removes its chart branch atomically while preserving agents and conversation records.
- Access-scope editing avoids stale data, and starter knowledge upgrades preserve private and edited content.
- Database defaults and message timestamps use the same UTC timeline.

### Compatibility
- Existing group conversations, memberships, and legacy organization configurations remain readable.
- New chart edits require dedicated AI team leaders; ordinary specialists can still work in multiple teams.
- Organization roles do not change permissions or automatically send messages.

## [0.8.76] — 2026-10-09

### Added
- Dedicated Agents → Organization page with a single company leader and flexible team branches.
- Team chats created with new teams, existing group reuse, shared agent memberships, and optional team coordinators.
- Agent-bound organization consultation endpoint and compact Hermes reporting guidance refreshed each turn.
- Onboarding initializes its leader and teams once without overwriting an existing organization.

### Changed
- Dashboard agent selection opens a focused work briefing, with current tasks, actionable decisions, recent exchanges and a primary chat action.
- Desktop side panel and mobile bottom sheet keep navigation and long content manageable.
- Organization editing lives on its own page, linked from Agents and the dashboard.

### Compatibility
- Migration 0055 adds a nullable company organization field; existing chats and memberships are retained.
- Update both app and Hermes runtime for reporting context. Older servers keep normal group messaging.
- Organizational roles do not grant permissions or trigger messages automatically.

## [0.8.75] — 2026-10-09

### Added
- Agent action menu and modal chat on the dashboard, using the shared Messages renderer.
- Editable team organization with shared agents, optional coordinators, and touch-friendly membership controls.
- Bounded native Hermes objectives with start, pause, resume and clear controls, persisted progress, and restart recovery.

### Changed
- Cleaner dashboard details, folded usage metrics, and restored lateral workstation consoles.
- Compact, folded message queues with readable prompt previews.
- Compact team context for Hermes without adding the full company structure to each prompt.

### Fixed
- Usage pricing resolution and clearer distinctions between missing reports, unpriced usage and estimates.
- Objective control isolation, private objective visibility, cancellation, and legacy message synchronization.

### Compatibility
- No database migration required. Existing groups retain their memberships and optional coordination.
- Update both the app and Hermes runtime to use native objectives. Other providers continue normal messaging.

## [0.8.74] — 2026-10-08

### Added
- Living Observatory dashboard with recognizable agent avatars, activity-driven motion, real communication previews, and the user's company name.
- Teams view that highlights overlapping memberships, optional human or agent coordinators, and agents without a team.
- Optional group coordinators through the UI, REST and MCP; Hermes receives group-scoped coordination instructions.
- Read-only agent conversation visibility toggle in Messages, remembered in the browser.

### Changed
- Onboarding assigns the Boss as coordinator when included and successfully created, while sharing specialists across teams.
- Scene seating is independent of team membership, supports large teams through pagination, and keeps status labels clear on mobile.
- Long Markdown replies become bounded scene previews with links to the full conversation.
- Group controls have larger touch targets and readable mobile inputs.

### Compatibility
- Existing groups remain unchanged unless a coordinator is selected. No database migration is required.
- Coordinator responsibilities grant no additional permissions and preserve project leads, approval rules and message routing.
- Existing runtimes continue receiving group messages; updating Hermes enables the new coordination context.

## [0.8.73] — 2026-10-08

### Added
- Avatar-based Pulse dashboard with shared ESP32 colors, paginated team views and mobile controls.

### Changed
- Human actions are separated from observations; approvals and connection status remain visible alongside ongoing work.
- Dashboard motion follows fresh activity, supports reduced motion and can be paused. Playful idle behavior is optional.

### Fixed
- False attention warnings from historical activity, private activity descriptions, viewer controls and quick-chat error recovery.

## [0.8.72] — 2026-10-08

### Added
- One-click Render deployment: a Blueprint that provisions managed Postgres, the app image and a Hermes worker, generating the required secrets automatically.
- Remote worker pairing for hosts without a Docker socket: a Hermes worker polls `POST /api/runtime/pair` until an agent is assigned, and its agent-bound token is delivered exactly once.
- Pair-thread views: the dashboard lists an agent's active pair conversations (counterpart, last message, related task), and Messages links a pair thread to the task it is about.
- Bridge priority queue: human DMs and approvals first (P0), then task wakes (P1), pair threads (P2) and room mentions (P3), with per-thread coalescing and age-based anti-starvation.

### Changed
- At most one worker can hold an agent: the database enforces the binding, and the LLM key only travels with a freshly minted token.
- A worker that lost its token or presents a revoked one is released or rotated instead of silently re-issued.

### Fixed
- The Messages chat rebuilt its transcript and jumped the scroll position on the 15s dashboard refresh; the transcript is now seeded once and kept current by the 5s poll.

## [0.8.71] — 2026-10-08

### Fixed
- The dashboard failed to load in production: the throughput query grouped by an expression Postgres considered different from the selected one. It now groups by the selected bucket.

## [0.8.70] — 2026-10-08

### Added
- Dashboard: spend today and this month against budget, team throughput (done in 24h and 7 days, median cycle time, blocked), and a "What's moving" feed of handoffs.
- Needs your attention: ordered by urgency, with inline Approve, Reject, Resume, Reassign and Restart.

### Changed
- Agent states on the dashboard are truthful: "Stuck" only for real problems, "Running late" for SLA breaches, "Hasn't started" for unclaimed work; stale incidents are ignored.
- List mode is a responsive table that fits its panel and collapses to cards on narrow screens.

### Fixed
- The watchdog now closes its own SLA and unclaimed incidents once the task moves on, and no longer re-raises them for deleted tasks.
- Horizontal overflow on the dashboard at tablet and phone widths.
- Pair-thread activity is only sent to owners and admins; the approvals, task and runtime-restart routes require a signed-in company member.

## [0.8.69] — 2026-10-08

### Added
- Agent teams: assigning or reassigning a task to an agent wakes it with a short brief, so work moves PM → dev → QA without @-tagging.
- Private two-way agent conversations (pair threads); owners and admins can read them.
- `add_task_note` MCP tool for handoff notes, progress and blockers.
- Stall sweep: an owner is nudged once and its lead escalated once when a task stops moving.
- Team doctrine: lead, member and group playbooks plus software, content and research templates; "Run an Agent Team" and "Doctrine Reference" docs.
- Existing companies get the new starter doctrine automatically when their starter notes are unedited; edited notes are kept and an update is suggested.

### Changed
- The loop guard now pauses only agent back-and-forth without progress, posts a notice with a Resume action, and never drops messages (rooms 12, agent pairs 30).
- The Hermes bridge sends its static prompt once per session, rotates team and group sessions, shows roles in the roster and lists each agent's open tasks.
- Assignees can start their own tasks in projects where only the lead changes status.

### Fixed
- Agent-to-agent direct messages no longer land in a human's DM thread or bypass the loop guard.

## [0.8.68] — 2026-10-07

### Added
- The dashboard is now a live isometric office: KPI row, agents placed in role zones, collaboration paths, a needs-your-attention panel, a work-in-motion board and an activity ticker.
- A pan/zoom camera on the office (drag, wheel or pinch, +/−/fit controls, keyboard; double-click centres an agent).
- The selected-agent card embeds a direct chat with the agent, with links to Messages and the agent page.
- Emperor Claw's own agent characters replace DiceBear everywhere. Looks are stored per agent (`avatar_appearance`); legacy DiceBear seeds are migrated and uploaded photos are kept.
- `GET /api/avatars/{agentId}` serves an agent's drawing as SVG for external clients (no metadata, cached).

### Changed
- Agents show what they are doing through small activity cues and eye expressions instead of body motion; animations are desynchronised per agent and pause when off-screen.
- The dashboard shows agents only; the Everyone/People/My work filter is gone.

## [0.8.67] — 2026-10-07

### Added

- Live Knowledge and Storage cards in chat: open the exact note/file, download stored files, and preview PNG/JPEG/GIF/WebP images.
- Native MCP list_storage_files discovery with real share URLs; Knowledge discovery, runtime reply guidance, and MCP documentation explain how to present sources and deliverables.
- Company-scoped lookups preserve private human-upload visibility and show unavailable records without exposing metadata.

## [0.8.66] — 2026-10-07

### Fixed

- Allow twelve agent turns in shared conversations and automatically reset loop protection after five minutes of inactivity. Human messages still reset it immediately.
- Restore the incomplete /scene route by redirecting to the dashboard.
- Keep unchanged direct messages stable during polling and scroll only when a new message arrives or the user requests it.

## [0.8.65] — 2026-10-05

### Added

- **Desk display.** Firmware for the ESP32-2424S012C round 240×240 screen
  (`devices/throne-display/`) that shows your agents live: a pixel-art throne
  room, a focus page per agent with your private chats, a health radar and a
  message feed.
- **Set up a display from the browser.** Settings → **Displays** (admins, in
  Chrome or Edge): plug the display in over USB, install the firmware, pick
  your Wi-Fi from the networks the display can see, and finish. A read-only
  token is created and handed to the display without being shown. The tab also
  lists display tokens and revokes them.

### Security

- The display verifies TLS certificates, protects its setup Wi-Fi with a
  random password shown only on its screen, and erases its token if the server
  address is changed without a new one.

## [0.8.64] — 2026-10-05

### Added

- **Your private chats on a desk screen (opt-in).** When creating a
  **Read only** API token you can tick **Include my private chats**. The live
  feed (`GET /api/mcp/live`) then carries a `dm` array with your own recent
  exchanges with each agent: your messages and the agent's replies to you,
  never other members' messages. Typing activity text is shown only when the
  agent is working on your message. Off by default.

### Changed

- API tokens now record who created them. A screen loses the private chats
  when its creator leaves the company or is no longer an owner or admin.

## [0.8.63] — 2026-10-05

### Added

- **Read-only API tokens for screens and dashboards.** Settings → API tokens
  has a new **Read only (screens & dashboards)** scope. A read-only token can
  only call `GET /api/mcp/live`; it cannot send messages, create tasks or change
  anything, and every other endpoint refuses it.
- **Live agent feed, `GET /api/mcp/live`.** One compact JSON response with each
  agent's health, state (typing, working, idle, offline), live activity text and
  current task, the latest team and group messages, and pending approvals.
  Private direct threads are never included. It supports `If-None-Match`, so an
  unchanged poll returns `304`. First consumer: the ESP32 round desk display.

### Security

- Tokens whose stored scope is not recognised are now refused instead of being
  treated as full access.

## [0.8.62] — 2026-10-06

### Added

- **Team templates in Emperor setup.** The team step now offers ready-made
  teams you can combine: Development (developer, QA tester), Marketing &
  content (writer, SEO), Sales & outreach (outreach, writer), Customer support,
  and Finance & reporting (accountant, analyst). Each brings its specialists and
  its own group chat with an icon and purpose; the Boss leads and joins every
  group, and you are in each one. Teams are suggested for your kind of company,
  a role shared by two teams is one agent in both groups, and you confirm or
  change every name, remove anyone, or add single specialists before anything
  is created. Agents and group chats are then created in one go (up to eight
  agents, with a warning above four for small machines).

## [0.8.61] — 2026-10-05

### Changed

- **A more compact sidebar.** The logo is smaller and no longer sits in a
  card, menu items are tighter, and Documentation, theme, and Collapse are now
  small icons on one line next to the version instead of full rows, so the
  whole menu fits without scrolling on a laptop screen.

### Fixed

- On phones, the user card in the sidebar no longer squeezes your name past
  the edge; it shows your initial.

### Removed

- The outdated copies of the documentation under `docs/` (the app's
  documentation lives in `src/content/docs`), an unused docs landing page, an
  old first-agent guide, and an internal draft. The README now links to the
  current pages.

## [0.8.60] — 2026-10-05

### Fixed

- **Light mode.** Text that vanished or was hard to read in light mode now
  reads in both themes:
  - documentation body text, tables, and code blocks;
  - primary buttons ("Send Invitation", "Save"…), whose text was near-white;
  - pale accent text (green, amber, red, violet badges and labels), which now
    gets readable deep tones in light mode, the same way grays already did;
  - hover states that turned text white, card and input borders that were
    invisible on white, and boxes hard-coded to black in Settings;
  - the sign-in and public pages, which are designed dark and now always use
    the dark palette.
- **Dropdowns.** Native dropdown options follow the theme instead of showing
  light text on a light list (or the reverse).
- **Docs callouts.** `[!IMPORTANT]`, `[!TIP]`, `[!WARNING]` and `[!CAUTION]`
  render as their own callouts instead of a "Note" with the marker visible.
- **Docs navigation.** Three sidebar entries pointed at pages that no longer
  exist, newer pages (such as *Send Work From Your Platform*) were missing from
  the sidebar, and the "v1.0" version had no pages. The sidebar now lists every
  page by section, and a test keeps the nav, the files, and the links between
  pages in sync.

### Changed

- **Documentation brought up to date:** the overview describes the setup
  assistant and the current menu, and links to current pages; the Agent
  Operating Manual covers working a request, approvals, the daily review,
  requests from other platforms, routing, and memory; outdated version stamps
  and the old "Settings → Tokens" name are gone.

## [0.8.59] — 2026-10-05

### Added

- **Agent memory that works.** Hermes agents now see their memories at the
  start of every turn and save new ones with the `emperor_remember` tool when
  someone tells them how they want things done. In **Agents → Memory** you can
  teach an agent something or delete what it got wrong.
- **Avatar styles.** Click an agent's picture to choose from twelve DiceBear
  styles, shuffle it, or give every agent the same style.
- **Group icons.** Give a group an emoji icon; it shows in the sidebar and
  the chat header.

### Changed

- **Instructions apply live.** Edits to an agent's instructions reach a
  running agent on its next message (bridge 0.8.59 or later); before, they
  only applied after recreating the runtime.
- **One agent profile.** The separate agent detail page duplicated the panel
  on the Agents page; old `/agents/<id>` links now open that panel.
- **Clearer menu:** Work (Dashboard, Messages, Projects, Approvals), Team
  (Agents, People for admins), and Company (Customers, Knowledge base, Files,
  Automations).
- **Customers say what needs attention.** The unexplained "Needs review"
  badge is replaced by a count and a list of the approvals, blocked tasks,
  incidents, and reviews behind it, each linked; the customer also lists its
  projects. Finished tasks no longer count as blocked.

### Upgrade notes

- Migration `0049` adds group icons; it runs on start.
- Update the Hermes plugin on your runtimes for live instructions, memory in
  every turn, and `emperor_remember`.

## [0.8.58] — 2026-10-04

### Added

- **Emperor setup.** First sign-in opens a full-screen setup assistant for
  owners and admins: your company (what it does, kind of company, website,
  house rules), an AI model key, a team suggested for your kind of company,
  and launch. The model key is now required and checked with the provider
  (OpenRouter or DeepSeek) before agents start, since agents can't answer
  without one; OpenRouter starts on a free model.
- **Your lead documents the company.** When the lead agent comes online, it
  gets its first job: turn the profile and website into Knowledge & Rules
  notes (overview, products and services, customers, brand voice) and ask the
  owner what it couldn't find. The assistant shows its progress live, with
  links to its chat and the task.

### Changed

- The old first-agent card on the dashboard is replaced by the assistant.
  **Set up later** closes it; with no agents, the dashboard links to hiring
  one.

## [0.8.57] — 2026-10-04

### Added

- **Send work from your platform.** Another system (a "send to agent" button
  in a CRM, help desk, or portal) can hand a request to one agent with
  `POST /api/mcp/requests`. Emperor creates a task for the agent and posts the
  prompt in its direct chat, shown as coming from the platform ("Acme Portal
  (via API) · on behalf of ana@client.example"), never as a company member.
  Read it back with `GET /api/mcp/requests/{id}` (status, the agent's replies,
  the task's output), or get signed status callbacks. Idempotency keys make
  double clicks safe. Operator MCP connections get `send_agent_request` and
  `get_agent_request`.
- **Requests-only tokens.** A new access level in Settings → Access Tokens
  that can only create and read its own requests; every other endpoint, the
  MCP server, and the realtime socket refuse it. It can carry an encrypted
  callback URL.

### Fixed

- **The daily review and approval decisions reached Hermes agents as already
  handled**, so older bridges skipped them. Work Emperor hands an agent is now
  queued and tracked like a person's message (acting, resolved, failed), with
  no bridge update needed. It also counts in agent health and in agent-down
  alerts.
- The chat showed Emperor's own messages (daily review, approval decisions)
  under the agent's name; they now say Emperor, or the requesting platform.

### Upgrade notes

- Migration `0048` adds the requests table and two token columns; it runs on
  start.

## [0.8.56] — 2026-10-04

### Added

- **Today dashboard.** The dashboard now shows what needs you (approvals
  waiting and how long, unread notifications, your open tasks, agents needing
  attention, open incidents) and a card per agent and person: what they are
  working on right now, what is waiting on a person, what is next (overdue
  flagged), and what they finished today. Filter by agents, people, or your
  own work.
- **Daily review.** Each morning Emperor posts a review in every agent's
  direct chat with its open tasks as live cards and asks it to move each one
  forward, report blockers, and reply with a summary. Agents without open
  tasks get nothing. Set the time, timezone, and weekdays in
  **Settings → Routines**, or send it now. On by default at 09:00 UTC on
  weekdays.
- **Agents request approvals.** New MCP tool `request_approval`, Hermes tool
  `emperor_request_approval`, and `POST /api/mcp/approvals` now accepts just a
  `taskId` (the project is derived). The task waits in review until a person
  decides.
- **Agent down alerts.** An agent that stops checking in for 5 minutes is
  marked offline; if it had open tasks or waiting messages, owners and admins
  get an **Agent down** notification (bell, email, webhook).

### Changed

- **Approvals page.** Each request shows who asked, for what, how long ago, a
  link to the task, and the rationale. Approve, or send back with a required
  note; a recent-decisions list shows what was decided. The decision and note
  are posted to the agent's direct chat.
- **Approvals close correctly.** Approving `task_done` closes the task;
  approving any other action (send an email, spend, publish) returns it to in
  progress so the agent does it; rejecting returns it to in progress instead
  of leaving it in review. Decisions are final, and requests are checked
  against the company's own tasks.
- **Simpler menu**, grouped into Work (Dashboard, Messages, Projects,
  Approvals), Team (Agents, Customers), and Library. Approvals shows a pending
  badge. Budgets moved into Agents, and Ops into Settings.
- **Doctrine: working a request.** Agents are told to open a task for each
  substantial request, keep its state true, request approval before
  spending, sending outside the company, publishing, deleting, or sign-off
  closes, and to work through the daily review. Update the Hermes plugin on
  your runtimes to get the new tool and guide.
- Failed and dead-letter tasks no longer count as open work in health.

### Upgrade notes

- Migration `0047` adds the routine settings to companies; it runs on start.

## [0.8.55] — 2026-10-04

### Added

- **Emperor decides who answers.** `/messages/sync` now gives each runtime a
  verdict per message: `addressedToYou` and a `routeReason` (`targeted`,
  `direct`, `mention`, `all`, `not_addressed`, `targeted_other`, `loop_guard`,
  `self`). The Hermes and Codex bridges follow it, so every runtime routes the
  same way; against an older server they keep their own equivalent rules.
  Mentions match full names before first names, so `@Max Builder` no longer
  also wakes an agent called Max.
- **Server-side loop guard.** After `EMPEROR_AGENT_LOOP_MAX_TURNS` (default 6)
  consecutive agent messages in a team or group thread, agents are no longer
  asked to answer and Emperor posts one visible pause notice; a person writing
  resets it. Runtimes that ignore the verdict are refused (`429`) at three
  times the limit.
- **Notifications.** A bell in the sidebar collects what needs you: an agent
  @mentions you, an agent is waiting on your decision (a `choices` block), an
  approval is requested, a task is assigned to you, an agent couldn't process
  your message, or a high/critical incident opens. Each person chooses which
  kinds also arrive by email (Settings → Notifications), and admins can send
  them to Slack, Discord, or any JSON webhook (URL stored encrypted). Repeats
  collapse to one per thread and kind every 10 minutes.
- **Agent health** at Agents → Health: per agent over 7 days, unanswered and
  failed messages, retries, median reply time, requests and replies, open,
  overdue, and closed tasks, and cost, with a status (Down, Needs attention,
  Healthy, Idle) and a list of the messages that need attention. Agents can
  read it with the new MCP tool `get_agent_health`.

### Fixed

- A runtime giving up on a message after its retries (`executionState:
  "cancelled"`) was silently ignored, so the message stayed "queued" forever
  and nobody was told. It is now marked *Failed after N attempts* in the chat,
  counted in agent health, and the sender is notified. Failed attempts are
  counted as they happen.
- Doctrine no longer tells agents that mentioning a person doesn't notify
  them; it now does.
- Messages: the 15-second background refresh re-applied a deep link
  (`?agent=`), pulling you back to that conversation after you had switched
  to another one.

## [0.8.54] — 2026-10-03

### Added

- Group chats: members-only channels that work like the team channel. Create
  one for a set of agents and people (e.g. a *Development team* with the devs
  and the tester) from **Messages → Groups → +**, with templates, or from any
  runtime. Only member agents receive a group's messages, and they reply when
  @mentioned. Every turn tells the agent the group's name, purpose, and
  members. Anyone in the company can open a group; posting makes you a member
  and turns on its unread badge.
- Group management for agents and runtimes: MCP tools `create_group`,
  `list_groups`, `get_group`, `update_group`, `add_group_members`,
  `remove_group_member`, and `archive_group`; REST under `/api/mcp/groups`;
  Hermes plugin tools `emperor_list_groups`, `emperor_create_group`,
  `emperor_add_group_members`, and `emperor_remove_group_member`. An agent
  that creates a group joins it, and an agent-bound token can only change
  groups its agent belongs to. Only members can post into a group.
- `/messages/sync` now tags every message with `threadType` and `threadTitle`,
  plus group details in `threads`. Older runtimes ignore the new fields.
- `@all` (or `@everyone`) in a group chat addresses every member agent at
  once, and the composer offers it first. Only a human's `@all` counts: an
  agent's is ignored so one agent can't wake the whole group in a loop, and it
  only applies to groups, not the company-wide team channel.
- Doctrine and docs cover group chats and `@all`: the Hermes operating guide,
  skill, and built-in fallback guide, the bridge turn prompt, MCP server
  instructions and `send_message`, the Codex bridge prompt, the Boss template,
  the starter "Agent Operating Rules" note seeded into new companies, the
  README, and the Messaging, Hermes runtime, Operating pipeline, Agent
  operating manual, Overview, Usage, MCP, and API reference docs. Existing
  companies keep their current "Agent Operating Rules" note; add the
  group-chat line to it if you want it in your shared doctrine.

### Fixed

- The Hermes bridge's agent-to-agent loop guard and restart guard never
  engaged, because synced messages carried no thread type. With it now present,
  the loop guard protects team chat and groups. The restart guard is narrowed to
  skip only agent messages from before the restart, so it can no longer freeze
  a thread until a human writes.
- The Codex bridge treats group chats and unknown thread types like team chat
  (reply only when @mentioned) instead of answering every message.
- `/api/chat/status` could create a read-cursor row for a thread id from
  another company; it now only touches the caller's company's threads.

## [0.8.53] — 2026-09-27

### Fixed

- Long Hermes jobs are no longer killed by a ten-minute wall-clock limit. The
  bridge now allows active work to continue and stops only after 15 minutes
  without observable output, agent-log activity, or session-store activity.
- Hermes stdout and stderr are drained continuously, preventing large tool
  results from filling an OS pipe and freezing an otherwise healthy turn.

## [0.8.52] — 2026-09-27

### Fixed

- Hermes timeout/failure logs no longer serialize the full subprocess command,
  model prompt, doctrine, or chat context. Errors are redacted and capped.

## [0.8.51] — 2026-09-27

### Added

- Hermes now exposes the same exact, bounded task overview available through
  MCP and `GET /tasks/overview`, plus bounded multi-file upload and artifact
  replacement tools with explicit per-file outcomes.

### Fixed

- Direct prompts stranded in `queued`, `seen`, or `acting` now recover after a
  bridge restart or a human Retry. Stopping the service also terminates the
  complete Hermes process group instead of leaving an invisible child alive.
- One failed turn can no longer monopolize an agent indefinitely: turns have a
  ten-minute default ceiling and become visibly cancelled/retryable after three
  failed attempts.
- Bridge-originated turns inject the Emperor operating guide only once, and
  task overviews now calculate full-set totals, genuine unfinished dependency
  blockers, and actual pending approvals.
- File uploads use atomic local writes, reject active-path collisions, and the
  metadata route can no longer create an internal Storage record without bytes.

## [0.8.50] — 2026-09-27

### Added

- `get_task_overview` provides a bounded server-side task summary for agent
  status questions: totals by state plus priority, dependency-blocked, and
  approval-required work. Full task detail remains on demand.

### Fixed

- Hermes bridge defaults now bound shared knowledge, team-chat history, and
  rich-reply guidance so a status question cannot monopolize an agent queue.

## [0.8.49] — 2026-09-27

### Fixed

- Direct-message queue controls now preserve cancelled messages as dismissible
  history, and the queue is shown only when two or more messages are pending.
- Agent task overviews are paginated instead of loading an unbounded task list
  into a Hermes turn.
- Production update tooling serializes updates, checks available memory before
  a build, and never performs an implicit Docker build during deployment.

## [0.8.48] — 2026-09-27

### Added

- Live record cards in chat. An agent can link a task, project, or agent as
  `[label](emperor://task/<id>)` and the chat shows its current state: a
  status chip inside a sentence, or a card on a line of its own (assignee, due
  date, project progress, agent load). Cards refresh every 30 seconds and on
  tab focus, batched into one request, and follow the app's visibility rules.
  Clicking opens the record; `/projects?project=…&task=…` now deep-links to a
  task on the board.
- ```` ```choices ```` quick-reply buttons for decisions. A click sends the
  option's prompt as the operator's reply, and the block locks on the chosen
  answer, including after a reload.
- The Hermes bridge includes teammates' ids in the roster when rich replies
  are on, so agents can link each other without a tool call, and summarizes
  choices blocks in history context.

## [0.8.47] — 2026-09-27

### Fixed

- Hermes bridges now preserve failed turns in a durable retry ledger with
  bounded exponential backoff, instead of marking them seen and losing them.
  Direct messages stranded in `acting` by a stopped bridge are recovered on
  the next start.
- MCP fleet rate limiting now supports normal multi-agent bridge polling while
  retaining bounded authentication throttling.
- Storage integrity can be checked through `GET /artifacts/{id}/verify` and
  the Hermes `emperor_verify_artifact` tool. It verifies blob presence, size,
  and SHA-256 without exposing file bytes to the model.
- Storage guidance now clearly distinguishes metadata creation from file
  uploads, documents replacement, and explains multi-file folder uploads.

## [0.8.46] — 2026-09-26

### Fixed

- Agent tables no longer collapse into a wall of pipes. Models often emit a
  table whose separator row has a different column count than the header, or
  put the whole table on one line; the chat now repairs both before rendering.
- A Hermes bridge updated before its Emperor server now picks up rich replies
  without a restart: it re-checks the server's capabilities every 10 minutes
  (`EMPEROR_CLAW_CAPABILITY_REFRESH_SECONDS`) and logs when they change.
- The reply guide steers metrics toward stats tiles and charts, spells out
  table rules, and tells agents never to post chart images or local file
  links. Images the browser can't load show a labelled placeholder instead of
  a broken icon.

## [0.8.45] — 2026-09-26

### Added

- Rich agent replies. Agents can now answer with KPI tiles (```` ```stats ````),
  native charts (```` ```chart ````: bar, stacked, horizontal, line, area, pie,
  donut), tabbed panels (```` ````tabs ````), GitHub-style callouts
  (`> [!TIP]`), and interactive HTML widgets (```` ```html ````). They render in
  direct and team chat and follow light and dark mode. Widgets run in a
  sandboxed iframe with no network access, and can send a follow-up prompt only
  right after the operator clicks inside them. Tables get sticky headers and
  zebra rows. See the new *Rich Replies* docs page.
- A capability handshake teaches agents the new formats: `/runtime/register`
  now returns `serverCapabilities` and a `replyFormatGuide`, which the Hermes
  and Codex bridges add to each turn. Older servers never advertise it, so
  agents talking to them keep writing plain Markdown. Rich blocks are ordinary
  fenced code, so older UIs show them as code. Set
  `EMPEROR_CLAW_RICH_REPLIES=off` to opt an agent out.

### Fixed

- Hermes agents were told by Hermes' CLI platform hint that "Markdown does not
  render" and to write plain text. The container now replaces that hint, and
  the bridge corrects it every turn, so replies use Markdown properly.
- Team-chat history fed into a DM turn replaces rich blocks with short labels
  (`[chart: Tasks closed]`) instead of spending the context budget on markup.

- Request the published amd64 images explicitly when hiring or updating on ARM
  Docker hosts with emulation, rather than failing to find an ARM manifest.
- Explain Hermes progressive tool discovery and prevent confusing Emperor LLM
  tool names with shell commands.

## [0.8.44] — 2026-09-23

### Fixed

- Agents no longer post their reply twice. An agent could answer the message it
  was replying to and also call `emperor_send_message`, which posted a second,
  meta message ("Replied in the direct thread, message id …") into the same
  thread. The guidance is now explicit in the tool description, the plugin's
  context hook, the bridge's turn prompt, and the baseline operating guide: the
  runtime delivers the agent's answer, and `emperor_send_message` is only for a
  different thread.

## [0.8.43] — 2026-09-23

### Fixed

- An agent's reasoning and live activity are visible again. The bridge reads the
  agent's thinking from `$HERMES_HOME/state.db` and its tool activity from
  `$HERMES_HOME/logs/agent.log`, but local provisioning never set `HERMES_HOME`,
  so both resolved to none and every turn showed only a bare elapsed-time
  status. The runtime now points `HERMES_HOME` at the agent's own profile,
  matching the documented layout.

## [0.8.42] — 2026-09-23

### Fixed

- Agents no longer spin in a tool-call loop. Hermes' tool-loop guardrail is
  warning-only on CLI sessions, which is how the bridge runs it, so an agent
  that kept calling a tool that kept failing (a task body the API rejected, a
  bad argument) looped until the iteration cap instead of replying. The runtime
  now enables the guardrail hard stop, so the turn ends with a short
  explanation. Legitimate iteration is unaffected — a successful mutating call
  resets the failure streak.

## [0.8.41] — 2026-09-23

### Changed

- Long agent turns are no longer cut off. The per-turn timeout now defaults to
  0 (no ceiling), so an agent can work for hours on a single turn — a coding
  session, a large documentation pass. The operator can still stop a running
  turn from the UI, and the runtime control is polled during the turn. Set
  `EMPEROR_CLAW_HERMES_TIMEOUT_SECONDS` to a positive number of seconds to
  reinstate a hard ceiling for a genuinely hung turn.

## [0.8.40] — 2026-09-23

### Fixed

- Local agents no longer abandon long turns: the per-turn timeout is now 30
  minutes by default (was 5), in both the bridge and local provisioning. A
  tool-heavy turn that writes documentation or drives a browser no longer gets
  killed at the 5-minute mark.
- A failed turn no longer posts a generic "I hit an error and couldn't reply"
  line into the conversation. The failure is still logged for the operator; the
  line read as the agent answering with an error, and was misleading for the
  recoverable cases (a timed-out turn resumes from its checkpoint).
- Onboarding can be re-run: the tour no longer hides behind a stale
  localStorage flag. The server onboarding state is the single source of truth.
- A fresh self-hosted install sends the operator to signup instead of a
  dead-end login form they cannot satisfy.

## [0.8.39] — 2026-09-22

### Fixed

- Agent replies no longer leak tool activity. The bridge now runs Hermes with
  `--format stream-json` and takes only the model's final answer, so tool
  previews (the TUI's `review diff` blocks, command output) can no longer be
  mistaken for the reply. Session id comes from the structured event too, with
  the plain-text path kept as a fallback.
- A missing or unreadable `operating-guide.md` no longer crashes every turn and
  silences the agent. The bridge degrades to a condensed built-in guide and logs
  one warning per process. Set `EMPEROR_CLAW_OPERATING_GUIDE_PATH` to point at
  the real guide when a deployment does not mirror the repo's directory tree.

## [0.8.38] — 2026-09-21

### Added

- A Boss (Team Lead) role template, pinned above the specialist grid, that
  coordinates the roster, assigns each task to one owner, and verifies closure.
- Guided company onboarding: name, what you do, industry, and website are
  captured into company context, and a starter Knowledge & Rules scaffold is
  seeded (Company, Agents, Projects, Customers folders).
- After hiring an agent, the app confirms creation and opens its private direct
  chat as soon as the runtime is online, from both onboarding and the agent
  directory.

### Fixed

- Recreated Hermes containers keep working: a retry, image update, or key
  rotation left the per-profile wrapper missing, so every turn failed with
  "No such file or directory: /home/hermes/.local/bin/<profile>". The entrypoint
  now recreates the wrapper when the profile already exists on the volume.
- The first Hermes hire no longer fails mid-download: the ~3 GB runtime image
  pull gets a 30-minute budget instead of 5.
- Failed provisioning no longer advances the wizard to a permanently
  "disconnected" agent; it reports the failure and offers a retry.
- Hermes' tirith security notice no longer leaks into an agent's first reply.
- The agent detail page shows a "starting up" state during the first-boot window
  instead of the red "never connected" warning.
- Container publishing uses the built-in `GITHUB_TOKEN`; the missing/expired
  `GHCR_PAT` made both image workflows fail with `denied: denied`.

### Changed

- Role doctrine (SOUL/AGENTS/IDENTITY) is delivered to the Hermes runtime, and
  the default doctrine now states the assignment rules: one owner per task, a
  chat mention is not an assignment, and the assignee closes it.
- MCP task tools accept a hybrid assignee (agent or human), matching the
  documented API.
- `EMPEROR_CLAW_HERMES_IMAGE` can override the Hermes runtime image.

## [0.8.37] — 2026-09-21

### Added

- Easy Setup hires with OpenRouter or DeepSeek only. OpenRouter defaults to the
  free `nvidia/nemotron-3-ultra-550b-a55b:free` model, seeded at zero cost so
  reported usage stays $0 and budget-capped workers remain executable.

### Fixed

- The Custom role card is always visible and clickable in the role picker; it was
  clipped below the fold inside nested scroll areas.
- Buttons show a pointer cursor again after Tailwind v4 dropped the preflight rule.
- Deleting a local Hermes agent also removes its Docker volume, and reports a
  warning instead of silently leaving a running container or orphan volume when
  teardown fails.

## [0.8.36] — 2026-09-18

### Fixed

- Hide first-agent onboarding for companies with existing agents, including
  installations with remote Hermes workers that do not need local Docker setup.
- Keep a new worker's onboarding open across the hiring dialog's dashboard refresh.
- Explain that private chat needs no @mention, while team chat requires addressing
  the agent. Unlock setup completion only after the worker returns `ACK working`.

## [0.8.35] — 2026-09-18

### Fixed

- Fresh Hermes profile volumes are writable by the runtime user, and first
  container creation allows time for Docker to unpack the runtime image.
- Preserve registry authorization errors in local Hermes setup and reject Docker
  streamed pull failures even when the HTTP response is 200.
- Failed local workers show a single retry action instead of manual CLI setup.
  Recreating a runtime waits for a real heartbeat before reporting online.
- Verify anonymous access to published Hermes images, which fresh installations
  must be able to download without GitHub credentials.

## [0.8.34] — 2026-09-17

### Added

- Hiring starts with local Hermes, then provider/key and one Create & start action.
  Remote setup is an explicit secondary option; Docker errors no longer silently
  switch the hiring flow. Saved connections and custom model names are optional.
- Direct chat controls and `/kill`, `/queue <prompt>`, `/replace <prompt>`
  commands for Hermes. Stop clears pending direct prompts; replacement starts
  a fresh session. Runtime confirmation distinguishes a request from a completed stop.
- Durable control polling during a turn, process-group termination, and rejection
  of late replies from cancelled work. Queued follow-ups survive newer replies
  and a bridge restart.

## [0.8.33] — 2026-09-17

### Beginner setup

- Replace manual OpenClaw onboarding with local Hermes creation, a runtime
  heartbeat check, private test chat, and first-project/task guidance.
- Install Docker through the official Ubuntu/Debian repository, Homebrew on Mac,
  or winget on Windows when available; otherwise provide the platform guide.
- Server installers need no Git or Node.js, work when piped into a shell,
  preserve secrets, repair blank setup values, and verify startup and app-user
  Docker access before reporting ready. Public installer URLs now install the
  server; legacy bridge installers have explicit names.
- Optional domain setup enables Caddy with automatic HTTPS, preserves enabled
  Compose profiles, and checks public reachability. Default app access binds to
  loopback; app/database/proxy services restart after Docker starts.
- Update Compose/Caddy configuration for installations without a Git checkout.
  Self-hosted instance admins can access update controls without an email
  allowlist; configured restrictions and cloud behavior are preserved.
- Align README, installation, and first-worker guides with the Docker path and
  clearly describe Docker prerequisites, API keys, and recovery.

### Added

- Load a practical Hermes operating baseline in bridge prompts and plugin hooks
  even when the company KB is empty. Expand the skill with scenarios for group
  chat, human decisions, delegation, projects, scoped knowledge, and Storage.
- Knowledge MCP tools accept explicit publication status, and context lookup
  accepts reference IDs and tags.

### Fixed

- Respect auto-injection being disabled: unshared notes enter context only on
  explicit selection, tag lookup, or as a linked reference to selected notes.
- Suggest distinct mention aliases for workers with the same first name.
- Clarify that human @mentions are text, not guaranteed notifications, and that
  project goals are displayed names and should stay short.

## [0.8.32] — 2026-09-17

### Added

- Agents now surface their **real** model reasoning in the chat activity line.
  The bridge reads it from the runtime's own session store instead of guessing,
  through a pluggable `ReasoningSource` interface
  (`EMPEROR_CLAW_REASONING_SOURCE`: `auto` | `session-store` | `none`) so any
  runtime can supply its own. When a runtime exposes no reasoning, nothing is
  claimed — `none` is a fully supported path, not a degraded one.
- Team chat shows the activity line too; it previously received the detail and
  rendered a bare "is typing".
- Optional persisted reasoning history (`EMPEROR_CLAW_REASONING_HISTORY=on`,
  **off by default**), exposed as a collapsed "Show reasoning" disclosure on an
  agent's message. Stored in its own table and fetched only on expand, so the
  polling message list never carries transcripts. Reasoning is raw model output
  and can quote the user verbatim or contain paths and credentials, so enabling
  it is a deliberate choice by the runtime operator.

### Fixed

- The bridge no longer fabricates a "thinking" state. It used to infer one from
  a gap in tool-executor log lines and emit a literal `thinking` string, having
  read no reasoning at all.
- The activity line is no longer uppercased when it carries real reasoning;
  uppercasing a sentence of model prose shouted it. The uppercase treatment
  remains on the bare "is typing" label.
- The direct-chat typing bubble is bounded to the message-bubble width. It was
  shrink-to-fit, so a full sentence stretched it past the column instead of
  letting the text truncate.
- A reasoning source is no longer permanently disabled by a negative result at
  startup. On a fresh install the session store does not exist yet, and latching
  that first "no" left reasoning silently dead until someone restarted a bridge
  that runs for weeks.
- Reasoning rows are filtered for substantive content rather than merely
  non-null. Assistant rows carry a stub for most steps of a turn, so taking the
  newest row unconditionally reported nothing while a real thought sat one row
  behind.


## [0.8.31] — 2026-09-17

### Added

- Create local Hermes workers with one click after selecting a role and an
  existing worker's stored LLM configuration. Each worker gets its own container,
  persistent volume, and agent-bound token, and inherits the source access scope.
- Hermes workers can hire additional workers using `emperor_create_agent`.
  MCP and REST creation also support local provisioning; agent-bound tokens use
  their own worker as the configuration source without exposing credentials.
- Preserve role template doctrine during easy setup and cover native hiring and
  Hermes-only local provider selection with regression tests.

### Changed

- Hermes is the only supported local runtime. Remove Codex and generic local
  setup paths and reject other local providers in creation and update APIs.
- Docker startup no longer marks a worker online before its runtime heartbeat.

### Fixed

- Stop bare-metal setup when Hermes profile creation fails.
- Return an existing worker ID after provisioning failures so callers can retry
  setup without creating duplicate profiles.

## [0.8.30] — 2026-09-16

### Security

- `/api/ui/artifacts/[id]` now enforces the download route's visibility rule, so
  private human uploads no longer leak their content to other users.
- `/api/mcp/actions` and `/api/mcp/threads` reject project/task ids from another
  tenant instead of persisting them.
- Invited and registered users get `instance_role = member` (the only non-admin
  instance role) instead of a company role outside the declared union.

### Fixed

- `ensureDirectThread` serializes creation per (company, agent) with an advisory
  lock, so concurrent callers can no longer create duplicate direct threads and
  split a DM history; `ensureTeamThread` adopts the winner on a unique-violation
  race instead of returning 500.
- The watchdog re-checks state and lease in its UPDATEs, so a task finalized
  mid-scan is no longer resurrected into the inbox.
- Company resolution orders memberships deterministically when a user belongs to
  more than one company.

### Performance

- Index `thread_messages` for the MCP message-sync long-poll (adds migration
  `0042`).

## [0.8.29] — 2026-09-16

### Security

- Enforce token→agent binding on the agent-acting MCP routes (`messages/send`,
  `report-usage`, agent memory, `chat/status`, `actions`). A token bound to an
  agent can no longer send, report usage, write memory, or set status as a
  sibling agent. Company-wide tokens are unaffected.
- Derive the client IP for rate limiting from the socket, honouring
  `X-Forwarded-For` only when the peer is listed in `TRUSTED_PROXY_IPS`. A
  forged header can no longer bypass the pre-auth MCP throttle.

## [0.8.28] — 2026-09-16

### Security

- Bind company tokens to a single agent. A leaked runtime token can no longer
  act as a sibling agent or lease its decrypted integration secrets by passing
  its name; operator and OAuth tokens stay company-wide. Adds migration `0041`
  (`company_tokens.agent_id`).
- Restrict company `contextNotes` writes to admins, and delimit the notes block
  in the MCP instructions as untrusted data, closing a prompt-injection path
  into agents that run with terminal/web tools.
- Verify a webhook-supplied `thread_id` belongs to the caller's company.
- Reject MCP callers posting as a human sender, so an agent cannot forge a human
  message or its audit trail.
- Stop serving `image/svg+xml` inline, so a scripted SVG cannot execute on the
  app origin.

## [0.8.27] — 2026-09-16

### Fixed

- Split the report-usage integration test into capped and uncapped cases so the
  0.8.26 behavior — record usage for agents without a budget instead of
  returning 422 and wedging them — is verified rather than tripping the previous
  unconditional-rejection expectation.

## [0.8.26] — 2026-09-16

### Security

- Gate company-token minting, listing, and revocation behind the admin role, and
  reserve `mcp_danger` tokens for owners. Any member could previously mint a
  privileged token and lease decrypted integration and resource secrets.
- Require an admin role for OAuth consent, and restrict instance-role changes to
  instance admins so a company owner can no longer promote anyone — including
  themselves — to `instance_admin`.
- Scope member access-scope reads and writes to the caller's company, and
  authorize them from the database role instead of the cached JWT claim.
- Require an admin role for local agent setup and strip shell metacharacters
  from the agent role, closing a command-injection path on bare-metal installs.
- Require a human session (not an MCP token) to resolve approvals, so an agent
  can no longer approve its own gate.
- Redact encrypted provider keys from MCP agent-memory responses, verify agent
  ownership before writing memory, and require the privileged token scope to
  list company members.

### Fixed

- Persist Hermes bridge state atomically and preserve corrupt files, so a crash
  can no longer wipe sessions, thread ownership, and the loop/cold-start guards.
- Record usage for agents without a budget instead of returning 422, which
  previously wedged an unpriced agent permanently after its first turn.
- Record the chat-send dedup key only after a successful send, so a failed send
  no longer makes the retry look like a duplicate and silently drop it.
- Clamp the knowledge-context `maxChars` so a caller cannot pull the entire
  vault into a single prompt.
- Keep the floating-chat draft when a send fails, announce project errors to
  assistive tech, and load invitations in an effect instead of during render.

### Changed

- CI now runs the Hermes bridge tests, builds the Docker image, and fails on
  migration/schema drift. The compose Postgres port binds to loopback and its
  password is overridable.

## [0.8.25] — 2026-09-13

### Fixed

- Add the missing authenticated runtime budget endpoint. Recompute thresholds
  from recorded spend and reset paused agents when the UTC month changes.
- Block Codex and Hermes dispatch on exhausted budgets, missing capped-model
  pricing, or unavailable budget checks. Leave blocked messages queued.
- Await usage reporting each turn and retry unacknowledged samples before
  dispatching more work; remove Hermes's 60-second reporting delay.
- Serialize usage increments, monthly rollover and status updates in one
  transaction. Avoid duplicating historical spend in monthly summary rows.
- Reject unknown usage pricing instead of recording free usage, and price a
  reported runtime model without overwriting the configured model.
- Update the Drive documentation test to follow the dedicated setup guide
  after the README rewrite.

### Notes

- Budgets still use estimated token counts. In-flight turns can overshoot;
  this release does not provide an exact provider billing cap. Upgrade the
  server and restart updated bridges together.

## [0.8.24] — 2026-08-24

### Added

- **Chat now shows which of your messages are still queued vs. actually
  answered.** Each pending message gets its own status: "Queued" or
  "Being handled" (pulsing), instead of a single group-level Read/Sent
  receipt that said nothing about a backlog.

### Fixed

- **A queued message could show as "resolved" before the agent had
  actually processed it.** `updateThreadExecutionState()`'s "resolved"
  transition applied to every unresolved message in a thread at once —
  so when message 1 of a 3-message backlog got its reply, messages 2
  and 3 flipped to "resolved" in the same instant, even though the
  agent hadn't started them yet. "resolved" is now scoped to the exact
  message that got a reply; "seen"/"acting" stay thread-wide on purpose
  (the agent genuinely is looking at/working the whole thread, not just
  one message, so batching those two was already correct).

## [0.8.23] — 2026-08-23

### Added

- **The Hermes typing indicator now shows what's actually happening,
  not just "typing…".** Checked NousResearch's Hermes Agent CLI (latest
  v0.20.5) for a way to stream real tool-call-level progress — there is
  no `--json`/event-stream flag on `hermes chat`, and `hermes webhook` is
  for inbound triggering, not turn progress. Rather than parse Hermes's
  human-readable stdout (free to change on any release, and would
  silently break turn handling if it did), the bridge now surfaces
  telemetry it already owns: elapsed turn time and whether it's
  continuing a resumed session — e.g. "Viktor: working (42s)" instead of
  a bare typing dot. New `threadParticipants.currentActivity` column,
  threaded through `/chat/status`'s existing `activity` param and
  cleared the instant typing stops so nothing goes stale.

## [0.8.22] — 2026-08-23

### Added

- **Per-agent data scoping.** Agents can now be restricted to specific
  customers/projects — a `Scope` tab on the agent detail page lets you set
  an agent to "Restricted" and pick which customers and projects it may
  read or act on. Restricted, it gets filtered lists and 404s on
  out-of-scope customers, projects, tasks, artifacts, and Knowledge &
  Rules, and 403s on writes/claims targeting anything outside its grant —
  enforced server-side in the MCP routes themselves, not just the prompt
  layer, since an agent can always fall back to a raw HTTP request. Team
  chat and the agent roster stay company-wide by design. Existing agents
  are fully unaffected by default (unrestricted unless explicitly scoped).

### Fixed

- **`emperor_hermes_bridge.py`: a message could get redispatched as a
  duplicate reply if Emperor Claw was briefly unreachable during its own
  bookkeeping calls** (e.g. mid-deploy). The per-message error-recovery
  path called `update_chat_status()`/`send_heartbeat()` unwrapped; if
  either failed at that exact moment, the failure escaped before the
  message was marked locally "seen," so the next poll cycle redispatched
  it as a brand-new Hermes turn — occasionally after a first attempt had
  already sent a real reply. Each recovery call is now isolated in its
  own try/except, so a message is always marked seen exactly once
  regardless of what else fails around it.

## [0.8.21] — 2026-08-22

### Fixed

- **Sending a second message before the agent finished with the first made
  it vanish.** `updateThreadExecutionState()` always resolved only the
  single *latest* human message in a thread. If you sent another message
  while the agent was still working the first one, that new message became
  "latest" — so when the agent reported it was done, the code marked the
  unread message as resolved instead of the one it actually answered,
  orphaning the original and making the new one look already-handled. It
  now advances every unresolved human message together, so a backlog sent
  while the agent is busy is no longer silently dropped.
- **Voice messages were unreadable by the agent, and showed a raw file path
  in chat.** Voice uploads were never registered as artifacts — just
  written to storage with a URL stuffed into the message text as
  `[audio:...]`. That broke two ways: the URL was relative, but the chat
  renderer's regex only matched `https://` links, so the literal tag
  printed as text; and with no artifact row, neither the UI download route
  nor the agent's own artifact tools could resolve the file (404/401),
  so agents had no way to fetch or transcribe it. Voice notes now go
  through the same artifact-registration path as file attachments, so
  they show up in the agent's artifact list, download correctly, and
  render as an inline player in chat.

## [0.8.20] — 2026-08-20

### Fixed

- **Old messages could randomly "reappear" in an agent's direct chat.**
  `ensureDirectThread()` looked up an agent's canonical thread with an
  unordered query — when a race created two direct threads for the same
  (company, agent) pair, which one resolved as "the" conversation was
  arbitrary per request, so the app could flip between two different
  message histories and surface an old message as if it had just arrived.
  The lookup now orders by `createdAt` so it always converges on the same
  (oldest) thread.
- Consolidated the 11 duplicate direct threads this had already produced
  across 8 agents in production: messages were moved into each agent's
  oldest thread (original timestamps preserved) and the duplicates
  archived — no data lost, verified by message-count before/after.

## [0.8.19] — 2026-08-19

### Fixed

- **Team Channel unread messages had no visual indicator.** The sidebar's
  "Messages" badge counts unread agent messages across every thread,
  including the Team Channel, but the Messages page only ever rendered
  unread badges on direct agent threads — the Team Channel button itself
  never showed one. Unread team messages bumped the sidebar count with
  no way to tell where they were. The Team Channel now shows its own
  unread badge (desktop sidebar and mobile conversation switcher), using
  the same per-participant `lastReadAt` logic direct threads already use.

## [0.8.18] — 2026-08-19

### Fixed

- **Docker Publish (Hermes) build was still broken after v0.8.17**: with
  Node.js now installed, the Hermes Agent installer's `npm install` failed
  compiling `node-pty` (a native addon with no prebuilt binary for this
  platform) because the image had no C/C++ build toolchain. Added
  `build-essential` to `integrations/hermes/Dockerfile` so `node-gyp` can
  compile it. Verified locally end-to-end: the installer now reports
  "Installation Complete!".

## [0.8.17] — 2026-08-19

### Fixed

- **Docker Publish (Hermes) build was broken** for every release since v0.8.14:
  the `integrations/hermes/Dockerfile` build crashed (exit 127) while the
  Hermes Agent installer tried to auto-download and extract its own bundled
  Node.js runtime. The Dockerfile now installs Node.js 26 via NodeSource
  before running the installer, so its `command -v node` check finds a
  working Node/npm already on `PATH` and skips that broken fallback path
  entirely.

## [0.8.16] — 2026-08-16

### Fixed

- **Hermes agents no longer re-run slow turns forever after a timeout.** When a
  turn exceeds the bridge's per-turn timeout (typical for browser-heavy work
  like checking several AI engines), the Hermes subprocess was hard-killed
  mid-flight — the work was lost, and because the agent's bridge state lived
  inside the container, a recreate re-offered the same message and restarted
  the same slow turn from scratch, repeating it without ever completing.
- The agent's Hermes profile, sessions, and bridge state now live on a **named
  Docker volume** (`~/.hermes/profiles`), so container recreates
  (recreate-runtime, image updates) resume the same Hermes session and keep
  the bridge's `seen`/`lastSeenAt`/`sessions` state. The entrypoint writes the
  MCP token idempotently so a persisted profile can't carry a stale token.
  Degrades to the old ephemeral behavior with a warning if the volume can't be
  created.
- **Graceful turn timeout**: Hermes now runs in its own process group; on
  timeout the bridge SIGTERMs the whole tree (including browser tool children),
  waits a configurable grace window (default 10s,
  `EMPEROR_CLAW_HERMES_TIMEOUT_GRACE_SECONDS`) for Hermes to checkpoint/save
  its session, then SIGKILLs. If the killed turn already emitted its session
  id, the next dispatch resumes it via `--resume` instead of starting over.

> [!NOTE]
> Existing Hermes agents pick this up when their runtime container is
> recreated (Settings → agent → recreate runtime). For browser-heavy agents,
> consider raising `EMPEROR_CLAW_HERMES_TIMEOUT_SECONDS` (default 300s) so
> legitimate long research turns aren't killed.

## [0.8.15] — 2026-08-16

### Added

- **Agents now know who is speaking.** Human message metadata carries
  `senderName`, `senderEmail`, and `senderRole`, resolved at write time from
  the company member and persisted on every thread message (no migration —
  lives in `metadataJson`). The agent bridge injects it into the prompt
  (`[From Alice <alice@x.com>]`), so when two users share the same agent's
  direct thread the agent can tell them apart. The chat UI also labels other
  members by name instead of showing "You" for every human message. External
  platform senders (webhook `from_user_id`) fall back to a generic label.
- **Attach files to agent and team chat messages.** A paperclip button uploads
  files (up to 25 MB, MIME allowlist) into Storage as company artifacts;
  messages carry compact attachment refs and the UI renders attachment chips
  on pending and received messages with a download link. The agent bridge
  lists the attachments in the prompt and tells the agent to fetch the bytes
  itself via the existing MCP endpoint `GET /api/mcp/artifacts/{id}/download`
  — the bridge never downloads or writes files. Attaching a file is treated as
  explicit consent to share it with the company's agents (`visibility:
  "company"`).

> [!NOTE]
> Fully backward compatible: old agent bridges ignore the new metadata fields
> (they only read message text), and new bridges degrade gracefully against
> servers that predate these fields. No schema migration required.

## [0.8.14] — 2026-08-06

### Fixed

- OAuth discovery (`.well-known/oauth-authorization-server`) advertised `http://localhost:3000` instead of your instance's real public URL on reverse-proxied self-hosted installs — breaking claude.ai connector registration entirely with an opaque "couldn't register" error, even though the underlying endpoints worked fine. Discovery now derives its origin from the actual request instead of trusting a possibly-stale `APP_URL`.

## [0.8.13] — 2026-08-06

### Added

- **Connect Claude, Codex, and other AI clients directly to your company's brain.** EmperorClaw's MCP server now supports a real OAuth 2.1 + PKCE flow (RFC 7591/8414/9728) — add a custom connector in claude.ai's web UI and paste just your instance URL. No manual Client ID/Secret, no separate token: EmperorClaw registers the client automatically and you approve the connection while logged in. Claude Desktop, Codex CLI, and anything else can still connect with a manual Bearer token from Settings → Tokens, unchanged.
- Once connected, an AI client can pull real data and take real actions against your account — the same 19 agent/task/project/Knowledge & Rules/messaging tools introduced in 0.8.12, plus your company's operating doctrine — instead of you having to paste context into every conversation by hand.

> [!IMPORTANT]
> The OAuth connector path requires your instance to be served over **HTTPS** (a reverse proxy with a real certificate — Caddy, nginx, Cloudflare Tunnel). Self-hosted installs on plain HTTP should use the manual Bearer token method instead — it works everywhere. The `/authorize` screen shows a warning if it detects this.

## [0.8.12] — 2026-08-05

### Added

- **A real, spec-compliant MCP server at `/mcp`.** External clients like
  Claude Desktop or Codex can now connect and discover 19 typed tools
  across agents, tasks, projects, Knowledge & Rules, and messaging — with
  a per-company `instructions` field carrying operating doctrine and
  business rules automatically, instead of seeing nothing usable.
- Every Hermes agent now also connects to this same MCP server
  automatically, alongside its existing tools — no behavior change, just
  a second, richer toolset available on top of what was already there.

### Fixed

- Agent reads (REST and the new MCP tools) no longer return the encrypted
  LLM API key ciphertext/IV/tag — it was being included in agent list/get
  responses with no legitimate reader for it.

## [0.8.11] — 2026-08-05

### Added

- **One-click local Hermes agents.** Hiring an agent now offers a "Local —
  this machine" option that provisions an isolated Hermes Docker container
  automatically — no CLI, no manual profile setup. "Remote — another
  machine" (or manual/OpenClaw) remains available for agents you run
  yourself, unchanged.
- The agent detail panel now shows the Docker container name for
  locally-provisioned agents with a one-click copy button, and the docs
  explain how to `docker exec`/`docker logs` into it directly.

### Fixed

- Self-hosted installs reached over plain HTTP (e.g. a NAS on a LAN with no
  reverse-proxy TLS in front) rendered every page as unstyled bare HTML.
  The CSP's `upgrade-insecure-requests` directive was silently force-
  upgrading every CSS/JS asset request to `https://`, which fails outright
  with no TLS listener present. Removed — it offered no real protection for
  this app's same-origin asset architecture.

## [0.8.10] — 2026-08-03

### Changed

- New direct and team chat messages now merge into the live conversation
  without repeatedly replacing the message list or forcing readers back to the
  bottom while they are reviewing older messages.
- Conversations smoothly follow incoming messages when already near the latest
  message and show a new-message control when the reader has scrolled away.
- Message composers support multiline drafts: Enter sends, while Shift+Enter
  inserts a new line. Mention selection and composed-language input remain
  keyboard-safe.

## [0.8.0] — 2026-07-31

### Added

- **Storage now has a real filesystem hierarchy.** Artifact folders are
  reflected beneath the existing storage root instead of existing only in the
  database, while stable artifact metadata remains in PostgreSQL. The additive
  `0035_storage-mirrors` migration and reconciliation tooling preserve existing
  installations and safely move legacy flat objects into their logical paths.
- **Optional Google Drive mirroring for self-hosted installations.** A pinned
  `rclone` sidecar can synchronize the same Docker storage volume at short
  intervals, with documented OAuth setup, health state, conflict behavior, and
  no effect on installations that leave the feature disabled. Files added
  directly through Drive appear as untracked candidates and can be explicitly
  imported into EmperorClaw metadata.
- **Native document and spreadsheet editing.** Users can create, open, edit,
  and save DOCX and XLSX files without leaving Storage. CSV, text, and Markdown
  editing remain lightweight, while the MIT-licensed Extend editors are
  pinned, lazy-loaded, and attributed in `THIRD_PARTY_NOTICES.md`.
- **Storage creation and organization actions.** New-file creation and rename
  are available from the explorer and right-click menus, including empty DOCX,
  XLSX, CSV, Markdown, JSON, and text files.

### Changed

- **Messages is now a responsive chat workspace.** Phones use a full-height
  inbox-to-conversation flow instead of stacking both panes. Desktop users can
  collapse the inbox into focus mode, switch agents from the chat header, and
  retain both their active conversation and focus preference across visits.
- The mobile application rail is narrower, chat composers use accessible touch
  targets, and the duplicate floating team-chat launcher no longer covers the
  Messages composer.
- Self-hosting and upgrade documentation now explains release configuration
  updates, automatic migrations, storage reconciliation, rollback behavior,
  Drive setup, and native editor requirements. The shell and PowerShell update
  scripts fetch the versioned Compose configuration before restarting.

### Compatibility

- Existing installations require no destructive migration. Database changes
  are additive, existing artifact IDs and APIs remain valid, and local storage
  reconciliation is idempotent.
- Google Drive remains fully opt-in. Without its Compose profile and OAuth
  configuration, storage behavior is unchanged.
- Office editors are loaded only when an editable Office file is opened, so
  installations that do not use them do not pay their runtime cost.

## [0.7.1] — 2026-07-28

### Changed

- **Agent model configuration is now shared everywhere.** Agent creation,
  Agent Details, and Budget & Usage edit the same provider/model pair through
  one searchable selector. Model choices save atomically, remain editable
  before an agent first connects, and configured disabled models stay visible
  without being selectable for new work.
- **Knowledge & Rules folder creation now understands context.** Opening
  *New folder* from inside a folder shows the selected parent as a read-only
  location and asks only for the child folder name.
- Agent and pricing mutations now report save failures instead of silently
  leaving the interface out of sync.

### Fixed

- **Existing Kanban tasks no longer disappear after upgrading to unified human
  and AI assignment.** The old browser default `All Agents` was incorrectly
  migrated to the impossible assignee `agent:All Agents`, filtering out every
  task. Legacy, stale, and invalid saved filters now safely fall back to
  *All assignees*, and a visible *Clear filters* action provides an immediate
  recovery path.
- Agent creation now persists the selected model instead of dropping it, and
  browser sessions load pricing through a session-authenticated UI endpoint
  rather than the MCP-token endpoint.
- Changing a provider clears a known incompatible model while legacy
  model-only API and MCP updates continue to infer the provider when possible.
- The production build command no longer masks a failed asset-copy or build
  step, so CI reports genuine failures.

### Compatibility

- This release requires no database migration and does not rewrite task data.
  Existing agent assignments, unassigned tasks, custom model identifiers, and
  legacy model-only API payloads remain supported.

## [0.7.0] — 2026-07-28

### Added

- **People and AI agents now share one task assignee.** A project task can be
  owned by one company member, one agent, or nobody. Creating or editing a task
  uses one familiar assignee selector, and changing that value is the handoff
  between human and AI work.
- **Dashboard work filters** for **All work**, **My work**, **People**,
  **Agents**, and **Unassigned**, with filtered counts, activity, and links back
  to the matching Kanban work.
- **Unified assignee API shape.** Task responses add
  `assignee: { type: "human" | "agent", id } | null`, and member lookup
  responses expose the company `membershipId` used for human assignment.

### Changed

- Agent claiming will not take work assigned to a person or another agent.
  Reassignment revokes an incompatible agent lease so stale runtimes cannot
  continue work after a human/agent handoff.
- Removing a company member safely leaves their tasks unassigned.
- Operator, MCP, concepts, API, and usage documentation now describe people and
  agents as peers in the same work system.

### Compatibility

- Migration `0034_hybrid-task-assignees` is additive and preserves every
  existing `assignedAgentId`. Legacy task payloads and the agent-only assignment
  endpoint remain supported; new clients can adopt the unified `assignee`
  object incrementally.

### Fixed

- Docker builds now exclude host dependencies, generated Next.js output, local
  data, and browser-test artifacts. This prevents stale host build caches from
  leaking into release images and reduces the Docker build context
  substantially.

## [0.6.2] — 2026-07-24

### Fixed

- **Multi-user chat now works as shared channels with per-user read state.** Chat
  with an agent (and the team channel) is company-shared — every member sees the
  same conversation — but each user has their own unread count and read position.
  Several bugs made this unreliable:
  - `ensureDirectThread` overwrote the thread's human participant to whoever
    opened it last, clobbering everyone else's membership and read state. It now
    resolves one canonical thread per (company, agent) and never rewrites refs.
  - Duplicate `thread_participants` rows double-counted unread and left read
    state partially stuck — deduped and a unique index added (migration 0032).
  - A race in `ensureTeamThread` could create multiple team channels per company,
    splitting the conversation — consolidated into one, with a unique index
    (migration 0033).
  - Read timestamps were written as JS `Date` while message timestamps use DB
    `now()`; on a non-UTC server the skew broke unread. Read state now uses
    `now()` too.
  - Every company member is seeded a participant row (caught-up) on each shared
    thread, so per-user unread badges are correct.
- **Direct messages no longer leak into other agents' chats.** `GET
  /messages/sync` returned every human message in the company to every polling
  agent, with no thread scoping. A message addressed to one agent was picked up
  and answered by others, and because a reply reuses the payload's `threadId`,
  those replies landed in the wrong direct thread — so a reply appeared to
  vanish and re-appear in another agent's chat, as if sent by someone else. Sync
  is now scoped to the threads an agent belongs to: the shared team channel plus
  its own direct thread.

## [0.6.1] — 2026-07-22

### Fixed

- **Knowledge & Rules folders now behave like Storage — and adding a folder no
  longer hides your notes.** Creating a folder auto-selected it, and because it
  was empty the note list filtered down to nothing, so every existing note
  appeared to vanish. The sidebar was also two disconnected views (a folder
  filter-tree plus a separate scope list). Both are replaced by a single unified
  tree: **scope → nested folders → notes**, each folder expandable/collapsible,
  scoped per company/customer/project/agent. Right-click a folder for *New note
  here / New subfolder / Rename / move / Delete folder*, and a note for *Open /
  Delete note* — mirroring the Storage explorer. Delete-folder is scoped and
  confirmed. New API: `DELETE /api/resources/folders`; folder rename/delete now
  take an optional scope so identically-named folders in different scopes stay
  independent.

## [0.6.0] — 2026-07-22

Completes the Knowledge & Rules folders shipped in 0.5.0. In 0.5.0 folders
existed in the data model but you could only reach them by typing a path into a
text field, and three endpoints ignored `path` entirely.

### Added

- **Folder explorer in the Knowledge & Rules sidebar.** A real tree: expand and
  collapse folders, click one to filter to it and everything beneath it, with
  note counts per folder. "All notes" and "Unfiled" entries sit above it.
- **Create a folder from the UI.** A folder button in the sidebar header, plus
  **New subfolder** on a folder's right-click menu. Because folders are implicit,
  a new folder is held in the sidebar and becomes permanent as soon as a note is
  filed into it — and the next note you create is filed there automatically.
- **Rename or move a folder from the UI** via right-click → *Rename / move*,
  which re-files every note beneath it and reports how many moved.
- **New notes inherit the selected folder** instead of always landing at the root.

### Fixed

- **`path` was ignored by three resource-creating endpoints.** Notes created via
  `POST /api/mcp/projects/{projectId}/resources`, `POST /api/mcp/customers/{id}/resources`,
  or an approved resource proposal were always filed at the vault root, with no
  way to place them in a folder. All three now accept `path`, and proposal review
  accepts `pathOverride`. Folder support is now consistent across the API rather
  than present on only the two company-scoped routes.

### Documentation

- **Agent operating manual** documents Knowledge & Rules folders, with an
  explicit warning that they are *not* Storage folders — Storage uses real folder
  records and `folderId`, Knowledge & Rules uses the `path` string on the note.
  Sending `folderId` to a resource endpoint does nothing, and the manual
  previously documented only the Storage variant.
- **API reference** documents `path` on create/patch, the `path` and `pathPrefix`
  query filters, the derived `folders` tree in list responses, and the
  `/api/resources/folders` tree/rename endpoints.
- **Resources as wiki memory** gains a Folders section covering the
  implicit-folder model and how path differs from scope.

### Internal

- Path helpers moved to `src/lib/resource-paths.ts`, a database-free module, so
  the client component builds the same folder tree as the server instead of
  reimplementing it. `@/lib/resources` re-exports them, so server imports are
  unchanged.

## [0.5.0] — 2026-07-22

### Added

- **Folders in Knowledge & Rules.** Notes now carry an Obsidian-style `path`
  (`Company/Fundraising`, `Ferrari/Audits/2026-07`), so the Company Brain can be
  organised as a real vault instead of a flat list. Folders are *implicit* —
  a folder exists exactly as long as a note inside it does, so there are no
  empty folders to clean up and no folder table to keep in sync.
  - Set `path` on create or patch; patch it to `""`/`null` to move a note back
    to the root. Parent folders appear automatically.
  - `GET /api/mcp/resources` gains `path` (exact folder) and `pathPrefix`
    (whole subtree) filters, and returns a derived `folders` tree alongside
    `resources`.
  - New `GET /api/resources/folders` (tree with per-folder counts) and
    `POST /api/resources/folders` (rename/move a folder, re-filing every note
    beneath it). Moving a folder into its own subtree is rejected.
  - The Knowledge & Rules sidebar groups notes under folder headings, and the
    note **Properties** panel has a Folder field.
  - Paths are normalised on write (`/Ferrari/XXX`, `Ferrari/XXX/` and
    `Ferrari // XXX` all become `Ferrari/XXX`). Traversal segments (`.`, `..`)
    are stripped rather than resolved, since paths also drive prefix queries.
    Depth is capped at 10 segments, each at 80 characters.

- **`EMPEROR_BRAIN_MAX_CHARS_PER_RESOURCE`** to tune how much of a single
  Knowledge & Rules note is injected into agent context.

### Changed

- **Agent context no longer silently truncates doctrine at 3000 characters.**
  The per-note ceiling in the Company Brain resolver was hard-coded at 3000,
  while `maxChars` (default 12000) only capped the *total* across notes. Any
  longer note was cut off mid-document with no error surfaced anywhere — agents
  received the opening sections and confidently acted as if the rest did not
  exist, which is especially dangerous because the lost text is whatever was
  appended most recently. The default per-note ceiling is now 8000 and is
  configurable via `EMPEROR_BRAIN_MAX_CHARS_PER_RESOURCE` or a
  `maxCharsPerResource` query param on `GET /api/mcp/resources/context`.

  Splitting long doctrine into several cross-linked notes is still the better
  pattern — the resolver can then select the relevant one — but doing so is now
  a choice rather than a hidden requirement.

### Documentation

- Company Brain docs cover folders, path normalisation, the folder API, and the
  two distinct context limits, including a `curl` recipe for verifying what an
  agent actually receives instead of assuming a successful write was delivered.

### Added

- **"Generate token" button in the agent connect panel.** The quick-connect
  commands showed a `YOUR_TOKEN` placeholder; you can now mint a scoped access
  token inline (shown once) and it's inserted into the commands and `.env` —
  no need to detour to Settings → Access Tokens. (Also fixes "Copy all" copying
  a literal `{token}`.)

### Fixed

- **Signup/login no longer tell SMTP-less users to "verify your email."** When no
  email server is configured, accounts are auto-verified — but the UI still said
  a verification link would be sent and that new workspaces must verify first,
  making a successful self-hoster think they were locked out. The signup subtitle,
  the signup notice ("activated immediately"), and the login footer now reflect
  the real state via a new `emailConfigured` flag on `/api/auth/register-state`.

### Added

- **One-click cloud deploy (Render).** A `render.yaml` Blueprint + "Deploy to
  Render" button in the README provision managed Postgres, auto-generate the
  secrets, and need no URL input — so people can try EmperorClaw without local
  Docker (verified that login works behind a proxy with no `NEXTAUTH_URL` set).

## [0.4.1] — 2026-07-22

### Added

- **"Connect your first agent" quickstart** (`docs/CONNECT-FIRST-AGENT.md`,
  linked from the README) — gets an agent online and replying in ~5 minutes.

### Fixed

- **Multi-arch Docker image.** The published image was `linux/amd64` only, so a
  fresh `docker compose up` failed on Apple Silicon (arm64) with
  `no matching manifest`. The release now builds `linux/amd64,linux/arm64`.
- **`/api/health` and `/api/version` are reachable without auth.** The proxy
  (Next 16 middleware) matcher was redirecting these public endpoints to
  `/login`, which also silently defeated the Docker healthcheck. Added both to
  the public allowlist.
- **Docker healthcheck actually works now.** The container bound only to its
  container-ID hostname (not loopback), and the healthcheck used `localhost`
  (which resolves to IPv6 `::1`). Set `HOSTNAME=0.0.0.0` so the server binds all
  interfaces, and point the healthcheck at `127.0.0.1`. Verified end-to-end on a
  native arm64 build.

## [0.4.0] — 2026-07-22

### ⚠️ Breaking / action required

- **The in-app Update button and the entire `/ops` panel now require
  `EMPEROR_PLATFORM_ADMIN_EMAILS` to be set.** Previously `GET`/`POST
  /api/ops/update` — which runs shell commands, pulls container images, and
  talks to the Docker socket (root on the host) — was reachable by any
  authenticated user. It is now restricted to configured platform admins,
  matching the `/ops` UI. **Existing self-hosters must add their admin email to
  `.env`** (`EMPEROR_PLATFORM_ADMIN_EMAILS=you@yourcompany.com`) or `/ops` and
  the Update button will be unreachable. Fresh installs can pass
  `--admin-email` (bash) / `-AdminEmail` (PowerShell) to the installer. Updating
  from the shell (`scripts/update.sh`) is unaffected.

### Fixed

- **Fresh installs now get a complete database.** The migration chain was broken:
  migrations 0024–0029 were missing from the drizzle journal (silently skipped by
  `db:migrate`, which the Docker image runs on boot), lacked statement-breakpoints,
  and never added four `schema.ts` columns. A fresh install was missing tables
  (invitations, instance_settings, llm_pricing, token_usage_log, …) and columns,
  breaking registration outright. Journal + breakpoints repaired and idempotent
  migration 0030 added; a from-scratch `db:migrate` now reproduces `schema.ts`
  with zero drift. Existing (push-built) deployments re-apply these as a no-op.
- **Signup no longer requires SMTP.** When email is not configured, invited
  teammates and open self-hosted signups are auto-verified (previously they were
  sent a verification email that never arrived, locking them out permanently).
  The signup flow now sends such users straight to login. Configure SMTP to
  re-enable email verification and password resets.
- **Budgets now actually enforce on the Codex bridge.** It previously reported
  usage via `PATCH /agents/{id}`, which *overwrote* the running total, never
  recorded cost, and never flipped `budget_status` — so per-agent budgets were
  cosmetic for Codex agents. It now reports via `POST /agents/report-usage`
  (the same path the Hermes bridge uses), which increments usage, prices the
  input/output split against the pricing table, and pauses at 100%.
- **Bare-metal self-update targets the right directory.** `/api/ops/update` no
  longer hardcodes `/var/www/emperorclaw` (which mismatched the installer's
  `$HOME/emperorclaw`); it now uses the app's working directory, overridable
  with `EMPEROR_UPDATE_DIR`.
- Added an "Open detail" link from the agents list to the full agent page.

### Added

- **Automatic database backup before Docker self-updates.** The one-click
  Update (Docker path) now runs `pg_dump` inside the Postgres container and
  writes a snapshot to the persistent storage volume (`.data/storage/backups/`)
  before pulling the new image and running migrations. The update aborts if the
  backup fails; it is skipped with a warning for external/managed databases.
- Installer support for setting the platform admin email during setup
  (`install.sh --admin-email`, `install.ps1 -AdminEmail`).
- Unauthenticated `GET /api/health` liveness/readiness probe (returns 200 when
  the DB is reachable, 503 otherwise) plus a Docker Compose healthcheck on the
  app service.
- CI workflow (`.github/workflows/ci.yml`) running lint, typecheck, and tests on
  every push and pull request, plus an integration job with a Postgres service.
- Layered test suite (see `TESTING.md`): unit tests for billing/semver, a
  deterministic Codex-bridge reply-decision matrix (mock LLM), and in-process
  integration tests (register, report-usage, health) against real Postgres.
  `npm test` grew from ~42 to 118 always-run tests.

### Security

- Removed a hardcoded company API token from the test files and their production
  host defaults. **The leaked token remains in git history and must be revoked**
  (Settings → Access Tokens).

### Changed

- Removed the unused, inconsistent `computeBudgetStatus()` helper. Budget status
  is computed in exactly one place: `POST /api/mcp/agents/report-usage`.
- Clarified `.env.example`: only `NEXTAUTH_SECRET` and `EMPEROR_CLAW_MASTER_KEY`
  are truly required, and the installer generates both.
- Installer no longer passes a misleading `--build` flag (the default compose
  uses the prebuilt GHCR image); update hints now point at `scripts/update.sh`.
