# Self-Hosting, Upgrades & Google Drive

This guide covers the EmperorClaw server. The [Installation Guide](/docs/v1.1/installation)
covers initial Docker setup and your first Hermes worker.

## Upgrade An Existing Docker Installation

The recommended installer downloads a small server bundle; existing Git checkouts are also supported. One command updates both
the application image and its versioned Compose configuration:

```bash
cd ~/emperorclaw
./scripts/update.sh --docker
```

On Windows PowerShell:

```powershell
cd ~/emperorclaw
.\scripts\update.ps1 -Docker
```

The updater:

1. fetches the latest Compose/Caddy configuration; existing Git checkouts use a
   fast-forward-only pull
2. pulls the latest application image
3. recreates the containers while retaining the Postgres and storage volumes
4. runs incremental database migrations before the application starts

The Compose update is important. Pulling only the `app` image updates the
application, but it cannot add the optional Drive service, its configuration
volume, or its helper script.

If the installation is not a Git checkout, download the new release bundle and
replace `docker-compose.yml` plus `scripts/` before running:

```bash
docker compose pull app
docker compose up -d
```

Do not replace `.env`, and do not run `docker compose down -v`; the `-v` option
removes persistent volumes.

## Before And After The Upgrade

Back up Postgres and the `app-storage` volume before upgrading. The bundled
database helper is:

```bash
./scripts/backup-db.sh
```

Then verify startup and migration completion:

```bash
docker compose ps
docker compose logs --tail=100 app
```

The storage migration is deliberately non-breaking:

- it adds mirror bookkeeping tables and does not delete or rewrite artifact rows
- existing files continue to resolve through their recorded storage keys
- new Emperor folders are materialized as real storage directories
- legacy files are moved only when an operator explicitly applies reconciliation
- Google Drive synchronization remains disabled until the operator opts in

## Upgrade A Source Or Bare-Metal Installation

Use the bundled updater:

```bash
cd ~/emperorclaw
./scripts/update.sh
```

It backs up Postgres, performs a fast-forward-only pull, installs dependencies,
builds, runs migrations, and restarts a detected PM2 or Compose process. If no
process manager is detected, restart EmperorClaw manually.

## Enable The Optional Google Drive Mirror

Google Drive mirroring is supported only with the local storage backend. It is
an optional rclone sidecar sharing the same Docker `app-storage` volume as the
application. There is no second local copy and no OAuth implementation inside
EmperorClaw; rclone owns the Google token in a private Docker volume.

### 1. Upgrade First

Run the normal Docker upgrade above. Existing instances do not receive the new
`drive-sync` service from an image pull alone.

### 2. Configure Google Drive

Create a dedicated Google OAuth client ID by following the official
[rclone Drive client-ID guide](https://rclone.org/drive/#making-your-own-client-id).
This is now required for a durable installation: rclone's shared built-in
client ID is being retired during 2026.

Run the interactive helper and create a remote named `gdrive`:

```bash
docker compose --profile drive-setup run --rm drive-config
```

When prompted, enter that client ID and client secret instead of leaving them
blank. Select full Drive access; the narrower rclone-only scope cannot see
files that users upload or edit directly in Drive.

On a headless server, rclone will print a browser URL or ask for a token created
on another machine. The resulting credentials stay in the `rclone-config`
Docker volume rather than `.env`.

### 3. Add The Opt-In Settings

Append these values to `.env`:

```env
DRIVE_SYNC_ENABLED=true
STORAGE_DISCOVERY_ENABLED=true
DRIVE_RCLONE_REMOTE=gdrive
DRIVE_ROOT=Emperor-Claw
DRIVE_POLL_INTERVAL_SECONDS=5
```

Five seconds is the default near-real-time polling interval. Operators can
increase it to reduce Drive API activity.

### 4. Preview The Folder Migration

The preview is read-only:

```bash
docker compose exec app npm run storage:reconcile
```

Review the proposed directory creation and legacy-file moves. Then apply them:

```bash
docker compose exec app npm run storage:reconcile -- --apply
```

The command is repeatable. It never moves an unknown file and never overwrites
an occupied destination.

### 5. Start Synchronization

```bash
docker compose --profile drive up -d
docker compose --profile drive logs --tail=100 drive-sync
```

The sidecar copies content changes in both directions every few seconds. A
tracked file or folder deleted in Emperor creates a persistent deletion marker
inside the shared volume. The sidecar processes those markers before its inbound
copy and sends only the corresponding Drive item to Google Drive Trash. A
deletion performed directly in Drive does not delete the canonical local copy;
the next outbound pass restores it.

With both defaults enabled, the Drive poll takes up to five seconds and the
visible Storage page takes up to another five seconds to discover a change. A
changed DOCX, XLSX, PPTX, PDF, or other ordinary file therefore normally appears
within a few seconds and can take about ten seconds in the worst timing case.

Files created directly in Drive are visible in Storage with a question-mark
state. They are not exposed through artifact APIs or agent context until a user
supplies customer or project metadata in Emperor. Google-native Docs, Sheets,
and Slides are not ordinary files and are not synchronized in the first
release; use uploaded Office-format files when round-trip editing is required.

To clean up a stale item left by an older sidecar, open its untracked row menu
and choose **Remove from storage and Drive**. The server verifies that no active
artifact or folder owns that path before removing the local copy and queueing
the Drive item for Trash. This is intentionally explicit so a legitimate new
file uploaded in Drive is never mistaken for an old deletion.

## Disable Or Roll Back Drive

Stop the optional service and turn off discovery:

```bash
docker compose --profile drive stop drive-sync
```

```env
DRIVE_SYNC_ENABLED=false
STORAGE_DISCOVERY_ENABLED=false
```

Then recreate the app so it reads the updated environment:

```bash
docker compose up -d app
```

This does not delete local files, Drive files, artifact metadata, or rclone
credentials. Existing Emperor storage continues to work normally.

## Built-In Lightweight Editing

No extra container or configuration is required to create XLSX, DOCX, CSV,
Markdown, plain-text, and JSON files. In Storage, select **New File**, choose a
format, and use **Create and edit**. Emperor creates the file in the current
physical folder through the normal artifact pipeline, so its metadata and any
Drive mirror remain synchronized. XLSX and DOCX open directly in their native
editor; CSV has grid and raw editors; JSON is validated before save.
The folder context menu also offers **New File Here**. File context menus offer
**Rename** while keeping the extension fixed, which prevents an Office or
lightweight file from becoming associated with the wrong editor.

## Built-In DOCX And XLSX Editing

Emperor also includes an optional browser editor for `.docx` and `.xlsx`
artifacts. It needs no extra container, account, OAuth flow, or environment
variable. Create a blank Office file with **New File**, or open an existing
supported file's menu and choose **Edit in Emperor**. The editor is loaded only
when that page opens, so installations that do not use it do not pay its
browser download or memory cost.

Saving replaces the existing artifact through Emperor's authenticated Storage
API. The artifact ID, metadata, permissions, physical folder, and Drive mirror
remain attached to the file. Use **Save** or `Ctrl+S` / `Cmd+S`; the header
shows whether changes are unsaved or persisted.

The editors are marked **Beta** because their upstream Extend components are
experimental. Current native editing is intentionally limited to modern
`.docx` and `.xlsx` files. Legacy `.doc` and `.xls` files remain downloadable
but are not offered in the editor. XLSX files larger than 25 MB are rejected
in the browser editor to protect self-hosted clients from excessive memory
use. Keep backups for complex Office documents and verify advanced layouts,
macros, or uncommon embedded objects after editing.

The editor libraries are MIT licensed and pinned to exact versions. Their
license text is included in `THIRD_PARTY_NOTICES.md`.

## Updating From The Dashboard

**Update** on the Ops page downloads the new image, backs up the bundled
Postgres and replaces the application container. A short-lived helper container
does the swap, waits up to 10 minutes for the new version to become healthy,
and puts the previous version back if it does not. Volumes, environment and
Compose configuration are kept.

Database migrations are not undone when the previous version comes back. The
backup is in `backups/` inside the storage volume.

It needs access to the Docker socket, which the bundled Compose file provides.
For releases that add Compose services or volumes, such as the Google Drive
mirror, run the shell upgrade once so the host also receives the new
`docker-compose.yml` and scripts.

> The dashboard update in 0.46.5 and earlier could stop the application without
> starting the new version. Leave those versions with the shell upgrade at the
> top of this page. If it already happened, `docker compose up -d` starts the
> application again.

## Automatic Updates

Turn on **Automatic updates** under Settings → Updates and choose an hour. It
is off by default. When a new release is out, EmperorClaw updates itself at that
hour with the same backup and rollback as above. Agents that EmperorClaw runs
move to the matching version after the application starts.

- A version that failed or was rolled back is not tried again; the next one is.
- If the server was off at the chosen hour, the update runs about a day after
  the release was first seen.
- The last 5 pre-update backups are kept, and images no container uses any more
  are removed.
- It waits while less than 5 GB of disk is free.
- It is unavailable when the image is pinned to a version, when Watchtower
  already updates the application, and outside Docker.

## Agent Network

Agents that EmperorClaw runs use their own Docker network, named
`emperor-agents-<project>`. They reach the application there, but not Postgres
or the other containers of the Compose project. Existing agents move to it on
the first start after the upgrade, and `docker-compose.yml` does not change.

On Docker Desktop (Windows and macOS) containers can still reach ports published
on the host, and Compose publishes Postgres on `127.0.0.1:5433`. There, the
database password is what keeps agents out, so change it if it is still the
default.

An agent whose custom model endpoint is a container on the application's network
(for example `http://ollama:11434`) stays on that network so it keeps working.

`EMPEROR_AGENT_NETWORK` on the `app` service changes this:

- unset: the separate network described above
- `legacy`: new agents join the application's network, as before
- any other value: an existing Docker network with that name

Versions 0.46.5 and earlier do not know this network. If you go back to one,
reconnect each agent with
`docker network connect <application network> <agent container>`.

## Change The Default Database Password

Older installations may still use the default password `emperor`. It keeps
working, and the Updates page says when it is in use. To change it, from the
installation folder:

```bash
curl -fsSL https://raw.githubusercontent.com/emperorclaw/emperorclaw/main/scripts/rotate-db-password.sh -o scripts/rotate-db-password.sh
bash scripts/rotate-db-password.sh
```

On Windows PowerShell:

```powershell
iwr https://raw.githubusercontent.com/emperorclaw/emperorclaw/main/scripts/rotate-db-password.ps1 -OutFile scripts\rotate-db-password.ps1
.\scripts\rotate-db-password.ps1
```

The script changes it in Postgres and in the environment file, and recreates the
containers (about a minute of downtime). Data is kept. If the application does
not come back, it restores the previous password.

## Rolling Back 0.20 (Access)

Migration `0072_access-roles` moves each restricted member's client list from
`company_members.scope_json.customerIds` to `resource_memberships`, then
removes `customerIds` from `scope_json`. Keeping a stale copy would fail open
after a rollback, so it is not kept. Before starting a 0.19 image on a
database that ran 0.20, run this once to put the client lists back:

```sql
UPDATE company_members cm
SET scope_json = coalesce(cm.scope_json, '{}'::jsonb) || jsonb_build_object(
    'customerIds',
    coalesce((SELECT jsonb_agg(rm.resource_id::text ORDER BY rm.resource_id)
              FROM resource_memberships rm
              WHERE rm.company_id = cm.company_id AND rm.user_id = cm.user_id
                AND rm.resource_type = 'customer'), '[]'::jsonb))
WHERE cm.scope_json->>'mode' = 'restricted';
```

0.19 does not know project-level access, "Can view" or "Who can use it":
people given access to a single project, and agents limited to some people,
fall back to the 0.19 rules (restricted members lose those projects; limited
agents are open to everyone again). The 0.20 tables and columns are left in
place and are ignored by 0.19.
