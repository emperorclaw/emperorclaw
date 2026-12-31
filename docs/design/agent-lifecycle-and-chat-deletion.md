# Agent lifecycle and chat deletion

Status: in progress. Three slices, built in order.

## Slice 1: a person's pause is not a budget pause

Before: a manual pause wrote `agents.budget_status = 'paused'`. The budget meter owns that
column and undid the pause on month rollover (`lockAgentBudget`), on the next budget read when
the month had reported costs (`readAgentBudget`), and when a budget cap was saved.

- `agents.operating_state`: `active` (default) | `paused` | `deactivated`, with a CHECK. Also
  `operating_state_changed_at`, `operating_state_changed_by` (users, set null) and
  `operating_state_reason` (text, at most 500 characters).
- `budget_status` belongs to the meter only. The meter never writes `operating_state`, and people
  never write `budget_status = 'paused'`.
- Execution is allowed only when `operating_state = 'active'` AND the budget allows it.
  `GET /api/mcp/agents/{id}` returns `operatingState`, and `budgetBlockReason` names the real cause.
- Backfill: a row with `budget_status = 'paused'` and `budget_paused_meter_version IS NULL` that has
  no budget, or has spent less than its budget, was paused by a person: it becomes
  `operating_state = 'paused'`, `budget_status = 'active'`. Every other row is left alone.
- Compatibility: `PATCH /api/agents/[id]` and the mobile `{ paused }` body keep working. A
  `budgetStatus: "paused"` from a person means `operatingState: "paused"`. `budgetStatus: "active"`
  only lifts a budget pause. Mobile `{ paused: false }` lifts both.
- While paused, messages stay queued on the server: runtime sync and the realtime socket withhold
  new work (runtime control commands still pass), so the bridge's 24-hour give-up never cancels them.
  Objective check-ins do not spend their allowance. A paused agent is not reported as broken.
- UI: Pause / Resume on the agent page and in the agent context menu.

## Slice 2: deactivate and reactivate

Deactivated means: gets no work, its calls are refused and it cannot read secrets. While its process
may still be running, calls that name no agent cannot be told apart until the runtime has stopped.
Its row, memory, chats, files and runtime profile stay.

- Who: owners, admins and the agent's owner.
- One module, `src/lib/agent-lifecycle.ts`, owns every state change, its audit entry and side effects.
- Deactivating, in one transaction: set the state, cancel open chat work and send a kill, pause live
  objectives, pause automations the agent runs, release its task leases (tasks stay assigned, and the
  dialog lists them). Nothing is resumed automatically on reactivation; the dialog says so.
- Acting is refused on the server by agent, not by token: production runtimes use company-wide
  tokens. The guard is in `verifyMcpToken`, backed by the actor resolvers, the MCP tool gate and the
  websocket. It answers 403 with code `agent_deactivated`. Bound tokens are withheld, not revoked, so
  reactivation needs no new credential.
- Exceptions, so runtimes stop cleanly: `GET /agents/{id}` answers with `executionAllowed: false`;
  sync answers with control commands only; the agent stays in the agent list, because a bridge that
  cannot find its name creates a duplicate.
- Giving it work is refused with 409 `agent_deactivated` and a clear message: chat, targeted messages,
  voice, task assign / claim / lease, agent requests, objectives, goals, automations, approver choice.
  An @mention is reported as unreachable. Its chats are read-only.
- Secrets: env-vars, integration leases and resource leases refuse it.
- Runtime: a connected machine gets `stop_agent` / `start_agent`; a hosted container is stopped and
  started. The boot reconciler, recreate and restart skip or refuse a deactivated agent. An offline
  machine gets the stop when it returns; a queued opposite job is cancelled.
- The stop sweep, the boot reconciler and deactivation share one helper: it re-reads the state
  before stopping and again after, restarting the runtime when it was reactivated meanwhile. A stop
  that errors after a reactivation waits for Docker to finish it, then restarts once the container
  has stopped; a still-running container is left alone and no stop failure is recorded.
- One start or recreate runs per agent at a time in the app process; a start that must run because
  a stop just finished waits for an earlier start, then runs its own. A start re-reads the agent row
  when its turn comes and leaves a deactivated or deleted agent alone.
- A `start_agent` waits while the agent is `paused` too (`deactivated` is the only state that cancels
  it). `queueAgentRuntimeSwitch` locks the agent row and re-checks its current state, so a late
  stop after a reactivation changes nothing and returns `not_needed`.
- A busy host requeues jobs without spending their attempts; the 15 min give-up counts from the
  first busy answer, not from when the job was created (stop, start and removal never fail from
  busy). While the boot reconciler owns the machine's job slot, the daemon yields 45 s after a host
  command was answered busy; checks and starts are guarded by one lock.
- A deactivation race that left a managed container gone marks the agent `runtimeRecreate`; the next
  reactivation recreates the container. A failed start is kept on `metadataJson.runtimeStart`, shown
  on the agent page with a retry (reactivating an active agent with that failure retries it), and
  cleared on success (including a successful provision) or deactivation.

### Host commands

`stop_agent` / `start_agent` take `{ profile, agentId }` and prove ownership like `remove_agent`.
Standalone: disable and stop the bridge, then the gateway. Shared: drop the profile from the shared
list and restart the shared bridge only; the shared gateway stops only with its last profile. The
profile record keeps `stopped=1`; update, restart and status treat it as skipped, not broken.
Old daemons do not advertise the commands: the server guard still applies and the UI says the
process keeps running until the machine is updated.

## Slice 3: chat deletion, retention, legal hold

- Only archived private chats can be deleted. Delete sets `deleted_at` (trash). After 30 days the
  retention job purges it. Trashed chats appear only in the owner's trash list and can be restored to
  the archive. Purging now is possible from the trash with a confirmation.
- Company settings (owners and admins): members may delete their chats (default off; owners and admins
  can delete their own), archived-chat retention in days (30 to 3650, null = keep forever, default
  null; expired chats go to the trash first), and legal hold (default off).
- Legal hold blocks trash, purge, retention, deleting an agent, and deleting chat uploads. It is
  re-checked inside each deleting transaction, under a lock on the company row.
- A purge removes: the thread and what cascades, `chat_messages` copies, notification previews,
  `agent_requests.prompt` text, chat uploads no other message uses (bytes and text columns).
  It keeps: audit entries (no titles or content), memory the agent wrote, files saved to Storage.
- It cannot remove the runtime's own transcript or backups. The confirmation says so.
- Start fresh: archives the main chat (reason `fresh_start`) and opens a new one, in one
  transaction. Refused while the agent's objective runs in it.
- Fix: `POST /api/mcp/threads/[id]/messages` must refuse an archived private chat.

## Not in scope

Reaching into the runtime to erase its transcript; legal hold on run events; trash for group chats.
