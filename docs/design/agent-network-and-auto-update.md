# Agent network isolation and automatic updates

Status: in progress. Applies to Docker installs that mount the Docker socket (managed Hermes agents).

## Problems

1. Managed agent containers join the app's Docker network, which is also Postgres' network. Agents have a
   terminal, so an agent can open `postgres:5432`. Installs without `POSTGRES_PASSWORD` use a known password.
2. The Update button (`dockerUpdateSelf`) stops its own container and then tries to start the replacement from
   the process it just stopped. It also copies the old image's env (`APP_VERSION`), drops the Compose labels
   and keeps only one network.
3. There is no opt-in automatic update.

## Compatibility rules (hard requirements)

- An install that only receives a new app image keeps its old `docker-compose.yml` and `.env`. Everything here
  must work without any change to either. Do not add networks to `docker-compose.yml`.
- Never change the database password automatically, and keep the Compose default working.
- Every step fails open for agents: if the new network cannot be prepared, agents stay where they are and keep
  working, and a warning is logged.
- No Docker socket, bare metal, or remote agents: no behaviour change.
- Automatic updates are OFF by default.

## Part A: agent network

New module `src/lib/agent-network.ts` (decisions in pure exported functions, Docker calls injected so unit
tests need no daemon).

- Name: `emperor-agents-<key>`; key is the app container's `com.docker.compose.project` label, else its
  container name without a trailing `-new`; sanitized to `[a-z0-9_.-]`. Bridge driver, label
  `org.emperorclaw.agent-network=<key>`. Creating it is idempotent (inspect first, treat 409 as success).
- `EMPEROR_AGENT_NETWORK`: unset = automatic; `legacy` = old behaviour (the app's network); any other value =
  use that existing network, never create it.
- `ensureAgentNetwork()`: create if missing, connect the app's own container with aliases `emperor-app` and its
  container name (without trailing `-new`, plus the actual name). Already connected = success. Returns the
  network name, or null when it must fall back.
- `getOwnNetworkAndAppHostname()` must ignore the agents network when choosing the app's primary network. Order
  is not guaranteed once a container has several networks.
- New agents: `provisionHermesContainer` uses the agents network and `http://emperor-app:3000` when available.
  Keep the reachability probe and its fallbacks.
- Custom LLM endpoint on the app's network (for example `http://ollama:11434`): if the endpoint host is the name
  or alias of a container on the app's primary network, that agent stays on the app's network and a warning is
  recorded. Never break a working model endpoint.
- Existing agents: on boot, before the image reconcile, for each managed agent container on the app's primary
  network: connect to the agents network, then disconnect from the primary one. No restart. Disconnect only after
  the app is confirmed attached and the connect succeeded. Skip agents covered by the endpoint rule. If the
  disconnect fails, leave both. One agent failing does not stop the others. The existing agent env points at the
  app's container name, which is why that name is an alias on the agents network.
- Run `ensureAgentNetwork()` on every boot without the 30 s reconcile delay: a recreated app container (Watchtower,
  Compose) loses its attachment, and agents are offline until it is back.
  `EMPEROR_CLAW_HERMES_RECONCILE=0` skips moving agents but not attaching the app.

## Part B: safe self-update

The swap runs in a short-lived helper container, not in the app.

- `src/lib/self-update/` holds the logic; the route keeps only HTTP concerns. Bare-metal behaviour is unchanged.
- App side (`startDockerUpdate`): one at a time (in-process lock, plus refuse when a helper container exists).
  Resolve the target with `resolveUpdateTarget` (keep the pinned rule), back up the database, pull. If the pulled
  image id equals the running image id, return "already up to date" and stop. If the image's `APP_VERSION` is
  older than the running one, refuse. Otherwise create and start the helper from the CURRENTLY RUNNING image id.
- Backup: find the Postgres container by the host in the connection string (name or network alias on a network
  the app is on). Fall back to the old "any postgres image" search only if exactly one matches.
- Helper: `node /app/emperor-updater.js` (bundled with esbuild in `scripts/build-server.mjs`, no npm
  dependencies), user `0`, `VolumesFrom` the app container, network `none`, label
  `org.emperorclaw.role=updater`, Watchtower disabled, restart policy `unless-stopped` so a reboot resumes it.
  Parameters by env: update id, old container id, target image ref and id.
- Helper steps, each resumable by inspecting the actual state:
  1. Build the new container from the old one: drop env, cmd, entrypoint, workdir, user, healthcheck, labels and
     exposed ports that merely equal the old image's defaults, so the new image's defaults apply. Keep everything
     the operator set, all Compose labels (set `com.docker.compose.image` to the new image id), HostConfig, and
     every network with its aliases (drop the auto-generated short id). Do not copy a Hostname equal to the old
     short id.
  2. Rename old to `<name>-previous`, create the new one with the original name, connect all networks.
  3. Stop old, start new, wait until healthy (up to 10 minutes, migrations run first). With no healthcheck:
     the app must answer `/api/health` through a Docker exec.
  4. Healthy: remove the old container (never its volumes). Not healthy, or any earlier error: remove the new
     container, restore the old name, start the old container.
  5. Write the result, then remove itself.
- Docker not answering is never a verdict: only a 404 means a container is gone. The helper waits, starts again from
  the actual state, and after 5 minutes exits with an error so its restart policy brings it back. It never writes a
  final result while neither version is running.
- Always compare full container ids. With cgroup v2 the app only knows its hostname, the first 12 characters.
- Anonymous volumes are passed to the new container by name. The update is refused when the storage folder is not on
  a mount.
- The backup must finish completely, or the update does not start. The last 5 are kept. A database on another
  server is not backed up.
- An error before the old container is stopped must leave it running under its original name.
- Result file: `<STORAGE_LOCAL_DIR>/updates/last-update.json`, written atomically, world-readable:
  `{id, status: "running"|"succeeded"|"rolled-back"|"failed", fromVersion, toVersion, step, message, startedAt, finishedAt, automatic}`.
  No env values or secrets in it.
- On boot the app removes finished updater containers.

## Part C: automatic updates

- `instance_settings` key `auto_update`: `{enabled: boolean, hourUtc: 0-23}`; default disabled, hour 3. No schema change.
- Scheduler started from `src/instrumentation.ts`, one check every 10 minutes, only when enabled and inside the
  chosen UTC hour. Latest version from the GitHub releases API, shared with the existing check.
- Update only when the release is newer, the target reference is floating, no Watchtower container manages the
  app, that version has not already failed or been rolled back, and this release's Hermes runtime image is
  published (`/distribution/<image>/json`; skipped when `EMPEROR_CLAW_HERMES_IMAGE` is set). Otherwise wait.
- Agents need nothing extra: after the app boots, the existing reconcile moves them to the new runtime image.
- API `GET/PUT /api/ops/auto-update`, `requirePlatformAdminSession`, PUT validated and audited. GET returns the
  settings, `available`, `reason` (`no-docker` | `no-socket` | `pinned` | `watchtower` | null), the last result and
  `defaultDbPassword`.
- UI: one card with a switch, a local-time hour picker, the last result, and why it is unavailable. When
  `defaultDbPassword` is true, a notice with the command that changes it. Strings in `messages/en.json` and
  `messages/zh-CN.json`.
- `scripts/rotate-db-password.sh` and `.ps1`: explicit, never run automatically. Change the password inside
  Postgres, write `.env`, recreate the app, check health; on failure restore both. Never print the password.

## Tests

Unit tests with a fake Docker API for: network name, own-network choice with several networks, legacy mode,
fallback, endpoint rule, move order, one failing agent; container body building (APP_VERSION not copied, operator
env kept, Compose labels, all networks); updater success, unhealthy rollback, failure before stop, resume;
scheduler gates (off, wrong hour, pinned, Watchtower, failed version, missing runtime image).
Then real Docker: old Compose install, upgrade, agent cannot reach Postgres but reaches the app, broken image
rolls back.
