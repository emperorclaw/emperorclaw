import fs from "fs";
import { and, asc, eq, gt, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { db } from "@/db";
import { agents } from "@/db/schema";
import { LOCAL_SETUP_TOKEN_SUFFIX, mintAgentRuntimeToken, revokeAgentRuntimeTokens } from "@/lib/agent-runtime-tokens";
import { decryptSecretPayload } from "@/lib/secrets";
import { CUSTOM_LLM_PROVIDER, DOCKER_HOST_ALIAS, llmEndpointHost, parseLlmSecret } from "@/lib/llm-endpoint";
import { COPILOT_PROVIDER, COPILOT_TOKEN_ENV } from "@/lib/copilot-provider";
import { appVersion } from "@/lib/app-version";
import { settleStoppedAgent } from "@/lib/agent-presence";
import type { RuntimeSetupRecord } from "@/lib/runtime-setup";
import type { AgentRuntimeOutcome, StartAgentRuntimeDeps } from "@/lib/agent-lifecycle";
import { hermesContainerName, hermesSafeName, hermesVolumeName } from "@/lib/hermes-names";
import { buildAgentInstructions } from "@/lib/agent-instructions";
import { HERMES_CONFIG_DEFAULTS_ENV, hermesConfigDefaultsEnvValue } from "@/lib/hermes-profile-defaults";
import {
    DOCKER_SOCKET,
    isDocker,
    dockerCall,
    dockerPull,
    dockerVolumeCreate,
    getOwnNetworkAndAppHostname,
    imageExists,
    removeContainer,
    startContainer,
    stopContainer,
    type ContainerMount,
} from "@/lib/docker";
import { imageRetryDelayMs, prefetchHermesImage, pullHermesImage, type DockerPullRecord } from "@/lib/hermes-image-prefetch";
import {
    AGENT_APP_ALIAS,
    ensureAgentNetwork,
    findEndpointConflict,
    moveExistingAgentsToAgentNetwork,
    resolveAgentNetworkSetting,
} from "@/lib/agent-network";

export const HERMES_IMAGE_REPOSITORY = "ghcr.io/emperorclaw/emperorclaw-hermes";

/**
 * The managed runtime image is tagged with the Emperor release that ships it
 * (`v0.9.0`), never `:latest`: the bridge and the server speak one protocol
 * version, and a floating tag let Watchtower or a fresh pull mix them.
 */
export function hermesImageForVersion(version: string): string {
    const v = version.trim().replace(/^v/, "");
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v)) {
        throw new Error(`Not a release version for the Hermes runtime image: "${version}"`);
    }
    return `${HERMES_IMAGE_REPOSITORY}:v${v}`;
}

// Overridable so a self-hoster (or a runtime-image change under test) can pin a
// locally built image instead of the published one. The app pulls whatever this
// names, so a local tag that does not exist in a registry falls back to the
// cached local image automatically.
const HERMES_IMAGE_OVERRIDE = process.env.EMPEROR_CLAW_HERMES_IMAGE?.trim() || null;

/**
 * The runtime image this server provisions: its own release unless overridden.
 *
 * `appVersion()`, not the package.json version: the image tag must be the
 * release the server itself runs (`APP_VERSION` baked in by Docker Publish),
 * because the bridge and the server speak one protocol version. The package
 * version left production on v0.31.1 provisioning
 * `emperorclaw-hermes:v0.31.0` — the health check would have reported 0.31.1
 * while the managed runtimes stayed a release behind, the same drift moved out
 * of sight. A build whose `APP_VERSION` is not a release version throws here on
 * purpose: there is no published runtime image for it, so
 * `EMPEROR_CLAW_HERMES_IMAGE` is the way to pin a local one.
 */
export const HERMES_IMAGE = HERMES_IMAGE_OVERRIDE || hermesImageForVersion(appVersion());

// Published Hermes runtimes currently target amd64. Request that manifest
// explicitly on ARM hosts with Docker emulation enabled.
const HERMES_IMAGE_PLATFORM = "linux/amd64";

/** Pull through the shared single-flight pull, so a hire joins the boot prefetch. */
function pullHermesRuntimeImage(image: string): Promise<string> {
    return pullHermesImage(image, HERMES_IMAGE_PLATFORM, (name, platform, onRecord) =>
        dockerPull(name, platform, (record) => onRecord(record as DockerPullRecord)));
}


// Docker's default stop timeout (10 s) SIGKILLs a gateway mid-drain and leaves
// `unknown` turns behind. The gateway exits ~20 s after its drain
// (agent.restart_drain_timeout 30 → ~50.5 s measured), the in-container
// supervisor SIGKILLs it at 55 s, and 75 s leaves the bridge time to flush.
export const HERMES_STOP_TIMEOUT_SECONDS = 75;
// A warm gateway is ~300 MiB, the bridge ~50 MiB, and a browser tool session
// needs headroom on top.
const HERMES_MEMORY_BYTES = 1024 * 1024 * 1024;
const HERMES_NANO_CPUS = 1_500_000_000;

export type SetupOutput = { command: string; stdout: string; stderr: string; exitCode: number | null };

// Provider -> the env var the runtime looks for its LLM API key under. The
// entrypoint writes it into the profile .env, which wins over the process env.
const PROVIDER_ENV_VAR: Record<string, string> = {
    openai: "OPENAI_API_KEY",
    anthropic: "ANTHROPIC_API_KEY",
    google: "GOOGLE_API_KEY",
    openrouter: "OPENROUTER_API_KEY",
    grok: "GROK_API_KEY",
    deepseek: "DEEPSEEK_API_KEY",
    // Hermes' copilot provider reads COPILOT_GITHUB_TOKEN first (then GH_TOKEN, GITHUB_TOKEN).
    [COPILOT_PROVIDER]: COPILOT_TOKEN_ENV,
    // Hermes' "custom" provider authenticates with OPENAI_API_KEY (its docs: custom endpoints).
    [CUSTOM_LLM_PROVIDER]: "OPENAI_API_KEY",
};

type AgentRow = typeof agents.$inferSelect;

// Role doctrine for the bridge (env at start; read live by newer bridges).
export { buildAgentInstructions };

/**
 * Factors out the token-mint-and-store logic previously inlined in
 * setup-local/route.ts: a raw bearer token handed to the agent runtime, only
 * its sha256 hash is ever persisted (lib/agent-runtime-tokens.ts).
 */
export async function mintAgentSetupToken(companyId: string, safeName: string, agentId?: string | null): Promise<{ rawToken: string; tokenHash: string }> {
    if (agentId) {
        const [row] = await db.select({ operatingState: agents.operatingState }).from(agents).where(and(
            eq(agents.id, agentId), eq(agents.companyId, companyId), isNull(agents.deletedAt),
        )).limit(1);
        if (row?.operatingState === "deactivated") {
            throw Object.assign(new Error("This agent is deactivated. Reactivate it before it can act."), { code: "agent_deactivated", status: 403 });
        }
    }
    // Bind the runtime token to its agent so it cannot act as a sibling.
    return mintAgentRuntimeToken({ companyId, agentId: agentId || null, name: `${safeName}${LOCAL_SETUP_TOKEN_SUFFIX}` });
}

/**
 * Revoke an agent's managed-runtime setup tokens. With `keepTokenHash`, every
 * one except that token (the one the new container holds): a recreated
 * container must not leave its predecessor's credential live. With
 * `onlyTokenHash`, just that token (a mint whose container never started).
 * Returns how many tokens were revoked.
 */
export async function revokeAgentSetupTokens(
    agentId: string,
    opts: { keepTokenHash?: string; onlyTokenHash?: string } = {},
): Promise<number> {
    return revokeAgentRuntimeTokens(agentId, { nameLike: `%${LOCAL_SETUP_TOKEN_SUFFIX}`, ...opts });
}

export type ProvisionHermesContainerInput = {
    agent: AgentRow;
    apiToken: string;
    safeName: string;
    role: string;
    /** Runtime image to run. Defaults to HERMES_IMAGE (this release's pinned tag). */
    image?: string;
    /** The caller already made the image available (recreate pulls before stopping the old container). */
    imageReady?: boolean;
    /** Test seam: replace Docker/network calls without touching the real daemon. */
    deps?: Partial<ProvisionHermesDeps>;
};

export type ProvisionHermesContainerResult = {
    success: boolean;
    message: string;
    outputs: SetupOutput[];
    containerId?: string;
    containerName?: string;
};

type CreateHermesContainerOpts = {
    image: string;
    name: string;
    env: string[];
    networkMode: string;
    mounts: ContainerMount[];
    agentId: string;
    /** "host:ip" entries for /etc/hosts. */
    extraHosts?: string[];
};

/**
 * Engine API create call for a managed runtime. Unlike the generic
 * createContainer() it sets StopTimeout (the drain chain needs 75 s) and
 * labels the container so Watchtower leaves it alone: managed runtimes are
 * pinned to the app's release and rolled by the app's own update.
 */
export type ProvisionHermesDeps = {
    getOwnNetworkAndAppHostname: typeof getOwnNetworkAndAppHostname;
    fetch: typeof fetch;
    dockerVolumeCreate: typeof dockerVolumeCreate;
    createHermesContainer: (opts: CreateHermesContainerOpts) => Promise<string>;
    startContainer: typeof startContainer;
    stopContainer: typeof stopContainer;
    removeContainer: typeof removeContainer;
};

async function createHermesContainer(opts: CreateHermesContainerOpts): Promise<string> {
    const body = {
        Image: opts.image,
        Env: opts.env,
        StopSignal: "SIGTERM",
        StopTimeout: HERMES_STOP_TIMEOUT_SECONDS,
        Labels: {
            "org.emperorclaw.managed-runtime": "hermes",
            "org.emperorclaw.agent-id": opts.agentId,
            "com.centurylinklabs.watchtower.enable": "false",
        },
        HostConfig: {
            RestartPolicy: { Name: "unless-stopped" },
            NetworkMode: opts.networkMode,
            Memory: HERMES_MEMORY_BYTES,
            NanoCpus: HERMES_NANO_CPUS,
            ...(opts.extraHosts?.length ? { ExtraHosts: opts.extraHosts } : {}),
            Mounts: opts.mounts.map((mount) => ({
                Type: mount.type,
                Source: mount.source,
                Target: mount.target,
                ReadOnly: mount.readOnly ?? false,
            })),
        },
    };
    const { code, data } = await dockerCall("POST", `/containers/create?name=${encodeURIComponent(opts.name)}`, body);
    if (code !== 201) {
        throw new Error(`createContainer HTTP ${code}: ${JSON.stringify(data).slice(0, 200)}`);
    }
    return (data as { Id: string }).Id;
}

/**
 * Make `image` available locally. If the registry pull fails (no network,
 * transient registry hiccup, tag not published) fall back to a matching image
 * already cached locally — e.g. a self-hoster who built their own runtime
 * image, or this exact tag built locally before being pushed.
 */
async function ensureHermesImage(image: string, outputs: SetupOutput[]): Promise<{ ok: true } | { ok: false; message: string }> {
    try {
        const msg = await pullHermesRuntimeImage(image);
        outputs.push({ command: `docker pull ${image}`, stdout: msg, stderr: "", exitCode: 0 });
        return { ok: true };
    } catch (err) {
        const msg = err instanceof Error ? err.message : "Unknown error";
        const hasLocal = await imageExists(image).catch(() => false);
        if (hasLocal) {
            outputs.push({ command: `docker pull ${image}`, stdout: "", stderr: `Warning: pull failed (${msg}) — using image already cached locally`, exitCode: 0 });
            return { ok: true };
        }
        outputs.push({ command: `docker pull ${image}`, stdout: "", stderr: msg, exitCode: 1 });
        const hint = HERMES_IMAGE_OVERRIDE ? "" : " Runtime images are published per release; a development build needs EMPEROR_CLAW_HERMES_IMAGE pointing at a locally built image.";
        return { ok: false, message: `Image pull failed and no local copy of ${image} exists: ${msg}.${hint}` };
    }
}

/**
 * Docker orchestration for a sibling Hermes container built from the agent's
 * *current* DB row. Stores containerId/containerName as soon as the container
 * exists (before a start or stop can fail), so the reconciler can always find
 * and stop it. Callers still persist status and cleanup after the result.
 *
 * Designed to be fully re-runnable: creation, image updates, key rotation,
 * and crash repair all funnel through this same function (stop+remove the
 * old container, then call this again).
 */
export async function provisionHermesContainer(
    input: ProvisionHermesContainerInput
): Promise<ProvisionHermesContainerResult> {
    const { agent, apiToken, safeName, role } = input;
    if (agent.operatingState === "deactivated") {
        return { success: false, message: `${agent.name} is deactivated. Reactivate it before setting up its runtime.`, outputs: [] };
    }
    const image = input.image || HERMES_IMAGE;
    const outputs: SetupOutput[] = [];

    try {
        // 1. Resolve LLM API key + provider env var (never throws — degrades
        // to "no key" with a warning line so the agent still gets created).
        let llmApiKeyEnv: string | null = null;
        let llmApiKeyValue: string | null = null;
        let llmBaseUrl: string | null = null;
        const customEndpoint = agent.llmProvider === CUSTOM_LLM_PROVIDER;

        if (agent.llmApiKeyEncrypted) {
            try {
                const secret = parseLlmSecret(decryptSecretPayload(agent.llmApiKeyEncrypted));
                llmBaseUrl = secret.baseUrl;
                if (secret.apiKey) {
                    llmApiKeyValue = secret.apiKey;
                } else if (!customEndpoint) {
                    outputs.push({ command: "decrypt-llm-key", stdout: "", stderr: "Warning: stored key payload had no apiKey field", exitCode: 0 });
                }
            } catch (err) {
                const msg = err instanceof Error ? err.message : "Unknown error";
                outputs.push({ command: "decrypt-llm-key", stdout: "", stderr: `Warning: failed to decrypt LLM API key: ${msg}`, exitCode: 0 });
            }
        } else {
            outputs.push({ command: "decrypt-llm-key", stdout: "No LLM API key provided — the agent will be created but the bridge cannot call the LLM until a key is set (see key rotation / recreate-runtime).", stderr: "", exitCode: 0 });
        }

        if (llmApiKeyValue) {
            const envVarName = agent.llmProvider ? PROVIDER_ENV_VAR[agent.llmProvider] : undefined;
            if (envVarName) {
                llmApiKeyEnv = envVarName;
            } else {
                outputs.push({ command: "resolve-llm-provider", stdout: "", stderr: `Warning: llmProvider "${agent.llmProvider ?? ""}" is unset or unrecognized — the decrypted key will not be injected`, exitCode: 0 });
            }
        }

        // 2. Reachability probe: prefer container-network hostname, fall back
        // to the public URL with a warning if the probe fails.
        const ownNetwork = await (input.deps?.getOwnNetworkAndAppHostname ?? getOwnNetworkAndAppHostname)();
        let networkMode = ownNetwork.networkMode;
        let appHostname = ownNetwork.appHostname;
        const appPort = ownNetwork.appPort;

        const networkSetting = resolveAgentNetworkSetting(process.env.EMPEROR_AGENT_NETWORK);
        const dockerAvailable = isDocker() && fs.existsSync(DOCKER_SOCKET);
        if (networkSetting.mode !== "legacy" && dockerAvailable) {
            let stayOnAppNetwork = false;
            if (customEndpoint) {
                const endpointHost = llmEndpointHost(llmBaseUrl);
                if (endpointHost) {
                    const conflict = await findEndpointConflict(llmBaseUrl, ownNetwork.networkMode);
                    if (conflict.conflict) {
                        stayOnAppNetwork = true;
                        const detail = conflict.checked && conflict.container
                            ? `host "${endpointHost}" is container "${conflict.container}" on network "${ownNetwork.networkMode}"`
                            : `could not verify host "${endpointHost}" against network "${ownNetwork.networkMode}"`;
                        outputs.push({
                            command: "resolve-agent-network",
                            stdout: "",
                            stderr: `Warning: custom LLM endpoint ${detail}; the agent stays on the app network`,
                            exitCode: 0,
                        });
                    }
                }
            }
            if (!stayOnAppNetwork) {
                try {
                    const agentNetwork = await ensureAgentNetwork();
                    if (agentNetwork) {
                        networkMode = agentNetwork;
                        appHostname = AGENT_APP_ALIAS;
                        outputs.push({ command: "resolve-agent-network", stdout: agentNetwork, stderr: "", exitCode: 0 });
                    }
                } catch (err) {
                    const msg = err instanceof Error ? err.message : "Unknown error";
                    outputs.push({
                        command: "resolve-agent-network",
                        stdout: "",
                        stderr: `Warning: agent network unavailable (${msg}) — using the app network`,
                        exitCode: 0,
                    });
                }
            }
        }

        let emperorUrl = `http://${appHostname}:${appPort}`;
        try {
            const res = await (input.deps?.fetch ?? fetch)(`${emperorUrl}/api/health`, { signal: AbortSignal.timeout(3000) });
            outputs.push({ command: `probe ${emperorUrl}/api/health`, stdout: `HTTP ${res.status}`, stderr: "", exitCode: res.ok ? 0 : 1 });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
        } catch (err) {
            const msg = err instanceof Error ? err.message : "Unknown error";
            const fallback = process.env.NEXTAUTH_URL || "http://localhost:3000";
            outputs.push({ command: `probe ${emperorUrl}/api/health`, stdout: "", stderr: `Warning: reachability probe failed (${msg}) — falling back to ${fallback}`, exitCode: 0 });
            emperorUrl = fallback;
        }

        // 3. Pull the pinned Hermes runtime image (or use a local copy).
        if (!input.imageReady) {
            const pulled = await ensureHermesImage(image, outputs);
            if (!pulled.ok) return { success: false, message: pulled.message, outputs };
        }

        // 4. Build env + create + start the sibling container.
        const containerName = hermesContainerName(safeName, agent.id);
        const env = [
            `EMPEROR_CLAW_API_URL=${emperorUrl}`,
            `EMPEROR_CLAW_API_TOKEN=${apiToken}`,
            `EMPEROR_CLAW_AGENT_NAME=${safeName}`,
            `EMPEROR_CLAW_AGENT_ID=${agent.id}`,
            `EMPEROR_CLAW_AGENT_ROLE=${role}`,
            `EMPEROR_CLAW_RUNTIME_ID=hermes-${safeName}-${agent.id.slice(0, 8)}-1`,
            // Bridge 0.9 settings (design 5.7). The entrypoint also exports
            // EMPEROR_CLAW_HERMES_GATEWAY=managed; it is set here so the
            // container's own environment says what it is.
            `EMPEROR_CLAW_HERMES_GATEWAY=managed`,
            `EMPEROR_CLAW_HERMES_TOOLSETS=emperor-claw,web,terminal,code_execution`,
            `EMPEROR_CLAW_HERMES_TURN_TIMEOUT_SECONDS=0`,
            `EMPEROR_CLAW_HERMES_TURN_IDLE_TIMEOUT_SECONDS=900`,
            // Profile config.yaml defaults. entrypoint.sh applies each
            // `key=value` line on every start (then hard-applies the gateway
            // topology keys), so recreates re-apply them idempotently. See
            // hermes-profile-defaults.ts for why each key is set.
            `${HERMES_CONFIG_DEFAULTS_ENV}=${hermesConfigDefaultsEnvValue()}`,
        ];
        const agentInstructions = buildAgentInstructions(agent.doctrineJson);
        if (agentInstructions) {
            env.push(`EMPEROR_CLAW_AGENT_INSTRUCTIONS=${agentInstructions}`);
        }
        // Tells entrypoint.sh which provider/model to configure the profile
        // for — a cloned profile otherwise inherits whatever the base image's
        // default profile has, regardless of the key we inject.
        if (agent.llmProvider) {
            env.push(`EMPEROR_CLAW_LLM_PROVIDER=${agent.llmProvider}`);
        }
        if (agent.llmModel) {
            env.push(`EMPEROR_CLAW_LLM_MODEL=${agent.llmModel}`);
        }
        if (llmApiKeyEnv && llmApiKeyValue) {
            env.push(`${llmApiKeyEnv}=${llmApiKeyValue}`);
        }
        // A custom OpenAI-compatible endpoint: entrypoint.sh points the profile's
        // model at it. host.docker.internal resolves on Docker Desktop already; on
        // Linux it needs the host-gateway entry, so a model server on the host
        // (Ollama, LM Studio) is reachable the same way everywhere. Only an
        // endpoint on that exact host gets the entry: no other agent container
        // is given a route to the host.
        let extraHosts: string[] | undefined;
        if (customEndpoint) {
            if (llmBaseUrl) env.push(`EMPEROR_CLAW_LLM_BASE_URL=${llmBaseUrl}`);
            else outputs.push({ command: "resolve-llm-endpoint", stdout: "", stderr: "Warning: custom provider without a stored base URL; the agent cannot reach a model until one is set", exitCode: 0 });
            if (llmEndpointHost(llmBaseUrl) === DOCKER_HOST_ALIAS) extraHosts = [`${DOCKER_HOST_ALIAS}:host-gateway`];
        }

        // Persist the agent's Hermes profile (state.db sessions, config, the
        // bridge's <profile>/emperor/ state) across container recreates
        // (recreate-runtime, image updates). A named volume survives
        // `docker rm`, so a recreated container keeps its `seen`/`lastSeenAt`
        // state instead of re-offering and re-running stale turns. If the
        // volume cannot be created we degrade to an ephemeral home with a
        // warning rather than failing provisioning.
        const volumeName = hermesVolumeName(safeName, agent.id);
        let mounts: ContainerMount[] = [];
        try {
            await (input.deps?.dockerVolumeCreate ?? dockerVolumeCreate)(volumeName);
            mounts = [{ type: "volume", source: volumeName, target: "/home/hermes/.hermes/profiles" }];
            // Where bridge 0.3 kept its (v1) state on this volume. Bridge 0.9
            // keeps v2 state per profile and imports this file once.
            env.push(`EMPEROR_CLAW_HERMES_STATE_PATH=/home/hermes/.hermes/profiles/emperor-bridge-state.json`);
            outputs.push({ command: `docker volume ensure ${volumeName}`, stdout: "Ready", stderr: "", exitCode: 0 });
        } catch (err) {
            const msg = err instanceof Error ? err.message : "Unknown error";
            outputs.push({ command: `docker volume ensure ${volumeName}`, stdout: "", stderr: `Warning: ${msg} — Hermes home will not persist across recreates`, exitCode: 0 });
        }

        let containerId: string;
        try {
            containerId = await (input.deps?.createHermesContainer ?? createHermesContainer)({
                image,
                name: containerName,
                env,
                networkMode,
                mounts,
                agentId: agent.id,
                extraHosts,
            });
            outputs.push({ command: `docker create ${containerName} (${image})`, stdout: containerId.slice(0, 12), stderr: "", exitCode: 0 });
        } catch (err) {
            const msg = err instanceof Error ? err.message : "Unknown error";
            outputs.push({ command: `docker create ${containerName}`, stdout: "", stderr: msg, exitCode: 1 });
            return { success: false, message: `Container create failed: ${msg}`, outputs };
        }
        // Store the container as soon as it exists: if deactivation lands now,
        // a start or stop fails below, the reconciler can still find it.
        await db.update(agents).set({ containerId, containerName }).where(and(
            eq(agents.id, agent.id), eq(agents.companyId, agent.companyId),
        ));

        const readState = async (): Promise<string | null> => {
            const [row] = await db.select({ operatingState: agents.operatingState }).from(agents).where(and(
                eq(agents.id, agent.id), isNull(agents.deletedAt),
            )).limit(1);
            return row?.operatingState ?? null;
        };
        // Deactivation while the image was pulling or the container created:
        // never start it. Remove the unstarted container so nothing lingers.
        if ((await readState()) === "deactivated") {
            await markRuntimeRecreate(agent.id).catch(() => undefined);
            try {
                if (input.deps?.removeContainer) await input.deps.removeContainer(containerId, true);
                else await removeContainer(containerId, true);
                await db.update(agents).set({ containerId: null, containerName: null }).where(and(
                    eq(agents.id, agent.id), eq(agents.companyId, agent.companyId),
                ));
            } catch { /* leave containerId set so the reconciler can remove/stop it */ }
            outputs.push({ command: `docker start ${containerId.slice(0, 12)}`, stdout: "", stderr: "Agent deactivated while provisioning", exitCode: 1 });
            return { success: false, message: `${agent.name} is deactivated. Reactivate it before setting up its runtime.`, outputs };
        }
        try {
            if (input.deps?.startContainer) await input.deps.startContainer(containerId);
            else await startContainer(containerId);
            outputs.push({ command: `docker start ${containerId.slice(0, 12)}`, stdout: "Started", stderr: "", exitCode: 0 });
        } catch (err) {
            const msg = err instanceof Error ? err.message : "Unknown error";
            outputs.push({ command: `docker start ${containerId.slice(0, 12)}`, stdout: "", stderr: msg, exitCode: 1 });
            return { success: false, message: `Container start failed: ${msg}`, outputs };
        }
        // Deactivated right as the container started: stop it again after the fact.
        if ((await readState()) === "deactivated") {
            await markRuntimeRecreate(agent.id).catch(() => undefined);
            try {
                if (input.deps?.stopContainer) await input.deps.stopContainer(containerId, HERMES_STOP_TIMEOUT_SECONDS);
                else await stopContainer(containerId, HERMES_STOP_TIMEOUT_SECONDS);
                outputs.push({ command: `docker stop ${containerId.slice(0, 12)}`, stdout: "Stopped", stderr: "", exitCode: 0 });
            } catch (err) {
                const msg = err instanceof Error ? err.message : "Unknown error";
                outputs.push({ command: `docker stop ${containerId.slice(0, 12)}`, stdout: "", stderr: `Warning: ${msg}`, exitCode: 0 });
                return { success: false, message: `${agent.name} was deactivated while its runtime was starting, and the container could not be stopped: ${msg}`, outputs };
            }
            return { success: false, message: `${agent.name} was deactivated while its runtime was starting; its runtime was stopped.`, outputs };
        }

        await clearRuntimeRecreate(agent.id).catch(() => undefined);
        await clearRuntimeStartFailure(agent.id).catch(() => undefined);
        return {
            success: true,
            // Started is not connected: the agent shows Online once Hermes checks in.
            message: `${agent.name}'s runtime started. It shows Online once it connects (usually under a minute).`,
            outputs,
            containerId,
            containerName,
        };
    } catch (err) {
        const msg = err instanceof Error ? err.message : "Unknown error";
        outputs.push({ command: "provisionHermesContainer", stdout: "", stderr: msg, exitCode: 1 });
        return { success: false, message: `Provisioning failed: ${msg}`, outputs };
    }
}

// One app process owns the Docker socket, so in-process maps are enough to
// keep one recreate or start per agent at a time. They live on globalThis:
// Next.js bundles instrumentation (the stop sweep, the boot reconciler) and
// route handlers separately, so each would otherwise hold its own copy.
type RuntimeFlights = {
    recreates: Map<string, { image: string; promise: Promise<ProvisionHermesContainerResult> }>;
    starts: Map<string, { startedAt: number; promise: Promise<AgentRuntimeOutcome> }>;
};
const flightsHolder = globalThis as unknown as { __emperorRuntimeFlights?: RuntimeFlights };
const runtimeFlights = (flightsHolder.__emperorRuntimeFlights ??= { recreates: new Map(), starts: new Map() });
const recreatesInFlight = runtimeFlights.recreates;
const startsInFlight = runtimeFlights.starts;

/** Test inspection: how many recreate and start flights are in flight. */
export function inFlightRuntimeWork(): { recreates: number; starts: number } {
    return { recreates: recreatesInFlight.size, starts: startsInFlight.size };
}

/**
 * Run one local container start per agent at a time. A caller that must start
 * again after a stop (`afterStopAt`) waits for an earlier start that began
 * before the stop ended, then runs its own start: the earlier one may have
 * started a container that the stop has since stopped. A caller that joined a
 * start that did not succeed runs its own once: that start may have failed for
 * a reason the caller has since removed (a deactivation, now undone).
 */
export function shareRuntimeStart(
    agentId: string,
    run: () => Promise<AgentRuntimeOutcome>,
    opts: { afterStopAt?: number; joinedFailure?: boolean } = {},
): Promise<AgentRuntimeOutcome> {
    const existing = startsInFlight.get(agentId);
    if (existing) {
        const mustStartAgain = opts.afterStopAt !== undefined && existing.startedAt <= opts.afterStopAt;
        if (!mustStartAgain) {
            if (opts.joinedFailure) return existing.promise;
            const again = (): Promise<AgentRuntimeOutcome> => shareRuntimeStart(agentId, run, { ...opts, joinedFailure: true });
            return existing.promise.then((outcome: AgentRuntimeOutcome) => (outcome.action === "failed" || outcome.action === "none" ? again() : outcome), again);
        }
        return existing.promise.catch(() => undefined).then(() => shareRuntimeStart(agentId, run, opts));
    }
    const flight = {} as { startedAt: number; promise: Promise<AgentRuntimeOutcome> };
    flight.startedAt = Date.now();
    flight.promise = run().finally(() => {
        if (startsInFlight.get(agentId) === flight) startsInFlight.delete(agentId);
    });
    startsInFlight.set(agentId, flight);
    return flight.promise;
}

export type RecreateHermesDeps = {
    ensureImage?: (image: string, outputs: SetupOutput[]) => Promise<{ ok: true } | { ok: false; message: string }>;
    stop?: (containerId: string, timeoutSec: number) => Promise<void>;
    remove?: (containerId: string, force: boolean) => Promise<void>;
    provision?: typeof provisionHermesContainer;
};

/**
 * Shared "recreate this agent's runtime" primitive: stop+remove any existing
 * sibling container (best-effort), re-provision from the current DB row with
 * a fresh setup token, then revoke the previous container's token. Backs the
 * standalone recreate-runtime route AND the Hermes-image-update step in the
 * self-update flow (ops/update/route.ts) — one code path, not duplicated
 * orchestration logic.
 *
 * The stop waits up to HERMES_STOP_TIMEOUT_SECONDS so in-flight turns drain
 * instead of ending `unknown`.
 */
export async function recreateHermesContainer(
    agentId: string,
    opts: { image?: string; deps?: Partial<RecreateHermesDeps>; joinedFailure?: boolean } = {},
): Promise<ProvisionHermesContainerResult> {
    const image = opts.image || HERMES_IMAGE;
    const existing = recreatesInFlight.get(agentId);
    if (existing) {
        if (existing.image === image) {
            if (opts.joinedFailure) return existing.promise;
            // Joined a recreate that did not succeed: run our own once (see shareRuntimeStart).
            const joined = await existing.promise.catch(() => null);
            return joined?.success ? joined : recreateHermesContainer(agentId, { ...opts, joinedFailure: true });
        }
        // A recreate for another image is running: let it settle, then run ours.
        await existing.promise.catch(() => undefined);
        return recreateHermesContainer(agentId, opts);
    }
    const flight = {} as { image: string; promise: Promise<ProvisionHermesContainerResult> };
    flight.image = image;
    flight.promise = recreateHermesContainerNow(agentId, image, opts.deps ?? {}).finally(() => {
        if (recreatesInFlight.get(agentId) === flight) recreatesInFlight.delete(agentId);
    });
    recreatesInFlight.set(agentId, flight);
    return flight.promise;
}

async function recreateHermesContainerNow(
    agentId: string,
    image: string,
    deps: Partial<RecreateHermesDeps>,
): Promise<ProvisionHermesContainerResult> {
    const [agent] = await db.select().from(agents).where(
        and(eq(agents.id, agentId), isNull(agents.deletedAt))
    ).limit(1);

    if (!agent) {
        return { success: false, message: "Agent not found", outputs: [] };
    }
    if (agent.operatingState === "deactivated") {
        return { success: false, message: `${agent.name} is deactivated. Reactivate it before recreating its runtime.`, outputs: [] };
    }

    const outputs: SetupOutput[] = [];
    const stop = deps.stop ?? stopContainer;
    const remove = deps.remove ?? removeContainer;
    const provision = deps.provision ?? provisionHermesContainer;

    // Pull BEFORE touching the running container: if the image is not
    // available, the agent keeps its current runtime instead of losing it.
    const pulled = await (deps.ensureImage ?? ensureHermesImage)(image, outputs);
    if (!pulled.ok) {
        return { success: false, message: `${pulled.message} The current runtime was left running.`, outputs };
    }

    // Revoke the old container's token only once that container is known to be
    // gone; otherwise a still-running predecessor would lose its credential
    // while the replacement failed to take over.
    let previousGone = true;
    let oldRemoved = false;

    if (agent.containerId) {
        try {
            await stop(agent.containerId, HERMES_STOP_TIMEOUT_SECONDS);
            outputs.push({ command: `docker stop ${agent.containerId.slice(0, 12)}`, stdout: "Stopped", stderr: "", exitCode: 0 });
        } catch (err) {
            const msg = err instanceof Error ? err.message : "Unknown error";
            outputs.push({ command: `docker stop ${agent.containerId.slice(0, 12)}`, stdout: "", stderr: `Warning: ${msg}`, exitCode: 0 });
        }
        try {
            await remove(agent.containerId, true);
            oldRemoved = true;
            outputs.push({ command: `docker rm ${agent.containerId.slice(0, 12)}`, stdout: "Removed", stderr: "", exitCode: 0 });
        } catch (err) {
            const msg = err instanceof Error ? err.message : "Unknown error";
            // removeContainer() already treats 404 as success; a manually removed
            // container must still count as gone so its token gets revoked.
            previousGone = /\b404\b|No such container/i.test(msg);
            oldRemoved = previousGone;
            outputs.push({ command: `docker rm ${agent.containerId.slice(0, 12)}`, stdout: "", stderr: `Warning: ${msg}`, exitCode: 0 });
        }
    }

    const safeName = hermesSafeName(agent.name);
    const role = agent.role || "operator";
    const { rawToken, tokenHash } = await mintAgentSetupToken(agent.companyId, safeName, agent.id);

    // The image was pulled above; pulling it again only repeated the registry round trip.
    const result = await provision({ agent, apiToken: rawToken, safeName, role, image, imageReady: true });
    result.outputs = [...outputs, ...result.outputs];

    try {
        let revoked = 0;
        if (!result.success) {
            revoked = await revokeAgentSetupTokens(agent.id, { onlyTokenHash: tokenHash });
        } else if (previousGone) {
            revoked = await revokeAgentSetupTokens(agent.id, { keepTokenHash: tokenHash });
        }
        const what = result.success ? "previous runtime token(s)" : "unused new runtime token";
        result.outputs.push({ command: "revoke-runtime-tokens", stdout: `Revoked ${revoked} ${what}`, stderr: "", exitCode: 0 });
    } catch (err) {
        const msg = err instanceof Error ? err.message : "Unknown error";
        result.outputs.push({ command: "revoke-runtime-tokens", stdout: "", stderr: `Warning: ${msg}`, exitCode: 0 });
    }

    if (result.success && result.containerId) {
        await db.update(agents).set({
            containerId: result.containerId,
            containerName: result.containerName,
            // Container start is not a runtime heartbeat. Keep onboarding and
            // chat readiness honest until Hermes itself checks in.
            status: "offline",
        }).where(eq(agents.id, agentId));
    }
    if (!result.success && oldRemoved) {
        const [current] = await db.select({ operatingState: agents.operatingState, deletedAt: agents.deletedAt }).from(agents)
            .where(eq(agents.id, agentId)).limit(1);
        if (current && !current.deletedAt && current.operatingState === "deactivated") {
            await markRuntimeRecreate(agentId).catch(() => undefined);
        }
    }
    await recordRuntimeSetup(agentId, result).catch(() => undefined);

    return result;
}

/**
 * Remember the outcome of a provisioning attempt, so an agent whose container
 * never started says "setup failed" (with the reason and a retry) instead of
 * "starting up" forever. Merged with jsonb `||`: other metadata keys stay.
 */
export async function recordRuntimeSetup(agentId: string, result: Pick<ProvisionHermesContainerResult, "success" | "message">): Promise<void> {
    const record: RuntimeSetupRecord = { status: result.success ? "started" : "failed", message: result.message.slice(0, 500), at: new Date().toISOString() };
    await db.update(agents)
        .set({ metadataJson: sql`COALESCE(${agents.metadataJson}, '{}'::jsonb) || ${JSON.stringify({ runtimeSetup: record })}::jsonb` })
        .where(eq(agents.id, agentId));
}

// ---- Deactivated managed containers: bounded stop retries from the lifecycle monitor ----

const DEACTIVATED_STOP_BATCH_SIZE = 10;
let deactivatedStopSweepRunning = false;
let deactivatedStopCursor: string | null = null;

async function clearRuntimeStopFailure(agentId: string): Promise<void> {
    await db.update(agents).set({
        metadataJson: sql`COALESCE(${agents.metadataJson}, '{}'::jsonb) || ${JSON.stringify({ runtimeStop: null })}::jsonb`,
    }).where(eq(agents.id, agentId));
}

async function recordRuntimeStartFailure(agentId: string, message: string): Promise<void> {
    const runtimeStart = { failed: true, message: message.slice(0, 500), at: new Date().toISOString() };
    await db.update(agents).set({
        metadataJson: sql`COALESCE(${agents.metadataJson}, '{}'::jsonb) || ${JSON.stringify({ runtimeStart })}::jsonb`,
    }).where(eq(agents.id, agentId));
}

async function clearRuntimeStartFailure(agentId: string): Promise<void> {
    await db.update(agents).set({
        metadataJson: sql`COALESCE(${agents.metadataJson}, '{}'::jsonb) || ${JSON.stringify({ runtimeStart: null })}::jsonb`,
    }).where(eq(agents.id, agentId));
}

async function markRuntimeRecreate(agentId: string): Promise<void> {
    await db.update(agents).set({
        metadataJson: sql`COALESCE(${agents.metadataJson}, '{}'::jsonb) || ${JSON.stringify({ runtimeRecreate: true })}::jsonb`,
    }).where(eq(agents.id, agentId));
}

async function clearRuntimeRecreate(agentId: string): Promise<void> {
    await db.update(agents).set({
        metadataJson: sql`COALESCE(${agents.metadataJson}, '{}'::jsonb) || ${JSON.stringify({ runtimeRecreate: null })}::jsonb`,
    }).where(eq(agents.id, agentId));
}

export type DeactivatedStopSweepResult = {
    checked: number;
    stopped: number;
    failed: number;
    restarted: number;
    restartFailed: number;
    skipped: "in_progress" | "no_docker" | null;
};
export type DeactivatedStopRestartOutcome = AgentRuntimeOutcome;
export type DeactivatedStopDeps = {
    stop?: (containerId: string, timeoutSec: number) => Promise<void>;
    /** Test seam and hook: the reactivation path that starts a container again. */
    restartRuntime?: (agentId: string) => Promise<DeactivatedStopRestartOutcome>;
    inspect?: (containerId: string) => Promise<{ code: number; data: unknown }>;
    sleep?: (ms: number) => Promise<void>;
    /** Forwarded to the default restart's start path. */
    startDeps?: StartAgentRuntimeDeps;
};
export type DeactivatedStopOutcome =
    | { action: "skipped" }
    | { action: "failed"; message: string }
    | { action: "stopped"; restart: DeactivatedStopRestartOutcome };
export type DeactivatedStopSweepDeps = DeactivatedStopDeps;

const STOP_POLL_INTERVAL_MS = 2000;

/** Poll inspect until the container is not running (or gone), for at most HERMES_STOP_TIMEOUT_SECONDS + 15 s. */
async function waitForContainerStopped(
    containerId: string,
    inspect: (containerId: string) => Promise<{ code: number; data: unknown }>,
    sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
    const limitMs = (HERMES_STOP_TIMEOUT_SECONDS + 15) * 1000;
    // Wall clock too: a hung Docker makes each inspect slow, not only the sleeps.
    const deadline = Date.now() + limitMs;
    let elapsed = 0;
    for (;;) {
        let running = true;
        try {
            const { code, data } = await inspect(containerId);
            running = code === 200 && (data as { State?: { Running?: boolean } }).State?.Running === true;
        } catch {
            running = true;
        }
        if (!running) return true;
        if (elapsed >= limitMs || Date.now() >= deadline) return false;
        const wait = Math.min(STOP_POLL_INTERVAL_MS, limitMs - elapsed);
        await sleep(wait);
        elapsed += wait;
    }
}

async function restartAfterReactivation(
    agentId: string,
    name: string,
    deps: DeactivatedStopDeps,
    restartAfter: number,
): Promise<DeactivatedStopRestartOutcome> {
    reconcileLog(`${name} was reactivated while stopping; starting it again`);
    const restartRuntime = deps.restartRuntime ?? (async (id: string) => {
        const { restartReactivatedAgentRuntime } = await import("@/lib/agent-lifecycle");
        return restartReactivatedAgentRuntime(id, { ...deps.startDeps, afterStopAt: restartAfter });
    });
    try {
        const outcome = await restartRuntime(agentId);
        if (outcome.action === "failed") {
            const message = outcome.message ?? "Could not start the container";
            await recordRuntimeStartFailure(agentId, message).catch(() => undefined);
            reconcileLog(`restart ${name} after reactivation failed: ${message}`);
            return { action: "failed", message };
        }
        if (outcome.action === "started" || outcome.action === "queued") {
            await clearRuntimeStartFailure(agentId).catch(() => undefined);
            reconcileLog(`started ${name} again after reactivation`);
        }
        return outcome;
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await recordRuntimeStartFailure(agentId, message).catch(() => undefined);
        reconcileLog(`restart ${name} after reactivation failed: ${message}`);
        return { action: "failed", message };
    }
}

/**
 * Stop one deactivated agent's container, re-reading the state first so a
 * reactivation that landed meanwhile is never stopped. After the stop, a
 * reactivated (and not deleted) agent is started again through the same start
 * path the reactivation uses; a failed restart leaves a retryable record.
 * A stop that throws after a reactivation waits for Docker to finish it and
 * starts the container again once it has stopped.
 */
export async function stopDeactivatedContainer(
    input: { agentId: string; name: string; containerId: string },
    deps: DeactivatedStopDeps = {},
): Promise<DeactivatedStopOutcome> {
    const stop = deps.stop ?? stopContainer;
    const inspect = deps.inspect ?? ((containerId: string) => dockerCall("GET", `/containers/${containerId}/json`));
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const readState = async (): Promise<string | null> => {
        const [row] = await db.select({ operatingState: agents.operatingState }).from(agents)
            .where(and(eq(agents.id, input.agentId), isNull(agents.deletedAt))).limit(1);
        return row?.operatingState ?? null;
    };
    if ((await readState()) !== "deactivated") {
        reconcileLog(`skipped stopping ${input.name}: no longer deactivated`);
        return { action: "skipped" };
    }
    let stopError: string | null = null;
    try {
        await stop(input.containerId, HERMES_STOP_TIMEOUT_SECONDS);
    } catch (err) {
        stopError = err instanceof Error ? err.message : String(err);
    }
    if (stopError !== null) {
        const afterError = await readState();
        // Still deactivated (or deleted): the runtime must stay stopped, so report the failure.
        if (afterError === null || afterError === "deactivated") {
            return { action: "failed", message: stopError };
        }
        reconcileLog(`${input.name} was reactivated while its stop failed; waiting for the container to stop`);
        const stopped = await waitForContainerStopped(input.containerId, inspect, sleep);
        if (!stopped) {
            reconcileLog(`${input.name} is still running after its failed stop; leaving it running`);
            await clearRuntimeStopFailure(input.agentId).catch(() => undefined);
            return { action: "stopped", restart: { action: "none" } };
        }
    } else {
        reconcileLog(`stopped ${input.name} (deactivated)`);
    }
    await clearRuntimeStopFailure(input.agentId).catch(() => undefined);
    const after = await readState();
    if (after === null || after === "deactivated") {
        if (stopError === null && after === "deactivated") {
            await settleStoppedAgent(input.agentId).catch(() => undefined);
        }
        return { action: "stopped", restart: { action: "none" } };
    }
    return { action: "stopped", restart: await restartAfterReactivation(input.agentId, input.name, deps, Date.now()) };
}

/**
 * Retry stopping deactivated agents' local managed containers that still run.
 * Called on every lifecycle tick: one bounded, filtered query (no Docker calls
 * when there are none), a batch limit, and a single in-flight guard so ticks
 * never overlap. Fail-open per agent.
 */
export async function stopDeactivatedManagedContainers(deps: DeactivatedStopSweepDeps = {}): Promise<DeactivatedStopSweepResult> {
    const result: DeactivatedStopSweepResult = { checked: 0, stopped: 0, failed: 0, restarted: 0, restartFailed: 0, skipped: null };
    if (deactivatedStopSweepRunning) {
        result.skipped = "in_progress";
        return result;
    }
    if (!deps.inspect && (!isDocker() || !fs.existsSync(DOCKER_SOCKET))) {
        result.skipped = "no_docker";
        return result;
    }
    deactivatedStopSweepRunning = true;
    try {
        const baseWhere = and(
            isNull(agents.deletedAt),
            isNotNull(agents.containerId),
            eq(agents.provider, "hermes"),
            eq(agents.deploymentMode, "local"),
            eq(agents.operatingState, "deactivated"),
        );
        const selectBatch = (after: string | null, limit: number) => db
            .select({ id: agents.id, name: agents.name, containerId: agents.containerId })
            .from(agents)
            .where(after === null ? baseWhere : and(baseWhere, gt(agents.id, after)))
            .orderBy(asc(agents.id))
            .limit(limit);
        // Rotate through every candidate over successive ticks: a full keyset window on id that
        // wraps around to the start, so a running container past the first batch is never missed
        // for ever and every tick still inspects a full batch when enough candidates exist.
        let candidates = await selectBatch(deactivatedStopCursor, DEACTIVATED_STOP_BATCH_SIZE);
        if (deactivatedStopCursor !== null && candidates.length < DEACTIVATED_STOP_BATCH_SIZE) {
            const fill = await db
                .select({ id: agents.id, name: agents.name, containerId: agents.containerId })
                .from(agents)
                .where(and(baseWhere, lte(agents.id, deactivatedStopCursor)))
                .orderBy(asc(agents.id))
                .limit(DEACTIVATED_STOP_BATCH_SIZE - candidates.length);
            candidates = candidates.concat(fill);
        }
        if (candidates.length === 0) {
            deactivatedStopCursor = null;
            return result;
        }
        deactivatedStopCursor = candidates[candidates.length - 1].id;
        const inspect = deps.inspect ?? ((containerId: string) => dockerCall("GET", `/containers/${containerId}/json`));
        for (const agent of candidates) {
            result.checked += 1;
            try {
                const { code, data } = await inspect(agent.containerId!);
                if (code !== 200) continue;
                if ((data as { State?: { Running?: boolean } }).State?.Running !== true) {
                    await clearRuntimeStopFailure(agent.id).catch(() => undefined);
                    await settleStoppedAgent(agent.id).catch(() => undefined);
                    continue;
                }
                const outcome = await stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: agent.containerId! }, deps);
                if (outcome.action === "failed") {
                    result.failed += 1;
                    reconcileLog(`stop ${agent.name} failed: ${outcome.message}`);
                } else if (outcome.action === "stopped") {
                    result.stopped += 1;
                    if (outcome.restart.action === "failed") result.restartFailed += 1;
                    else if (outcome.restart.action === "started" || outcome.restart.action === "queued") result.restarted += 1;
                }
            } catch (err) {
                reconcileLog(`inspect ${agent.name} failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        return result;
    } finally {
        deactivatedStopSweepRunning = false;
    }
}

// ---- Startup reconciler: roll managed runtimes onto this release's image ----

const RECONCILE_DELAY_MS = 30_000;
let reconcileStarted = false;

export type ReconcileResult = { checked: number; recreated: number; stopped: number; failed: number; skipped: string | null };
export type ReconcileDeps = Pick<DeactivatedStopDeps, "stop" | "inspect" | "sleep" | "startDeps">;

function reconcileLog(message: string): void {
    console.log(`[hermes-reconcile] ${message}`);
}

/**
 * Recreate every managed Hermes container whose image is not this release's
 * pinned runtime image (HERMES_IMAGE). Idempotent: containers already on the
 * image are left alone, so running it on every boot is a no-op once rolled.
 * Serial (one agent at a time) and fail-open per agent. The image is pulled
 * once up front; if it is unavailable, nothing is touched.
 */
export async function reconcileManagedHermesRuntimes(deps: ReconcileDeps = {}): Promise<ReconcileResult> {
    const result: ReconcileResult = { checked: 0, recreated: 0, stopped: 0, failed: 0, skipped: null };
    if (!deps.inspect && (!isDocker() || !fs.existsSync(DOCKER_SOCKET))) {
        result.skipped = "no Docker socket";
        return result;
    }
    const inspect = deps.inspect ?? ((containerId: string) => dockerCall("GET", `/containers/${containerId}/json`));
    const managed = await db.select({ id: agents.id, name: agents.name, containerId: agents.containerId, operatingState: agents.operatingState })
        .from(agents)
        .where(and(
            isNull(agents.deletedAt),
            isNotNull(agents.containerId),
            eq(agents.provider, "hermes"),
            eq(agents.deploymentMode, "local"),
        ));
    const stale: typeof managed = [];
    for (const agent of managed) {
        result.checked += 1;
        try {
            const { code, data } = await inspect(agent.containerId!);
            // A missing container is left to Recreate Runtime: the operator may have removed it.
            if (code !== 200) continue;
            // A deactivated agent's container must not keep running: retry the stop.
            if (agent.operatingState === "deactivated") {
                if ((data as { State?: { Running?: boolean } }).State?.Running === true) {
                    const outcome = await stopDeactivatedContainer({ agentId: agent.id, name: agent.name, containerId: agent.containerId! }, deps);
                    if (outcome.action === "failed") {
                        result.failed += 1;
                        reconcileLog(`stop ${agent.name} failed: ${outcome.message}`);
                    } else if (outcome.action === "stopped") {
                        result.stopped += 1;
                        if (outcome.restart.action === "failed") result.failed += 1;
                    }
                } else {
                    await clearRuntimeStopFailure(agent.id).catch(() => undefined);
                    await settleStoppedAgent(agent.id).catch(() => undefined);
                }
                continue;
            }
            const current = (data as { Config?: { Image?: string } }).Config?.Image;
            if (current !== HERMES_IMAGE) stale.push(agent);
        } catch (err) {
            reconcileLog(`inspect ${agent.name} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    if (stale.length === 0) {
        reconcileLog(`${result.checked} managed runtime(s) already on ${HERMES_IMAGE}${result.stopped ? `, ${result.stopped} stopped for deactivated agents` : ""}`);
        return result;
    }
    const pulled = await ensureHermesImage(HERMES_IMAGE, []);
    if (!pulled.ok) {
        result.skipped = pulled.message;
        reconcileLog(`not rolling ${stale.length} runtime(s): ${pulled.message}`);
        return result;
    }
    for (const agent of stale) {
        reconcileLog(`recreating ${agent.name} on ${HERMES_IMAGE}`);
        try {
            const recreated = await recreateHermesContainer(agent.id, { image: HERMES_IMAGE });
            if (recreated.success) result.recreated += 1;
            else result.failed += 1;
            reconcileLog(`${agent.name}: ${recreated.success ? "ok" : "failed"}: ${recreated.message}`);
        } catch (err) {
            result.failed += 1;
            reconcileLog(`${agent.name}: failed: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    reconcileLog(`done: ${result.recreated} recreated, ${result.failed} failed, ${result.checked} checked`);
    return result;
}

async function managedAgentEndpointMap(): Promise<Record<string, string | null | undefined>> {
    const rows = await db.select({
        containerId: agents.containerId,
        llmProvider: agents.llmProvider,
        llmApiKeyEncrypted: agents.llmApiKeyEncrypted,
    }).from(agents).where(and(
        isNull(agents.deletedAt),
        isNotNull(agents.containerId),
        eq(agents.provider, "hermes"),
        eq(agents.deploymentMode, "local"),
    ));
    const endpoints: Record<string, string | null | undefined> = {};
    for (const row of rows) {
        if (!row.containerId) continue;
        if (row.llmProvider !== CUSTOM_LLM_PROVIDER) {
            endpoints[row.containerId] = null;
            continue;
        }
        // Unknown is not "none": the agent then stays where it can reach its model.
        let baseUrl: string | undefined;
        if (row.llmApiKeyEncrypted) {
            try {
                baseUrl = parseLlmSecret(decryptSecretPayload(row.llmApiKeyEncrypted)).baseUrl ?? undefined;
            } catch {
                baseUrl = undefined;
            }
        }
        endpoints[row.containerId] = baseUrl;
    }
    return endpoints;
}

/**
 * Attach the app to its agents network on every boot, then move existing
 * managed agents off the app's primary network. EMPEROR_CLAW_HERMES_RECONCILE=0
 * still attaches the app but skips moving agents.
 */
export async function setupAgentNetworkOnBoot(): Promise<void> {
    if (!isDocker() || !fs.existsSync(DOCKER_SOCKET)) return;
    let network = await ensureAgentNetwork();
    const automatic = resolveAgentNetworkSetting(process.env.EMPEROR_AGENT_NETWORK).mode !== "legacy";
    // Agents already on that network are offline until the app is back on it.
    for (const delayMs of automatic ? [5_000, 30_000, 120_000] : []) {
        if (network) break;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        network = await ensureAgentNetwork();
    }
    if (!network) return;
    if (process.env.EMPEROR_CLAW_HERMES_RECONCILE === "0") return;

    let primaryNetwork: string;
    try {
        primaryNetwork = (await getOwnNetworkAndAppHostname()).networkMode;
    } catch (err) {
        console.warn(`[agent-network] cannot determine the app's primary network: ${err instanceof Error ? err.message : String(err)}`);
        return;
    }
    if (!primaryNetwork || primaryNetwork === network) return;

    let endpoints: Record<string, string | null | undefined>;
    try {
        endpoints = await managedAgentEndpointMap();
    } catch (err) {
        console.warn(`[agent-network] skipping existing-agent move: cannot read managed agents: ${err instanceof Error ? err.message : String(err)}`);
        return;
    }

    const result = await moveExistingAgentsToAgentNetwork({ network, primaryNetwork, endpoints });
    if (result.moved.length > 0 || result.failed.length > 0) {
        console.log(`[agent-network] moved ${result.moved.length} agent(s) to ${network}; ${result.failed.length} failed`);
    }
}

let agentNetworkBootStarted = false;

export function startAgentNetworkBoot(): void {
    if (agentNetworkBootStarted) return;
    agentNetworkBootStarted = true;
    void setupAgentNetworkOnBoot().catch((err) => {
        console.warn(`[agent-network] boot setup failed: ${err instanceof Error ? err.message : String(err)}`);
    });
}

/**
 * Schedule reconcileManagedHermesRuntimes() once per process, in the
 * background, after a short delay so it never competes with startup or blocks
 * a request. Call it from the server's boot path (src/instrumentation.ts).
 * EMPEROR_CLAW_HERMES_RECONCILE=0 turns it off.
 */
export function startManagedHermesReconciler(delayMs = RECONCILE_DELAY_MS): void {
    if (reconcileStarted || process.env.EMPEROR_CLAW_HERMES_RECONCILE === "0") return;
    reconcileStarted = true;
    let attempt = 0;
    const run = async () => {
        let imageMissing = false;
        try {
            const result = await reconcileManagedHermesRuntimes();
            imageMissing = result.skipped !== null && result.skipped !== "no Docker socket";
        } catch (err) {
            reconcileLog(`aborted: ${err instanceof Error ? err.message : String(err)}`);
        }
        // The runtime image may not be published yet when the app updates first.
        const retryIn = imageMissing ? imageRetryDelayMs(++attempt) : null;
        if (retryIn !== null) {
            reconcileLog(`retrying in ${Math.round(retryIn / 60_000)} min`);
            setTimeout(run, retryIn).unref?.();
        }
    };
    setTimeout(run, delayMs).unref?.();
}

/**
 * Start downloading this release's runtime image in the background on boot,
 * so the first hire does not wait on a ~3.8 GB pull. Provisioning joins the
 * same pull. Skipped without a Docker socket or with EMPEROR_HERMES_PREFETCH=0.
 */
export function startHermesImagePrefetch(): void {
    if (process.env.EMPEROR_HERMES_PREFETCH === "0") return;
    if (!isDocker() || !fs.existsSync(DOCKER_SOCKET)) return;
    let attempt = 0;
    const run = async () => {
        const ready = await prefetchHermesImage({
            image: HERMES_IMAGE,
            platform: HERMES_IMAGE_PLATFORM,
            pull: (name, platform, onRecord) => dockerPull(name, platform, (record) => onRecord(record as DockerPullRecord)),
            imageExists,
        });
        // The runtime image may not be published yet when the app updates first.
        const retryIn = ready ? null : imageRetryDelayMs(++attempt);
        if (retryIn !== null) setTimeout(() => void run(), retryIn).unref?.();
    };
    void run();
}
