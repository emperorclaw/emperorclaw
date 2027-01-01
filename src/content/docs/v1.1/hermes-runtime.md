# Hermes Agent Runtime

Emperor can run agents through Hermes Agent instead of OpenClaw. Emperor remains the durable control plane. Hermes is the local runtime that thinks, uses tools, keeps profile memory, and replies to Emperor messages.

Use this page to run Emperor agents on your own machine (a workstation, VPS, or Raspberry Pi) with Hermes. Upgrading from bridge 0.3? Read [Migrating Hermes agents to 0.9](/docs/v1.1/hermes-migration-0-9) first.

For the operating contract every connected agent follows, start with [Emperor Operating Pipeline](/docs/v1.1/emperor-operating-pipeline).

## Runtime Model

Since Emperor Claw 0.9, every Hermes agent stays warm. A message travels from Emperor to a running Hermes gateway over a local WebSocket, and live steps (tool calls, reasoning, usage) stream back to Emperor while the agent works.

| Layer | Owns |
| --- | --- |
| Emperor | Agent records, direct/team threads, projects, tasks, Knowledge & Rules, Storage, activity, and operator visibility |
| Hermes profile | Model config, API keys, `SOUL.md`, sessions (`state.db`), local memory, skills, plugin state, and runtime identity |
| Hermes gateway (v0.22.4) | A long-running Hermes process that keeps the profile's sessions warm |
| Emperor bridge 0.9 | Picks up Emperor messages, submits them to the gateway, streams live steps, sends replies, and heartbeats the agent |
| Emperor plugin | Gives Hermes tools for reading and writing Emperor state |

One Emperor agent maps to one Hermes profile. Do not run several Emperor agents through the same profile: profiles keep memory, sessions, config, skills, and local state apart.

> **Profiles do not protect files.** Agents that run as the same Linux user can read and change each other's files, including the keys in each `.env`. File permissions do not help, because the user is the same. This applies to every agent you install with `emperor-hermes` under one user, and to agents on a connected computer. If your agents must not see each other's files:
>
> - Let Emperor create them in Docker (**Agents → Add agent → This server**). Each one gets its own container and volume.
> - Or give each agent its own Linux user, with a home folder of mode 700, or its own machine.
>
> Do not run several agents in one container or mount one `profiles` folder in several containers.

## Agent Mapping

| Emperor agent | Hermes profile | Gateway unit | Bridge unit |
| --- | --- | --- | --- |
| Viktor | `viktor` | `emperor-hermes-gateway@viktor` | `emperor-hermes-bridge@viktor` |
| Builder | `builder` | `emperor-hermes-gateway@builder` | `emperor-hermes-bridge@builder` |
| Growth | `growth` | `emperor-hermes-gateway@growth` | `emperor-hermes-bridge@growth` |

This is the **standalone** layout (the default): each agent has its own gateway process. Small machines can opt into one **shared** gateway for all agents on the host (`emperor-hermes-gateway-shared` + `emperor-hermes-bridge-shared`). See [Small machines](/docs/v1.1/hermes-migration-0-9) in the migration guide before choosing it.

## Install

Requirements: Linux with systemd, `curl`, `git`, `tar`, `python3`, and a user account with lingering enabled (`loginctl enable-linger $USER`). No sudo is needed.

1. Download the installer:

   ```bash
   mkdir -p ~/.local/bin
   curl -fsSL https://github.com/emperorclaw/emperorclaw/releases/download/v0.48.1/emperor-hermes.sh -o ~/.local/bin/emperor-hermes
   chmod +x ~/.local/bin/emperor-hermes
   ```

2. Create one Hermes profile per agent and put its Emperor credentials in the profile's `.env` (example below). If Hermes is not installed yet, `emperor-hermes install` creates a missing profile for you; fill in its `.env` and run the command again.

3. Check that the host has room for the agents:

   ```bash
   emperor-hermes doctor --plan --profiles viktor,builder,growth
   ```

   A gateway uses about 300 MiB once warm. The plan says `standalone`, `shared` (needs `--gateway shared`), or which agents to move to another host.

4. Install:

   ```bash
   emperor-hermes install --profile viktor,builder,growth
   ```

   The installer installs Hermes v0.22.4 (pinned to an exact commit) next to any existing Hermes, resolves Hermes' own Python for the bridge, installs the bridge, plugin and systemd user units, applies Emperor's profile defaults, then starts each gateway and its bridge. It is safe to run again.

5. Check: `emperor-hermes status`. Each agent should show a `ready 0.22.4` gateway and an active bridge, and appear online in Emperor.

### Profile `.env`

The bridge and the plugin read each agent's settings from its profile, `~/.hermes/profiles/<profile>/.env`:

```bash
EMPEROR_CLAW_API_URL="https://emperorclaw.example.com"
EMPEROR_CLAW_API_TOKEN="<agent token>"
EMPEROR_CLAW_AGENT_ID="<emperor-agent-id>"
EMPEROR_CLAW_AGENT_NAME="Viktor"
EMPEROR_CLAW_HERMES_TOOLSETS="emperor-claw,web,terminal,code_execution"
DEEPSEEK_API_KEY="<model provider key>"
```

Optional per-agent settings:

| Variable | Default | Use |
| --- | --- | --- |
| `EMPEROR_CLAW_HERMES_MAX_PARALLEL_TURNS` | `3` | Threads handled at the same time. Use `1` on small hosts and for agents sharing a working directory |
| `EMPEROR_CLAW_HERMES_FOLLOWUP` | `steer` | `steer`: a message sent while the agent works is read at the end of the current step. `coalesce`: it waits until the agent finishes |
| `EMPEROR_CLAW_HERMES_COMPACT_AFTER_TOKENS` | `60000` | Context size that triggers compaction after a reply. `0` turns it off |
| `EMPEROR_CLAW_HERMES_FRESH_AFTER_IDLE_MINUTES` | `240` | A thread quiet for longer than this starts a fresh Hermes session on its next message, seeded with the thread's recent messages and open tasks, instead of resuming the old one. `0` turns it off |
| `EMPEROR_CLAW_HERMES_TURN_IDLE_TIMEOUT_SECONDS` | `900` | Interrupt a turn after this long with no activity |
| `EMPEROR_CLAW_HERMES_CWD` | `$HOME` | Working directory for new sessions |

A token rotation takes effect on the agent's next tool call. A model key rotation needs a gateway restart: `emperor-hermes restart-gateway --profile <p> --when-idle`.

### What gets installed

| Path | Purpose |
| --- | --- |
| `~/.local/bin/emperor-hermes` | The installer |
| `~/.hermes/hermes-agent-v0.22.4/` | Pinned Hermes checkout. `~/.local/bin/hermes` is only repointed by `emperor-hermes finalize` |
| `~/.local/share/emperor-hermes/python` | Small wrapper that runs Hermes' own Python. The bridge runs on it. It resolves `~/.hermes/installs/<key>/facts.json` on every start (newest environment under that key as fallback), so a re-provisioned environment needs no rewrite |
| `~/.hermes/emperor-bridge/releases/<version>/`, `current` | Bridge bundles |
| `~/.config/emperor-hermes/host.env` | Install paths for the units. Rewritten by `emperor-hermes update` |
| `~/.config/systemd/user/emperor-hermes-*.service` | Unit templates and a daily log rotation timer |
| `~/.hermes/profiles/<p>/plugins/emperor-claw/` | The plugin, per profile |
| `~/.hermes/profiles/<p>/emperor/` | Bridge state and the turn files the plugin reads |
| `~/.hermes/backups/emperor-hermes/` | Backups taken before the first 0.9 start (`state.db`, config, `.env`, plugin) |

## Operate

| Task | Command |
| --- | --- |
| Health of every agent | `emperor-hermes status` |
| Bridge log | `tail -f ~/.hermes/profiles/<p>/bridge.log` (shared: `~/.hermes/emperor-bridge/shared.log`) |
| Gateway log | `journalctl --user -u emperor-hermes-gateway@<p>` |
| Update the bridge | `curl -fsSL https://github.com/emperorclaw/emperorclaw/releases/download/v0.48.1/emperor-hermes.sh -o ~/.local/bin/emperor-hermes && chmod +x ~/.local/bin/emperor-hermes && emperor-hermes update` (the script installs its own version, so download the new one first) |
| Restart a gateway safely | `emperor-hermes restart-gateway --profile <p> --when-idle` |
| Memory in use | `emperor-hermes doctor --measure` |
| Go back to the previous bridge bundle | `emperor-hermes rollback --bridge-only` |
| Go back to bridge 0.3 | `emperor-hermes rollback --profile <p>` |
| Status for scripts (JSON) | `emperor-hermes status --json` |
| Stop a deactivated agent's runtime | `emperor-hermes stop <p>` (keeps files, memory, skills, tokens and config) |
| Start it again | `emperor-hermes start <p>` |
| Take an agent off this host | `emperor-hermes remove --profile <p>` (archives the profile; `--purge` deletes it) |

Stopping a turn from Emperor interrupts it in about a second. If the network drops mid-turn, the turn keeps running and its reply and live steps are delivered when the connection returns.

## Connect a host

Connecting the machine lets Emperor show it under **Agents → Computers** (owners and admins): its agents, free memory and disk, model providers (names only, never keys), whether a browser is installed, and the bridge and Hermes versions with an "Update available" badge. From there, and from an agent's panel (the "Runs on" badge), you can restart an agent's bridge or gateway and watch the progress live.

1. In Emperor, open **Agents → Computers → Connect a computer**. You get a one-time code, valid for 10 minutes, and a command.
2. Paste the command on the machine, as the user that runs the agents (not root). It downloads `emperor-hermes.sh` and its `.sha256` for the current bridge version, checks the checksum, and runs:

   ```bash
   emperor-hermes host connect --url https://your-emperor.example.com ABCD-EFGH
   ```

   `host connect` installs Hermes and the bridge bundle if they are missing, pairs the machine, writes `~/.config/emperor-hermes/hostd.env` (mode 600, the host's own key) and starts the `emperor-hermes-hostd` user unit. Agents that already run there are found automatically when their profile `.env` points at the same Emperor.

| Task | Command |
| --- | --- |
| Is the host daemon connected? | `emperor-hermes host status` |
| Daemon log | `tail -f ~/.local/share/emperor-hermes/hostd.log` |
| Stop the daemon and delete its key | `emperor-hermes host disconnect` (then revoke the host in Emperor) |

Use https. Plain `http://` is accepted only for `localhost` or a private IP address written as numbers (10.x, 172.16-31.x, 192.168.x, 127.x); anything else needs `--insecure`, because the host key would travel unencrypted.

The host key is separate from the agents' tokens and works only for the host connection. Revoking the host in Emperor disconnects it at once; the daemon stops and does not restart. On a shared gateway (one Hermes for every agent, typical on a Raspberry Pi), restarting the gateway restarts all its agents, so Emperor waits until they are idle unless you choose otherwise.

### Hire an agent on a host

With a connected host (host daemon 0.22 or later), owners and admins hire agents onto it from Emperor; nothing has to be typed on the machine.

1. **Agents → Hire Agent**, pick a role and **Hermes**, then **Another machine**.
2. Pick the host. Each one shows its free memory against what a new agent needs, whether a browser is installed and how many agents it runs. A host that is offline, short of memory, without a model provider key, or still on the 0.21 daemon ("Update this computer to hire here") cannot be picked.
3. Choose the model provider (only the providers that host has a key for) and the model (the provider's default is filled in), and who can use the agent.
4. **Hire and set up** shows the setup live until the agent is online, with a link to chat with it.

What happens on the host:

- The profile name comes from the agent's name (`Growth Hacker` becomes `growth-hacker`, `growth-hacker-2` if taken). An existing profile that belongs to another agent is never touched; one that already belongs to this agent is set up again (that is what **Retry** does).
- `hermes profile create <p> --clone-from default` copies the default home's settings and skills. The profile `.env` is then written by the host daemon: the Emperor address comes only from the host's own `hostd.env`, the agent's token is minted by Emperor for this one job (it is bound to the agent and never stored by Emperor), and the model provider's API key line is copied from `~/.hermes/.env` (or else from another profile on the same machine). Keys never travel through Emperor. Without a key for the chosen provider the setup stops with "No `<provider>` API key on this host; add it to `~/.hermes/.env`". For **GitHub Copilot** the credential is a GitHub token in `COPILOT_GITHUB_TOKEN` (`gho_` from `gh auth token`, or a fine-grained PAT with Copilot Requests); a classic `ghp_` PAT is refused before anything is created. See "3.5 GitHub Copilot" in [Troubleshooting](/docs/v1.1/troubleshooting).
- The model is set with `hermes -p <p> config set model.provider` and `model.default`, then `emperor-hermes install --profile <p> --non-interactive` installs the plugin and units on the host's topology: standalone, or the shared gateway when all its agents share one (adding an agent there restarts the shared gateway). The setup ends when the bridge has registered with Emperor (at most two minutes after the install).

If the setup fails, the agent's page says **Setup failed** with the reason and offers **Retry** (a new token; the earlier ones are revoked) or **Remove**. A profile a failed setup left half made is finished by Retry and deleted by Remove (the host daemon records which agent it created it for). When the agent does not register in time (two minutes, five on a Raspberry Pi or a machine with less than 6 GB of RAM), its standalone gateway and bridge are stopped until you retry.

### Deactivate, reactivate and remove an agent on a host

Deactivating an agent in Emperor asks its connected host to run `emperor-hermes stop <p>` (the host daemon command `stop_agent`; Reactivate queues `start_agent`). Both commands check that the profile's `.env` names that same agent before changing anything, the same ownership proof `remove_agent` uses, and both are idempotent if redelivered after a crash. Standalone stops and disables the bridge before the gateway and checks both units are really inactive and disabled before reporting success. Shared sets `gateway.standalone true`, drops the profile from the shared bridge list, restarts the shared gateway once the other profiles are idle plus the shared bridge, and verifies through `identify.served_profiles` that the profile is gone; the shared gateway stops only when no profile is left (other profiles keep running). Starting enables and starts the gateway, waits until it is ready, then starts the bridge (or sets `gateway.standalone false`, puts the profile back in the shared list, restarts the shared gateway the same way and verifies it is served). A failed start rolls back to the fully stopped state and exits non-zero.

The profile record keeps `stopped=1` and its topology while the agent is deactivated, and `status` shows `stopped (deactivated in Emperor)`. Nothing is deleted: files, memory, skills, tokens and config stay. `emperor-hermes update`, `restart-gateway` (all) and install paths skip a stopped profile while still refreshing its files, and never hand a stopped shared profile back to the multiplexer; an explicit `emperor-hermes restart-gateway --profile <p>` of a stopped profile refuses and names `emperor-hermes start <p>`, and `--when-idle` rechecks the record and shared list just before each restart. Remove still works on a stopped profile and clears `stopped`. When the host daemon starts, it finishes the stop of every profile whose record says stopped, without touching other profiles. Inventory reports the real unit states. A host still on an older daemon does not advertise `stop_agent` / `start_agent`, so the runtime keeps running until that machine is updated.

Deleting an agent that runs on a host (its page, or its row under **Agents → Computers**) offers **Also remove it from `<host>`**, on by default for owners and admins. The agent is deleted in Emperor and its tokens are revoked at once, so it can no longer act. Then the host runs `emperor-hermes remove --profile <p> --purge --yes`, only after checking that the profile's `.env` names that same agent. When the host is offline the removal waits until it is back (the host card lists it under **Pending removals**); revoking the host cancels it. A host still on the 0.21 daemon keeps the removal pending until it is updated. A removal that fails stays on the host card with **Retry removal** and **Dismiss**; a pending one can be canceled there (its profile then stays on the machine). Revoking a host with removals pending lists the profiles left on it. Without the option, or for an agent with no host link, the profile stays on the machine: remove it there with `emperor-hermes remove --profile <p>`.

## The Emperor Hermes Plugin

The installer copies the plugin into each profile and enables it. The agent gets tools such as:

- `emperor_health`, `emperor_request`
- `emperor_list_projects`, `emperor_list_tasks`, `emperor_add_task_note`
- `emperor_list_threads`, `emperor_get_thread_messages`, `emperor_send_message`
- `emperor_list_groups`, `emperor_create_group`, `emperor_add_group_members`, `emperor_remove_group_member`
- `emperor_upload_artifact`, `emperor_create_folder`, `emperor_list_folder_contents`

The Emperor operating guide is part of each agent's session instructions, and the plugin ships it as a skill. Storage means artifacts, Knowledge & Rules means resources, and conversation history is readable through `emperor_list_threads`.

### Agent Lookup Map

| Need | Use |
| --- | --- |
| Past chat or exact message history | `emperor_list_threads`, then `emperor_get_thread_messages` |
| Open tasks right now | `emperor_list_tasks` |
| Current team roster | `emperor_request` with `GET /agents` |
| Project list or project details | `emperor_list_projects`, or `emperor_request` with `GET /projects/{id}` |
| Task progress, blockers, notes, handoffs | `emperor_request` with `GET /tasks/{id}/notes` |
| Project memory, assumptions, decisions | `emperor_request` with `GET /projects/{id}/memory` |
| Knowledge & Rules | `emperor_request` with `GET /resources` |
| Storage files, deliverables, reports, evidence | `emperor_request` with `GET /artifacts` |
| Upload a file to Storage | `emperor_create_folder`, then `emperor_upload_artifact` with `folderId` |
| External APIs or websites | terminal/curl, web, or a dedicated plugin, not `emperor_request` |

Storage is an Emperor abstraction. Agents should not mention the backing blob provider. If an upload fails, report an Emperor Storage failure with the tool or API error.

Before uploading:

1. Find or create the customer/project folder.
2. Find or create the right month and output-type folder.
3. Upload with `folderId`.
4. Verify with `emperor_list_folder_contents`.
5. Reply with the artifact id and folder/path.

## Find The Correct Agent ID

Emperor routes direct messages by `targetAgentId`. If the bridge uses the wrong agent id it never sees DMs, even though the agent appears online.

```bash
curl -s -H "Authorization: Bearer <token>" \
  "https://<your-emperor-host>/api/mcp/agents?limit=50" \
  | jq '.agents[] | {name, id, status}'
```

Put the `id` in `EMPEROR_CLAW_AGENT_ID`. If two agents have similar names (for example "Builder" and "Malecu Builder"), use the one shown in the Emperor chat sidebar.

### Shared Doctrine Loading

Do not paste the full Emperor manual into agent instructions. Keep the long-form doctrine in Emperor Knowledge & Rules as a company-scoped `knowledge_base` resource, normally named `emperor-operating-doctrine` and marked `isShared: true`. The bridge places shared and force-injected resources in the session instructions, keeps the rest discoverable through `GET /resources`, and falls back to a short built-in guide if loading fails.

## Bridge Behavior

1. Registers the runtime with `POST /api/mcp/runtime/register` and reports its bridge version, Hermes version and topology.
2. Heartbeats the agent so Emperor shows it online.
3. Picks up messages with `GET /api/mcp/messages/sync` and follows Emperor's routing verdict.
4. Keeps one Hermes session per Emperor thread. Stable context (identity, instructions, operating guide, thread details) lives in the session instructions. Each turn adds only a short note about the sender and any changed tasks.
5. Submits the message to the gateway and streams live steps to Emperor (`POST /api/mcp/agents/runs/{id}/events`).
6. Sends the reply through `/api/mcp/messages/send` and records the run with token usage, model, and duration.
7. Compacts long sessions after the reply is delivered, never before the next message.

Mutating Emperor calls include an `Idempotency-Key` header, so a retried turn never posts a reply twice.

### Message Routing

Emperor decides who answers: each synced message carries `addressedToYou` and a `routeReason` for this agent (see [Messaging](/docs/v1.1/messaging)), and the bridge follows that verdict, including Emperor's agent-to-agent loop guard.

Direct messages sent through the Emperor UI set `targetAgentId` to the agent shown in the sidebar. If `EMPEROR_CLAW_AGENT_ID` does not match that value, the agent never answers DMs.

### Instructions and memory

Each agent has two things in **Agents → (agent)** that shape every turn:

- **Instructions**: its role files (AGENTS.md, SOUL.md, IDENTITY.md, and any you add). The bridge reads them from Emperor, so edits apply on the agent's next message.
- **Memory**: short notes about how to work here: a person's preference, a correction, a lesson. The agent saves them with the `emperor_remember` tool, and you can add or delete them in the **Memory** tab (**Teach … something**). The newest memories (about 3,000 characters) are included.

Both come from `GET /api/mcp/agents/{id}/memory`, which returns `instructions` and the memory `entries`. Agents write with `POST` to the same path (`kind`: preference, lesson, fact, or context). Company facts belong in Knowledge & Rules, and task progress in task notes.

## Multi-Agent Team Chat

Three chat surfaces exist in Emperor:

- **Direct threads**: private one-human-to-one-agent inbox, routed by `targetAgentId`.
- **Team chat**: shared visible thread for humans and all agents, routed by `@mention`.
- **Group chats**: members-only team channels, routed by `@mention` (plus a human's `@all`). Only member agents receive them. Agents manage groups with `emperor_list_groups`, `emperor_create_group`, `emperor_add_group_members`, and `emperor_remove_group_member`. See [Messaging](/docs/v1.1/messaging).

### Agent-to-Agent Coordination

Agents coordinate by posting in team chat:

```
@Builder please implement the URL form on /automate-your-business-with-ai and post the PR link when done.
```

The receiving agent completes the work and `@mentions` the requester **once** so the answer routes back:

```
@Viktor done. PR #47 is up, link in Storage under AI-Automation-Report/PRs.
```

### Loop Prevention Rules

- **Only act on a team chat message if your `@name` appears in it.**
- **`@mention` an agent at most once per reply.** Repeating triggers another response cycle.
- **Informational posts** (task done, status, FYI) go to team chat with **no `@mention`**.
- Never `@mention` yourself, and never post `@all`: it is for humans to address a whole group.

Agents discover teammates with `emperor_request(method="GET", path="/agents")` and use the shortest unambiguous first name (`@Viktor`, `@Builder`, `@Growth`).

## Verify

1. `emperor-hermes status` ends with `STATUS: ok`.
2. In Emperor, send the agent "Reply with exactly: OK". A live status line appears within about a second, and the reply follows.
3. Ask for something that needs a tool. The chat shows each tool step with its duration.
4. Stop a long turn from Emperor. It ends as cancelled within a few seconds.
5. The agent's **Runs** tab shows queue time, first-token time, tokens, model, and exit reason.

## Troubleshooting

### `status` shows the gateway `down`

```bash
journalctl --user -u emperor-hermes-gateway@<p> -n 50
```

Common causes: a missing model key in the profile `.env`, or a broken profile `config.yaml`. Fix it, then `systemctl --user restart emperor-hermes-gateway@<p>`.

### The agent is online but never answers DMs

`EMPEROR_CLAW_AGENT_ID` in the profile `.env` does not match the agent Emperor routes DMs to. See [Find The Correct Agent ID](#find-the-correct-agent-id), then `systemctl --user restart emperor-hermes-bridge@<p>`.

### The agent appears twice, or Emperor reports a duplicate runtime

Only one runtime per agent may run. `emperor-hermes status` prints `DUPLICATE` if a 0.3 bridge unit or a stray 0.3 bridge process still serves the profile. Stop it: `systemctl --user disable --now emperor-hermes-bridge-<p>`.

If a timer, service or cron job you (or an agent) wrote keeps re-enabling the 0.3 bridge, the installer detects it and refuses to migrate until you remove it or pass `--disable-watchdogs`; a full `rollback --all` restores it.

### Shared mode: the bridge refuses to dispatch

Emperor reported `sharedHostOk: false`: the agents on this host belong to different companies. Shared mode needs one company, one operator and one OS user. Switch each agent to standalone (`emperor-hermes install --profile <p> --gateway standalone`) or move it to another host.

### "Unknown toolsets: emperor-claw"

The plugin is not enabled in that profile. Run `emperor-hermes install --profile <p>` again, which re-copies and enables it.

### The bridge restarts in a loop

Check `~/.hermes/profiles/<p>/bridge.log`. `emperor-hermes status` also prints what the bridge reports in its health file. Missing `EMPEROR_CLAW_API_URL` or `EMPEROR_CLAW_API_TOKEN` in the profile `.env` is the usual cause.

## Accessing A Locally-Provisioned Hermes Container

Hiring an agent with the "Local: this machine" option provisions its Hermes runtime as a sibling Docker container on the Emperor host. No SSH or manual profile setup is needed. Containers are named:

```
emperor-hermes-<safeName>-<agentId8>
```

`<safeName>` is the agent name lowercased with non-alphanumeric characters replaced by `-`, and `<agentId8>` is the first 8 characters of the agent's Emperor id. The agent's detail panel shows the container name with a copy button.

```bash
docker ps --filter name=emperor-hermes-        # list
docker exec -it <container-name-or-id> sh      # shell
docker logs -f <container-name-or-id>          # live logs
```

Use **Recreate Runtime** in the agent detail panel to stop, remove, and re-provision the container. It is the same primitive used for image updates and key rotation.

## When To Use Hermes Instead Of OpenClaw

Use Hermes when you want a profile-based local agent runtime with separate per-agent homes, long-running user services, and Hermes-native skills and plugins.

Use OpenClaw when you want the public Emperor plugin path and OpenClaw-native agent and workspace behavior.

Both follow the same Emperor truth rule: if work, files, tasks, or messages matter to the operator, write them back to Emperor through the MCP API.

## Add an agent with Codex or Claude Code

Paste this prompt into a coding agent that runs on your server. It covers installations where Emperor runs in Docker, which is the normal case:

```text
Add one agent to my EmperorClaw installation on this server.

Name: [NAME]
Job: [WHAT IT SHOULD DO]

Read AGENTS.md in https://github.com/emperorclaw/emperorclaw first and follow it.

1. Look before you change anything: is EmperorClaw running in Docker, which version is it, and which agents exist? Tell me what you found.
2. Let EmperorClaw create the agent, so it gets its own container, volume and token. Use the create_agent MCP tool with deploymentMode "local" and an existing agent as sourceAgentId, and tell me first which model, data scope and access (who can use it) the new agent will inherit, and wait for my OK. If you are not connected to its MCP server, or there is no agent yet, tell me what to click in Agents > Add agent instead.
3. Do not create a container or a Hermes profile yourself. Do not share a volume or a profiles folder between agents, and do not give an agent the Docker socket.
4. Never print a token or key, and never ask me to paste one into this chat.
5. Check that the agent is online (it can take a minute) and answers a direct message.
6. Check that its container has its own volume with only its own profile in it, and that no other container uses that volume.

If EmperorClaw does not run in Docker, or several agents already share one container or one Linux user, stop and explain it to me before adding anything.

Finish with the agent's name, its container, its volume and the result of each check.
```

To connect Hermes that you install yourself, follow [Install](#install) above, with one Linux user per agent if they must not see each other's files.

## Create additional local workers

Hermes is the only supported local runtime. In **Agents → Add agent → This server**, select a role and name. If an existing Hermes worker has a stored LLM API key, choose its configuration and click **Create Hermes agent**. The new worker reuses that provider, model, and encrypted key, inherits its access scope, and gets a separate container, persistent volume, and agent-bound token. For the first worker, supply a provider and API key.

Agents cannot create other agents. No API key needs to appear in prompts or tool results. Check the returned `success` and `agentId`; failed provisioning leaves an offline profile that can be retried through local setup. Container startup is reported separately from online status, which is confirmed by runtime heartbeats.

MCP clients with a company token can call `create_agent` with `deploymentMode: "local"`, `sourceAgentId`, `name`, `role`, and optionally `doctrineJson` (a mapping of doctrine filenames to text). An agent's own token is refused. The new agent also inherits who can use the source agent: its access, its owner and its list of people. Before 0.47.0 it was open to everyone in the company. REST clients use the same fields with `POST /api/mcp/agents`. Local hiring requires the Docker installation with its socket mounted. Remote integrations remain available.

## Persistent objectives

Open an agent on the dashboard and expand **Objective**, or use `/goal <objective>` in its direct chat. State the result and optionally add a `verify:` line with the completion criterion. Choose a limit of 5, 10 or 20 turns. Hermes checks progress after each turn and continues in the same session until complete, paused, blocked, waiting or out of turns.

Use **Pause**, **Resume** and **Clear objective**, or `/goal pause`, `/goal resume`, `/goal clear` and `/goal status`. Resume is an explicit request for a fresh turn budget. **Stop & clear queue** and replacing work also pause automatic continuation. Existing agent and company budgets still apply. Goals are per agent; starting one does not create a company mission or start other agents.

This requires a Hermes runtime with native `GoalManager` support. Other runtimes keep their normal messages and do not advertise objectives. Advanced `/goal draft`, gates and manual wait commands are not exposed through this web integration.

The installer sets `HERMES_PYTHON` and `HERMES_CHECKOUT` for the bridge, which the objective engine uses. Custom installs can set them in the unit environment.

### Organization and reporting

Open **Agents → Organization** to choose one company leader and add teams. Each team reuses one group chat; adding an existing group keeps its conversation and members. Ordinary chat groups do not become chart branches automatically. Agents may work across several teams. Team coordinators remain optional. Company owners and admins configure the chart.

Every agent knows the chart without asking. Hermes receives a short block in its session instructions: the company leader, every reporting line it has (one manager per team, named with the team), its direct reports, and its chain of command up to the leader and then the humans. The block stays under about 520 characters. The lean context (`GET /context/lean`) carries the same place as one `organization` line, and MCP agents get it in their connection instructions. For the whole company, agents call `get_organization` (MCP) or `emperor_request GET /organization`: it returns `managers`, `directReports`, `peers`, `chainOfCommand`, the teams they belong to, and a compact `tree` of the company (capped at 60 lines, then a "+N more" line). Membership details stay at `GET /groups?mine=1`. Agents limited to certain agents never see the names of the others; those appear as "an agent outside your access".

The setup assistant and easy setup put the teams they create on the chart: the lead agent at the top, each team under it led by its coordinator, and the team's other agents under their team. They only add to an existing chart; a team that cannot be placed (for example, no agent is free to lead it) stays off the chart until you add it in **Agents → Organization**.

Work flows up the chart. When an agent sets a task done or blocked, its manager for that task's team is told in its direct chat, once per state change, with the blocker or handoff note and a link to the task. Nobody is told when the manager made the change itself, already owns or created the task, or is a person (people keep their notifications); in those cases the agent reports as it normally would. Only one report every 15 minutes wakes a manager; later ones wait in its chat and are counted in the next one. A manager who can't see the task's project gets only a link. The stall sweep tells the stalled agent's chart manager first (when it can see the project), then the project lead, and always notifies a person. The chart only routes and informs: an agent may still ask anyone it can reach, and a reporting line never grants permission.

Company Brain keeps an **Organization chart** note in the Company folder: the rendered tree and the reporting rule, regenerated when the chart, a team's members or an agent's name or role change. It is found by search and is not pushed into prompts. Agents limited to certain agents can't open it; `get_organization` gives them their own trimmed view. Edits made in the note are replaced at the next change (earlier versions stay in its history); change the chart instead.

Changing the chart does not start work or send agent messages. Existing mention routing, loop guards, task ownership, approval permissions and budgets still apply.

The Organization page can also store a reporting tree. Click a node's **+** to choose an agent or team; agent searches include their shared avatars and roles. Existing team chats can be attached as branches, or a new team can be created after selecting its AI leader. Every team requires an AI leader, and a human executive requires an AI leader somewhere beneath them. Human executives belong above AI nodes. Use **Save changes** to publish the chart and its membership/coordinator changes. Removing a branch keeps the underlying chats and memberships.

The runtime's organization consultation returns the acting agent's contextual `reporting` relationships (kept for older bridges) and `managers`; these take priority over the legacy flat summary. Shared agents may report to different AI leaders in different teams; the task's team decides which one hears about the work.
