type JsonObject = Record<string, unknown>;

export type EndpointPlan = {
    name: string;
    aliases: string[];
    ipamConfig?: Record<string, unknown>;
    links?: string[];
    driverOpts?: Record<string, string>;
};

export type ReplacementPlan = {
    body: JsonObject;
    primaryNetwork: string;
    networks: EndpointPlan[];
    networksToConnect: EndpointPlan[];
};

function asObject(value: unknown): JsonObject {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as JsonObject
        : {};
}

function asStringArray(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : [];
}

function stableEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((item, index) => stableEqual(item, b[index]));
    }
    if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
        const ao = a as JsonObject;
        const bo = b as JsonObject;
        const ak = Object.keys(ao);
        const bk = Object.keys(bo);
        return ak.length === bk.length && ak.every((key) => key in bo && stableEqual(ao[key], bo[key]));
    }
    return false;
}

function isEmptyArray(value: unknown): boolean {
    return Array.isArray(value) && value.length === 0;
}

function keepArrayIfDifferent(containerValue: unknown, imageValue: unknown): boolean {
    if (containerValue === null || containerValue === undefined || isEmptyArray(containerValue)) return false;
    const image = imageValue === undefined ? null : imageValue;
    return !stableEqual(containerValue, image);
}

function keepStringIfDifferent(containerValue: unknown, imageValue: unknown): boolean {
    if (typeof containerValue !== "string" || containerValue === "") return false;
    const image = typeof imageValue === "string" ? imageValue : "";
    return containerValue !== image;
}

function keepObjectIfDifferent(containerValue: unknown, imageValue: unknown): boolean {
    if (containerValue === null || containerValue === undefined) return false;
    if (typeof containerValue !== "object" || Array.isArray(containerValue)) return false;
    const image = imageValue === undefined ? null : imageValue;
    return !stableEqual(containerValue, image);
}

function buildEndpointConfig(plan: EndpointPlan): JsonObject {
    const cfg: JsonObject = { Aliases: plan.aliases };
    if (plan.ipamConfig && Object.keys(plan.ipamConfig).length > 0) cfg.IPAMConfig = plan.ipamConfig;
    if (plan.links && plan.links.length > 0) cfg.Links = plan.links;
    if (plan.driverOpts && Object.keys(plan.driverOpts).length > 0) cfg.DriverOpts = plan.driverOpts;
    return cfg;
}

function extractNetworks(oldContainer: JsonObject): EndpointPlan[] {
    const oldId = typeof oldContainer.Id === "string" ? oldContainer.Id : "";
    const shortId = oldId.slice(0, 12);
    const networkSettings = asObject(oldContainer.NetworkSettings);
    const rawNetworks = asObject(networkSettings.Networks);
    const networks: EndpointPlan[] = [];

    for (const [name, raw] of Object.entries(rawNetworks)) {
        const endpoint = asObject(raw);
        const aliases = Array.from(new Set(
            asStringArray(endpoint.Aliases).filter((alias) => alias !== shortId && alias !== oldId),
        ));
        const plan: EndpointPlan = { name, aliases };

        const ipam = asObject(endpoint.IPAMConfig);
        if (Object.keys(ipam).length > 0) plan.ipamConfig = { ...ipam };

        const links = asStringArray(endpoint.Links);
        if (links.length > 0) plan.links = links;

        const rawDriverOpts = asObject(endpoint.DriverOpts);
        const driverOpts: Record<string, string> = {};
        for (const [key, value] of Object.entries(rawDriverOpts)) {
            if (typeof value === "string") driverOpts[key] = value;
        }
        if (Object.keys(driverOpts).length > 0) plan.driverOpts = driverOpts;

        networks.push(plan);
    }

    return networks;
}

/** The container path of a `source:/path[:options]` bind. */
function bindTarget(bind: string): string {
    const parts = bind.split(":");
    if (parts.length > 1 && !parts[parts.length - 1].startsWith("/")) parts.pop();
    return trimSlash(parts[parts.length - 1]);
}

function trimSlash(value: string): string {
    return value.replace(/(.)\/+$/, "$1");
}

/** Anonymous volumes belong to one container: name them, or the new one starts with empty ones. */
function keepAnonymousVolumes(oldContainer: JsonObject, hostConfig: JsonObject): JsonObject {
    const volumes = (Array.isArray(oldContainer.Mounts) ? oldContainer.Mounts : []).map(asObject)
        .filter((mount) => mount.Type === "volume" && typeof mount.Name === "string" && mount.Name !== "" && typeof mount.Destination === "string")
        .map((mount) => ({ name: String(mount.Name), target: trimSlash(String(mount.Destination)), readOnly: mount.RW === false }));
    const declaredMounts = (Array.isArray(hostConfig.Mounts) ? hostConfig.Mounts : []).map(asObject);
    const mounts = declaredMounts.map((mount) => {
        if (mount.Type !== "volume" || mount.Source) return mount;
        const volume = volumes.find(({ target }) => target === trimSlash(String(mount.Target ?? "")));
        return volume ? { ...mount, Source: volume.name } : mount;
    });
    const binds = asStringArray(hostConfig.Binds);
    const declared = new Set([...binds.map(bindTarget), ...declaredMounts.map((mount) => trimSlash(String(mount.Target ?? "")))]);
    const extra = volumes.filter(({ target }) => !declared.has(target))
        .map(({ name, target, readOnly }) => `${name}:${target}${readOnly ? ":ro" : ""}`);
    return {
        ...(mounts.length > 0 ? { Mounts: mounts } : {}),
        ...(extra.length > 0 ? { Binds: [...binds, ...extra] } : {}),
    };
}

/**
 * Build the Docker create body and network plan for the replacement app
 * container from the old container inspect and the old/new image inspects.
 */
export function buildReplacementBody(
    oldContainer: JsonObject,
    oldImage: JsonObject,
    newImage: JsonObject,
    targetRef?: string,
): ReplacementPlan {
    const oldConfig = asObject(oldContainer.Config);
    const oldImageConfig = asObject(oldImage.Config);
    const oldHostConfig = asObject(oldContainer.HostConfig);
    const oldId = typeof oldContainer.Id === "string" ? oldContainer.Id : "";
    const shortId = oldId.slice(0, 12);
    const newImageId = typeof newImage.Id === "string" ? newImage.Id : "";

    // Images own their own defaults; only operator overrides survive.
    const imageEnv = new Map<string, string>();
    for (const entry of asStringArray(oldImageConfig.Env)) {
        const eq = entry.indexOf("=");
        const key = eq >= 0 ? entry.slice(0, eq) : entry;
        const value = eq >= 0 ? entry.slice(eq + 1) : "";
        imageEnv.set(key, value);
    }
    const env: string[] = [];
    for (const entry of asStringArray(oldConfig.Env)) {
        const eq = entry.indexOf("=");
        const key = eq >= 0 ? entry.slice(0, eq) : entry;
        const value = eq >= 0 ? entry.slice(eq + 1) : "";
        if (key === "APP_VERSION") continue;
        if (key === "HOSTNAME" && (value === shortId || value === oldId)) continue;
        if (imageEnv.has(key) && imageEnv.get(key) === value) continue;
        env.push(entry);
    }

    const oldLabels = asObject(oldConfig.Labels);
    const oldImageLabels = asObject(oldImageConfig.Labels);
    const labels: Record<string, string> = {};
    let hasComposeLabels = false;
    for (const [key, value] of Object.entries(oldLabels)) {
        if (typeof value !== "string") continue;
        if (key.startsWith("com.docker.compose.")) hasComposeLabels = true;
        if (key in oldImageLabels && oldImageLabels[key] === value) continue;
        labels[key] = value;
    }
    if (hasComposeLabels && newImageId) {
        labels["com.docker.compose.image"] = newImageId;
    }

    const oldPorts = asObject(oldConfig.ExposedPorts);
    const oldImagePorts = asObject(oldImageConfig.ExposedPorts);
    const exposedPorts: JsonObject = {};
    for (const [port, spec] of Object.entries(oldPorts)) {
        if (!(port in oldImagePorts)) exposedPorts[port] = spec;
    }

    const hostname = typeof oldConfig.Hostname === "string" ? oldConfig.Hostname : "";
    const config: JsonObject = { ...oldConfig };
    delete config.MacAddress;
    delete config.Env;
    delete config.Cmd;
    delete config.Entrypoint;
    delete config.WorkingDir;
    delete config.User;
    delete config.Healthcheck;
    delete config.Labels;
    delete config.ExposedPorts;
    delete config.Hostname;
    delete config.OnBuild;

    config.Image = targetRef || newImageId || (typeof oldConfig.Image === "string" ? oldConfig.Image : "");
    if (hostname && hostname !== shortId && hostname !== oldId) config.Hostname = hostname;
    if (env.length > 0) config.Env = env;
    if (keepArrayIfDifferent(oldConfig.Cmd, oldImageConfig.Cmd)) config.Cmd = oldConfig.Cmd;
    if (keepArrayIfDifferent(oldConfig.Entrypoint, oldImageConfig.Entrypoint)) config.Entrypoint = oldConfig.Entrypoint;
    if (keepStringIfDifferent(oldConfig.WorkingDir, oldImageConfig.WorkingDir)) config.WorkingDir = oldConfig.WorkingDir;
    if (keepStringIfDifferent(oldConfig.User, oldImageConfig.User)) config.User = oldConfig.User;
    if (keepObjectIfDifferent(oldConfig.Healthcheck, oldImageConfig.Healthcheck)) config.Healthcheck = oldConfig.Healthcheck;
    if (Object.keys(labels).length > 0) config.Labels = labels;
    if (Object.keys(exposedPorts).length > 0) config.ExposedPorts = exposedPorts;

    const networks = extractNetworks(oldContainer);
    const networkNames = networks.map((network) => network.name);
    const oldNetworkMode = typeof oldHostConfig.NetworkMode === "string" ? oldHostConfig.NetworkMode : "";
    const nonAgentNetwork = networkNames.find((name) => !name.startsWith("emperor-agents-"));
    const primaryFallback = oldNetworkMode && !oldNetworkMode.startsWith("emperor-agents-")
        ? oldNetworkMode
        : (networkNames[0] || oldNetworkMode || "bridge");
    const primaryNetwork = nonAgentNetwork ?? primaryFallback;
    const primaryPlan = networks.find((network) => network.name === primaryNetwork);
    const networksToConnect = networks.filter((network) => network.name !== primaryNetwork);

    const networkingConfig: JsonObject = {};
    if (primaryPlan) {
        networkingConfig.EndpointsConfig = { [primaryPlan.name]: buildEndpointConfig(primaryPlan) };
    }

    const body: JsonObject = {
        ...config,
        HostConfig: {
            ...oldHostConfig,
            ...keepAnonymousVolumes(oldContainer, oldHostConfig),
            NetworkMode: primaryNetwork,
        },
    };
    if (Object.keys(networkingConfig).length > 0) body.NetworkingConfig = networkingConfig;

    return { body, primaryNetwork, networks, networksToConnect };
}

export function endpointConfig(plan: EndpointPlan): JsonObject {
    return buildEndpointConfig(plan);
}

export { extractNetworks };
