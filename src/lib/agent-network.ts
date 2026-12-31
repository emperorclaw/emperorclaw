import { BlockList, isIP } from "node:net";
import fs from "fs";
import {
    DOCKER_SOCKET,
    chooseOwnNetwork,
    dockerCall as defaultDockerCall,
    getOwnContainerId as defaultGetOwnContainerId,
    isDocker,
} from "./docker";
import { llmEndpointHost } from "./llm-endpoint";

export { chooseOwnNetwork };

export const AGENT_NETWORK_ENV = "EMPEROR_AGENT_NETWORK";
export const AGENT_NETWORK_LABEL = "org.emperorclaw.agent-network";
export const AGENT_APP_ALIAS = "emperor-app";
export const AGENT_NETWORK_PREFIX = "emperor-agents-";

export type DockerCall = (method: string, path: string, body?: unknown) => Promise<{ code: number; data: unknown }>;

export type AgentNetworkSetting =
    | { mode: "auto" }
    | { mode: "legacy" }
    | { mode: "custom"; network: string };

export function resolveAgentNetworkSetting(value: string | undefined): AgentNetworkSetting {
    const raw = (value ?? "").trim();
    if (!raw) return { mode: "auto" };
    if (raw.toLowerCase() === "legacy") return { mode: "legacy" };
    return { mode: "custom", network: raw };
}

export function sanitizeAgentNetworkKey(raw: string): string {
    const key = raw
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/g, "-")
        .replace(/^-+|-+$/g, "");
    return key || "default";
}

export function dockerContainerName(info: Record<string, unknown>): string {
    const name = typeof info.Name === "string" ? info.Name : "";
    return name.replace(/^\//, "");
}

/** The app's usual name, also while an update has it renamed. */
function stableName(name: string): string {
    return name.replace(/-(new|previous)$/, "");
}

export function agentNetworkKey(info: Record<string, unknown>): string {
    const config = (info.Config ?? {}) as Record<string, unknown>;
    const labels = (config.Labels ?? {}) as Record<string, unknown>;
    const project = labels["com.docker.compose.project"];
    if (typeof project === "string" && project.trim()) return sanitizeAgentNetworkKey(project);
    return sanitizeAgentNetworkKey(stableName(dockerContainerName(info)) || "default");
}

export function agentNetworkName(info: Record<string, unknown>): string {
    return `${AGENT_NETWORK_PREFIX}${agentNetworkKey(info)}`;
}

export function appNetworkAliases(info: Record<string, unknown>): string[] {
    const actual = dockerContainerName(info);
    const base = stableName(actual);
    return Array.from(new Set([AGENT_APP_ALIAS, base, actual].filter(Boolean)));
}

function containerNetworkNames(info: Record<string, unknown>): string[] {
    const ns = (info.NetworkSettings ?? {}) as Record<string, unknown>;
    const nets = (ns.Networks ?? {}) as Record<string, unknown>;
    return nets && typeof nets === "object" ? Object.keys(nets) : [];
}

function listContainerName(container: Record<string, unknown>): string {
    if (Array.isArray(container.Names)) {
        const first = container.Names.find((name): name is string => typeof name === "string");
        if (first) return first.replace(/^\//, "");
    }
    return dockerContainerName(container);
}

function normalizeHostName(value: string): string {
    let host = value.trim().toLowerCase().replace(/^\//, "");
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    while (host.endsWith(".")) host = host.slice(0, -1);
    return host;
}

function networkAliases(container: Record<string, unknown>, network: string): string[] {
    const ns = (container.NetworkSettings ?? {}) as Record<string, unknown>;
    const nets = (ns.Networks ?? {}) as Record<string, unknown>;
    const entry = (nets[network] ?? {}) as Record<string, unknown>;
    const aliases: string[] = [];
    for (const key of ["Aliases", "DNSNames"]) {
        const values = entry[key];
        if (!Array.isArray(values)) continue;
        for (const value of values) {
            if (typeof value === "string") aliases.push(value);
        }
    }
    return aliases;
}

export function endpointHostMatchesNetwork(
    baseUrl: string | null | undefined,
    containers: Record<string, unknown>[],
    primaryNetwork: string,
): { host: string | null; container: string | null; matchedHost: string | null } {
    const host = llmEndpointHost(baseUrl);
    if (!host) return { host: null, container: null, matchedHost: null };
    for (const container of containers) {
        if (!containerNetworkNames(container).includes(primaryNetwork)) continue;
        const name = listContainerName(container);
        const hosts = new Set<string>();
        if (name) hosts.add(normalizeHostName(name));
        for (const alias of networkAliases(container, primaryNetwork)) {
            const normalized = normalizeHostName(alias);
            if (normalized) hosts.add(normalized);
        }
        if (hosts.has(host)) {
            return { host, container: name || String(container.Id ?? "container"), matchedHost: host };
        }
    }
    return { host, container: null, matchedHost: null };
}

function isAlreadyAttached(code: number, data: unknown): boolean {
    if (code === 409) return true;
    if (code !== 403) return false;
    const text = typeof data === "string" ? data : JSON.stringify(data ?? "");
    return /already (exists|connected)/i.test(text);
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

async function listDockerContainers(call: DockerCall): Promise<Record<string, unknown>[] | null> {
    const { code, data } = await call("GET", "/containers/json?all=1");
    if (code !== 200 || !Array.isArray(data)) return null;
    return data as Record<string, unknown>[];
}

/**
 * The container list reports `Aliases: null` for every network, so a Compose
 * service name (`ollama`) is only visible by inspecting each container.
 */
async function withNetworkAliases(
    call: DockerCall,
    containers: Record<string, unknown>[],
    network: string,
): Promise<Record<string, unknown>[] | null> {
    const result: Record<string, unknown>[] = [];
    for (const container of containers) {
        if (!containerNetworkNames(container).includes(network)) continue;
        const { code, data } = await call("GET", `/containers/${encodeURIComponent(String(container.Id))}/json`);
        if (code === 404) continue; // removed since the list
        if (code !== 200 || !data || typeof data !== "object") return null;
        result.push({ ...container, NetworkSettings: (data as Record<string, unknown>).NetworkSettings });
    }
    return result;
}

export type AgentNetworkDeps = {
    dockerCall?: DockerCall;
    getOwnContainerId?: () => Promise<string>;
    isDockerAvailable?: () => boolean;
    env?: Record<string, string | undefined>;
    warn?: (message: string) => void;
};

function defaultDockerAvailable(): boolean {
    try {
        return isDocker() && fs.existsSync(DOCKER_SOCKET);
    } catch {
        return false;
    }
}

function defaultWarn(message: string): void {
    console.warn(`[agent-network] ${message}`);
}

async function networkContainsIp(call: DockerCall, network: string, ip: string): Promise<boolean | null> {
    const { code, data } = await call("GET", `/networks/${encodeURIComponent(network)}`);
    if (code !== 200 || !data || typeof data !== "object") return null;
    const configs = (data as { IPAM?: { Config?: { Subnet?: string }[] | null } }).IPAM?.Config ?? [];
    const family = isIP(ip) === 6 ? "ipv6" : "ipv4";
    return configs.some(({ Subnet }) => {
        const [address, prefix] = (Subnet ?? "").split("/");
        if (isIP(address) !== isIP(ip)) return false;
        const range = new BlockList();
        range.addSubnet(address, Number(prefix), family);
        return range.check(ip, family);
    });
}

export async function findEndpointConflict(
    baseUrl: string | null | undefined,
    primaryNetwork: string,
    deps: { dockerCall?: DockerCall } = {},
): Promise<{ conflict: boolean; container: string | null; checked: boolean }> {
    if (!llmEndpointHost(baseUrl)) return { conflict: false, container: null, checked: true };
    const call = deps.dockerCall ?? defaultDockerCall;
    let containers: Record<string, unknown>[] | null;
    try {
        const listed = await listDockerContainers(call);
        containers = listed && await withNetworkAliases(call, listed, primaryNetwork);
    } catch {
        containers = null;
    }
    if (!containers) return { conflict: true, container: null, checked: false };
    const match = endpointHostMatchesNetwork(baseUrl, containers, primaryNetwork);
    if (!match.container && match.host && isIP(match.host)) {
        // By address, also for a model container that is stopped right now.
        const inside = await networkContainsIp(call, primaryNetwork, match.host).catch(() => null);
        if (inside === null) return { conflict: true, container: null, checked: false };
        if (inside) return { conflict: true, container: match.host, checked: true };
    }
    return { conflict: match.container !== null, container: match.container, checked: true };
}

async function attachIfNetworkExists(call: DockerCall, ownId: string, ownInfo: Record<string, unknown>, network: string): Promise<void> {
    if (containerNetworkNames(ownInfo).includes(network)) return;
    const existing = await call("GET", `/networks/${encodeURIComponent(network)}`);
    if (existing.code !== 200) return;
    await call("POST", `/networks/${encodeURIComponent(network)}/connect`, {
        Container: ownId,
        EndpointConfig: { Aliases: appNetworkAliases(ownInfo) },
    });
}

/**
 * Attach the app to its agents network, creating it when needed. Returns the
 * network new agents should join, or null when they belong on the app's own.
 */
export async function ensureAgentNetwork(deps: AgentNetworkDeps = {}): Promise<string | null> {
    const available = deps.isDockerAvailable ?? defaultDockerAvailable;
    if (!available()) return null;
    const call = deps.dockerCall ?? defaultDockerCall;
    const getOwnId = deps.getOwnContainerId ?? defaultGetOwnContainerId;
    const env = deps.env ?? process.env;
    const warn = deps.warn ?? defaultWarn;

    const setting = resolveAgentNetworkSetting(env[AGENT_NETWORK_ENV]);

    try {
        const ownId = await getOwnId();
        const inspected = await call("GET", `/containers/${encodeURIComponent(ownId)}/json`);
        if (inspected.code !== 200 || !inspected.data || typeof inspected.data !== "object") {
            warn(`cannot inspect app container: HTTP ${inspected.code}`);
            return null;
        }
        const ownInfo = inspected.data as Record<string, unknown>;

        const automatic = agentNetworkName(ownInfo);
        if (setting.mode !== "auto") {
            // Agents created before the setting changed still live on the automatic
            // network; stay attached so they keep reaching the app.
            await attachIfNetworkExists(call, ownId, ownInfo, automatic)
                .catch((err) => warn(`could not rejoin "${automatic}": ${errorMessage(err)}`));
            if (setting.mode === "legacy") return null;
        }

        let network: string;
        if (setting.mode === "custom") {
            network = setting.network;
            const existing = await call("GET", `/networks/${encodeURIComponent(network)}`);
            if (existing.code !== 200) {
                warn(`configured agent network "${network}" does not exist; keeping agents on the app network`);
                return null;
            }
        } else {
            network = automatic;
            const key = agentNetworkKey(ownInfo);
            const existing = await call("GET", `/networks/${encodeURIComponent(network)}`);
            if (existing.code === 404) {
                const created = await call("POST", "/networks/create", {
                    Name: network,
                    Driver: "bridge",
                    Labels: { [AGENT_NETWORK_LABEL]: key },
                });
                if (created.code !== 201 && created.code !== 409) {
                    warn(`could not create agent network "${network}": HTTP ${created.code}`);
                    return null;
                }
            } else if (existing.code !== 200 && existing.code !== 409) {
                warn(`could not inspect agent network "${network}": HTTP ${existing.code}`);
                return null;
            }
        }

        if (containerNetworkNames(ownInfo).includes(network)) return network;

        const connected = await call("POST", `/networks/${encodeURIComponent(network)}/connect`, {
            Container: ownId,
            EndpointConfig: { Aliases: appNetworkAliases(ownInfo) },
        });
        if (
            connected.code === 200
            || connected.code === 204
            || isAlreadyAttached(connected.code, connected.data)
        ) {
            return network;
        }
        warn(`could not connect app container to agent network "${network}": HTTP ${connected.code}`);
        return null;
    } catch (err) {
        warn(`agent network setup failed: ${errorMessage(err)}`);
        return null;
    }
}

export type MoveAgentsOptions = AgentNetworkDeps & {
    network: string;
    primaryNetwork: string;
    /** This installation's agent containers by full id, with their custom LLM endpoint: null for none, undefined when it could not be read. */
    endpoints: Record<string, string | null | undefined>;
};

export type MoveAgentsResult = {
    moved: string[];
    skipped: string[];
    failed: string[];
    warnings: string[];
};

export async function moveExistingAgentsToAgentNetwork(options: MoveAgentsOptions): Promise<MoveAgentsResult> {
    const result: MoveAgentsResult = { moved: [], skipped: [], failed: [], warnings: [] };
    const available = options.isDockerAvailable ?? defaultDockerAvailable;
    if (!available()) return result;
    const call = options.dockerCall ?? defaultDockerCall;
    const getOwnId = options.getOwnContainerId ?? defaultGetOwnContainerId;
    const baseWarn = options.warn ?? defaultWarn;
    const warn = (message: string) => {
        result.warnings.push(message);
        baseWarn(message);
    };
    const { network, primaryNetwork } = options;
    if (!network || !primaryNetwork || network === primaryNetwork) return result;

    try {
        const ownId = await getOwnId();
        const ownInspect = await call("GET", `/containers/${encodeURIComponent(ownId)}/json`);
        if (ownInspect.code !== 200 || !ownInspect.data || typeof ownInspect.data !== "object") {
            warn(`cannot confirm app is attached to "${network}": inspect HTTP ${ownInspect.code}`);
            return result;
        }
        if (!containerNetworkNames(ownInspect.data as Record<string, unknown>).includes(network)) {
            warn(`app is not attached to "${network}"; leaving existing agents on "${primaryNetwork}"`);
            return result;
        }
    } catch (err) {
        warn(`cannot confirm app is attached to "${network}": ${errorMessage(err)}`);
        return result;
    }

    let containers: Record<string, unknown>[] | null;
    try {
        containers = await listDockerContainers(call);
    } catch {
        containers = null;
    }
    if (!containers) {
        warn("cannot list containers; leaving existing agents on the app network");
        return result;
    }

    // Only this installation's agents: another Emperor may share the network.
    const managed = containers.filter((container) => typeof container.Id === "string" && container.Id in options.endpoints);

    for (const container of managed) {
        const id = typeof container.Id === "string" ? container.Id : "";
        const name = listContainerName(container);
        if (!id) continue;
        const networks = containerNetworkNames(container);
        const label = name || id.slice(0, 12);
        if (!networks.includes(primaryNetwork)) {
            result.skipped.push(label);
            continue;
        }

        const endpoint = options.endpoints[id];
        if (endpoint === undefined) {
            warn(`skipping ${label}: its custom LLM endpoint could not be read`);
            result.skipped.push(label);
            continue;
        }
        if (endpoint) {
            const match = await findEndpointConflict(endpoint, primaryNetwork, { dockerCall: call });
            if (match.conflict) {
                warn(`skipping ${label}: custom LLM endpoint host "${llmEndpointHost(endpoint)}" ${match.container ? `is container "${match.container}"` : "could not be checked"} on "${primaryNetwork}"`);
                result.skipped.push(label);
                continue;
            }
        }

        try {
            let connectedOk = networks.includes(network);
            if (!connectedOk) {
                const connected = await call("POST", `/networks/${encodeURIComponent(network)}/connect`, {
                    Container: id,
                    EndpointConfig: name ? { Aliases: [name] } : undefined,
                });
                connectedOk = connected.code === 200 || connected.code === 204
                    || isAlreadyAttached(connected.code, connected.data);
            }
            if (!connectedOk) {
                warn(`could not connect ${label} to "${network}"; leaving it on "${primaryNetwork}"`);
                result.failed.push(label);
                continue;
            }

            const disconnected = await call("POST", `/networks/${encodeURIComponent(primaryNetwork)}/disconnect`, {
                Container: id,
                Force: false,
            });
            if (disconnected.code !== 200 && disconnected.code !== 204) {
                warn(`could not disconnect ${label} from "${primaryNetwork}"; it stays on both networks`);
                result.failed.push(label);
                continue;
            }
            result.moved.push(label);
        } catch (err) {
            warn(`moving ${label} failed: ${errorMessage(err)}`);
            result.failed.push(label);
        }
    }
    return result;
}
