# Instructions for coding agents

For Codex, Claude Code and similar tools asked to install EmperorClaw, look after an installation, or add agents to it.

## Install or update EmperorClaw

- Install with `install.sh` (Linux, Mac) or `install.ps1` (Windows). Guide: `src/content/docs/v1.1/installation.md`.
- Update with `bash scripts/update.sh --docker`, or `.\scripts\update.ps1 -Docker` on Windows.
- If an installation already exists, say so and update it. Do not install over it.
- Never delete a volume or `.env`, and never run `docker compose down -v`.
- Never print secrets, commit them or paste them into a chat.

## Add an agent

**When EmperorClaw runs in Docker, let EmperorClaw create the agent.** It gives every agent its own container, its own volume and its own token. Do not build that by hand.

1. Look at the existing agents first (`list_agents`). If one already does the job, ask the person before you add another.
2. Create it one of these ways:
   - In the app: **Agents → Add agent → This server**. The first agent has to be created here or in Emperor setup, because a person types the model key.
   - Through MCP: `create_agent` with `name`, `role`, `deploymentMode: "local"` and `sourceAgentId`. Put the job in `role`, in a few words. This needs a person's or operator's connection; an agent's own token cannot create agents.
3. The new agent reuses the model, the key and the access scope of the source agent. In `list_agents` those are `llmProvider`, `llmModel` and `scopeJson`, where an empty `scopeJson` (`{}`) means access to everything that is not locked. Tell the person what it will inherit before you create it. MCP cannot change a scope: if it is too wide, the person narrows it on the new agent's page, under **Access & actions → Data scope** (with **Restricted** off, it sees everything), before giving it work.
   Who can use the source agent is inherited too: its `access`, its owner and its list of people. Before 0.47.0 it was not, and the new agent was open to the whole company. On an older installation, if the source's `access` is not `everyone`, ask the person to use **Agents → Add agent** and choose the access there.
4. Without `deploymentMode: "local"`, `create_agent` only adds a record. Nothing runs.
5. Check the result: `success` is true, the agent shows as online (usually within a minute, so check a few times), and it answers a direct message (`send_message` with `targetAgentId`, then `wait_for_reply`).
6. Check the isolation, as below.

If creation fails, read the error and retry that same agent from **Agents**. Do not create another one or start a container yourself.

### Never do this

- Run several agents in one container, or run `hermes profile create` inside an agent's container.
- Mount one agent's volume, or a shared `profiles` folder, in another agent's container.
- Mount `/var/run/docker.sock` in an agent's container, or run it with `--privileged`.
- Treat Hermes profiles or `chmod` as a barrier between agents that run as the same Linux user. They can read and change each other's files, including the keys in `.env`.

### Check the isolation

On the server:

```bash
for c in $(docker ps --filter name=emperor-hermes- --format '{{.Names}}'); do
  echo "$c"
  docker inspect "$c" --format '  privileged: {{.HostConfig.Privileged}}{{println}}{{range .Mounts}}  {{.Type}} {{.Name}} {{.Source}} -> {{.Destination}}{{println}}{{end}}'
  for v in $(docker inspect "$c" --format '{{range .Mounts}}{{.Name}} {{end}}'); do
    echo "  $v is used by: $(docker ps -a --filter volume="$v" --format '{{.Names}}' | tr '\n' ' ')"
  done
  docker exec "$c" ls /home/hermes/.hermes/profiles
done
```

Each container must show `privileged: false`, no `docker.sock`, one volume that only it uses, and one profile folder. If you find anything else, stop and tell the person. Do not move or delete profiles without a backup and their approval.

### Agents outside Docker

On a computer where Hermes is installed directly, agents under the same Linux user are **not** isolated from each other. That includes computers connected in **Agents → Computers**. Tell the person before adding an agent there. If the agents must not see each other's files, use a separate Linux user (home folder with mode 700) or a separate machine for each one. Guide: `src/content/docs/v1.1/hermes-runtime.md`.

Files in EmperorClaw Storage are shared according to each agent's access scope, whatever runtime they use.

## Work on this repository

- `npx tsc --noEmit`, `npm run test:unit` and `npm run test:static` must pass.
- Integration tests reset the database they connect to. Never point them at one with real data.
- Use conventional commit messages, and add a line to `CHANGELOG.md` for changes users notice.
