import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    buildReplacementBody,
    extractNetworks,
    endpointConfig,
} from "@/lib/self-update/container-body";
import {
    DockerUnavailableError,
    runUpdater,
    type UpdateResult,
    type UpdaterConfig,
    type UpdaterDeps,
} from "@/lib/self-update/helper";
import {
    startDockerUpdate,
    storageIsMounted,
    readLastUpdate,
    writeLastUpdateFile,
    findPostgresContainer,
    parsePgConn,
    cleanupFinishedUpdaters,
} from "@/lib/self-update/start";

type Json = Record<string, unknown>;

function asObject(value: unknown): Json {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as Json
        : {};
}

function makeClock(start = 1_700_000_000_000) {
    let current = start;
    return {
        now: () => current,
        sleep: async (ms: number) => { current += ms; },
        advance: (ms: number) => { current += ms; },
    };
}

type FakeContainer = {
    Id: string;
    Name: string;
    Image: string;
    Config: Json;
    HostConfig: Json;
    NetworkSettings: { Networks: Record<string, Json> };
    State: {
        Running: boolean;
        Status: string;
        RestartCount?: number;
        StartedAt?: string;
        Health?: { Status: string };
    };
    Labels: Json;
    Mounts?: Json[];
};

type FakeImage = {
    Id: string;
    refs: string[];
    Config: Json;
    RepoDigests: string[];
};

type Call = { method: string; path: string; body?: unknown };
type Failure = { code: number; data: unknown };

class FakeDocker {
    containers = new Map<string, FakeContainer>();
    images: FakeImage[] = [];
    networks = new Set<string>();
    calls: Call[] = [];
    createdBodies: { name: string | null; body: Json }[] = [];
    deletedVolumes = false;
    selfRemoved = 0;
    newHealth?: "healthy" | "unhealthy" | "starting" | "restart";
    failOn?: (method: string, path: string, body?: unknown) => Failure | null;
    crashWhen?: (method: string, path: string, body?: unknown) => boolean;
    /** What the app answers on /api/health when it has no health check. */
    appAnswers = true;
    /** While true, Docker itself does not answer. */
    outage = false;
    crashBefore = false;
    crashed = false;
    private crashResolvers: (() => void)[] = [];
    private crashPromise: Promise<void>;
    private nextId = 1;

    constructor(public clock: ReturnType<typeof makeClock>) {
        this.crashPromise = new Promise((resolve) => this.crashResolvers.push(resolve));
    }

    addImage(image: { Id: string; refs?: string[]; Config?: Json; RepoDigests?: string[] }) {
        this.images.push({
            Id: image.Id,
            refs: image.refs ?? [],
            Config: image.Config ?? {},
            RepoDigests: image.RepoDigests ?? [],
        });
    }

    addContainer(container: Partial<FakeContainer> & { Id: string; Name: string; Image: string }) {
        const labels = asObject(asObject(container.Config).Labels ?? container.Labels);
        const c: FakeContainer = {
            Id: container.Id,
            Name: container.Name,
            Image: container.Image,
            Config: container.Config ?? {},
            HostConfig: container.HostConfig ?? {},
            NetworkSettings: container.NetworkSettings ?? { Networks: {} },
            State: container.State ?? { Running: true, Status: "running", RestartCount: 0 },
            Labels: container.Labels ?? labels,
            Mounts: container.Mounts,
        };
        this.containers.set(c.Id, c);
        for (const name of Object.keys(c.NetworkSettings.Networks)) this.networks.add(name);
        return c;
    }

    waitForCrash(): Promise<void> {
        if (this.crashed) return Promise.resolve();
        return this.crashPromise;
    }

    private triggerCrash() {
        this.crashed = true;
        for (const resolve of this.crashResolvers) resolve();
        this.crashResolvers = [];
    }

    private findContainer(ref: string): FakeContainer | undefined {
        const decoded = decodeURIComponent(ref).replace(/^\/+/, "");
        const byId = this.containers.get(decoded);
        if (byId) return byId;
        for (const container of this.containers.values()) {
            if (container.Name.replace(/^\/+/, "") === decoded) return container;
            // Like Docker, which also takes the start of an id.
            if (/^[0-9a-f]{12,}$/.test(decoded) && container.Id.startsWith(decoded)) return container;
        }
        return undefined;
    }

    private findImage(ref: string): FakeImage | undefined {
        const decoded = decodeURIComponent(ref);
        return this.images.find((image) => image.Id === decoded || image.refs.includes(decoded));
    }

    async call(method: string, path: string, body?: unknown): Promise<{ code: number; data: unknown }> {
        this.calls.push({ method, path, body });
        if (this.outage) throw new Error("connect ECONNREFUSED /var/run/docker.sock");
        if (this.failOn) {
            const failure = this.failOn(method, path, body);
            if (failure) return failure;
        }
        const shouldCrash = this.crashWhen?.(method, path, body) ?? false;
        if (shouldCrash && this.crashBefore) {
            this.triggerCrash();
            return new Promise(() => {});
        }
        const response = this.handle(method, path, body);
        if (shouldCrash) {
            this.triggerCrash();
            return new Promise(() => {});
        }
        return response;
    }

    private handle(method: string, rawPath: string, body?: unknown): { code: number; data: unknown } {
        const [pathname, queryString] = rawPath.split("?");
        const query = new URLSearchParams(queryString ?? "");
        let match: RegExpMatchArray | null;

        if (method === "GET" && pathname === "/containers/json") {
            const data = Array.from(this.containers.values()).map((c) => ({
                Id: c.Id,
                Names: [c.Name],
                Image: c.Image,
                State: c.State.Status,
                Labels: c.Labels,
                // Like the real API: the list never carries aliases.
                NetworkSettings: { Networks: Object.fromEntries(Object.entries(c.NetworkSettings.Networks).map(([name, net]) => [name, { ...net, Aliases: null, DNSNames: null }])) },
            }));
            return { code: 200, data };
        }

        if (method === "GET" && (match = pathname.match(/^\/containers\/([^/]+)\/json$/))) {
            const c = this.findContainer(match[1]);
            if (!c) return { code: 404, data: { message: "no such container" } };
            return {
                code: 200,
                data: {
                    Id: c.Id,
                    Name: c.Name,
                    Image: c.Image,
                    Config: c.Config,
                    HostConfig: c.HostConfig,
                    NetworkSettings: c.NetworkSettings,
                    Mounts: c.Mounts ?? [],
                    // Like the real API: the restart count is next to State.
                    RestartCount: c.State.RestartCount ?? 0,
                    State: { ...c.State, RestartCount: undefined },
                },
            };
        }

        if (method === "POST" && pathname === "/containers/create") {
            const requestedName = query.get("name");
            const name = requestedName ? decodeURIComponent(requestedName) : `auto-${this.nextId}`;
            if (this.findContainer(name)) return { code: 409, data: { message: "name already in use" } };
            const b = asObject(body);
            const { HostConfig, NetworkingConfig, ...config } = b;
            const networks: Record<string, Json> = {};
            const endpoints = asObject(asObject(NetworkingConfig).EndpointsConfig);
            for (const [networkName, rawEndpoint] of Object.entries(endpoints)) {
                const endpoint = asObject(rawEndpoint);
                networks[networkName] = {
                    Aliases: Array.isArray(endpoint.Aliases) ? [...endpoint.Aliases] : [],
                    ...(endpoint.IPAMConfig ? { IPAMConfig: { ...asObject(endpoint.IPAMConfig) } } : {}),
                };
                this.networks.add(networkName);
            }
            const id = `c${String(this.nextId).padStart(63, "0")}`;
            this.nextId++;
            const c = this.addContainer({
                Id: id,
                Name: `/${name}`,
                Image: this.findImage(String(b.Image))?.Id ?? String(b.Image),
                Config: { ...config, Labels: asObject(config.Labels) },
                HostConfig: asObject(HostConfig),
                NetworkSettings: { Networks: networks },
                State: { Running: false, Status: "created", RestartCount: 0 },
                Labels: asObject(config.Labels),
            });
            this.createdBodies.push({ name: requestedName ? name : null, body: b });
            return { code: 201, data: { Id: c.Id } };
        }

        if (method === "POST" && (match = pathname.match(/^\/containers\/([^/]+)\/rename$/))) {
            const c = this.findContainer(match[1]);
            if (!c) return { code: 404, data: { message: "no such container" } };
            const target = query.get("name");
            if (!target) return { code: 400, data: { message: "name required" } };
            const newName = decodeURIComponent(target);
            const existing = this.findContainer(newName);
            if (existing && existing.Id !== c.Id) return { code: 409, data: { message: "name already in use" } };
            c.Name = `/${newName}`;
            return { code: 204, data: null };
        }

        if (method === "POST" && (match = pathname.match(/^\/containers\/([^/]+)\/start$/))) {
            const c = this.findContainer(match[1]);
            if (!c) return { code: 404, data: { message: "no such container" } };
            if (c.State.Running) return { code: 304, data: null };
            c.State.Running = true;
            c.State.Status = "running";
            c.State.RestartCount = 0;
            c.State.StartedAt = new Date(this.clock.now()).toISOString();
            const isUpdater = asObject(c.Labels)["org.emperorclaw.role"] === "updater";
            if (!isUpdater) {
                if (this.newHealth === "healthy") c.State.Health = { Status: "healthy" };
                else if (this.newHealth === "unhealthy") c.State.Health = { Status: "unhealthy" };
                else if (this.newHealth === "starting") c.State.Health = { Status: "starting" };
                else if (this.newHealth === "restart") {
                    c.State.Running = false;
                    c.State.Status = "restarting";
                    c.State.RestartCount = 6;
                }
            }
            return { code: 204, data: null };
        }

        if (method === "POST" && (match = pathname.match(/^\/containers\/([^/]+)\/stop$/))) {
            const c = this.findContainer(match[1]);
            if (!c) return { code: 404, data: { message: "no such container" } };
            c.State.Running = false;
            c.State.Status = "exited";
            return { code: 204, data: null };
        }

        if (method === "DELETE" && (match = pathname.match(/^\/containers\/([^/]+)$/))) {
            const c = this.findContainer(match[1]);
            if (!c) return { code: 404, data: { message: "no such container" } };
            if (/[?&]v=1/.test(rawPath)) this.deletedVolumes = true;
            this.containers.delete(c.Id);
            return { code: 204, data: null };
        }

        if (method === "POST" && (match = pathname.match(/^\/networks\/([^/]+)\/connect$/))) {
            const networkName = decodeURIComponent(match[1]);
            const b = asObject(body);
            const c = this.findContainer(String(b.Container ?? ""));
            if (!c) return { code: 404, data: { message: "no such container" } };
            if (networkName in c.NetworkSettings.Networks) {
                return { code: 403, data: { message: "endpoint with name already exists in network" } };
            }
            const endpoint = asObject(b.EndpointConfig);
            c.NetworkSettings.Networks[networkName] = {
                Aliases: Array.isArray(endpoint.Aliases) ? [...endpoint.Aliases] : [],
                ...(endpoint.IPAMConfig ? { IPAMConfig: { ...asObject(endpoint.IPAMConfig) } } : {}),
            };
            this.networks.add(networkName);
            return { code: 200, data: null };
        }

        if (method === "GET" && (match = pathname.match(/^\/images\/([^/]+)\/json$/))) {
            const image = this.findImage(match[1]);
            if (!image) return { code: 404, data: { message: "no such image" } };
            return {
                code: 200,
                data: { Id: image.Id, Config: image.Config, RepoDigests: image.RepoDigests },
            };
        }

        if (method === "POST" && /^\/containers\/[^/]+\/exec$/.test(pathname)) return { code: 201, data: { Id: "e1" } };
        if (method === "POST" && pathname === "/exec/e1/start") return { code: 200, data: null };
        if (method === "GET" && pathname === "/exec/e1/json") return { code: 200, data: { Running: false, ExitCode: this.appAnswers ? 0 : 1 } };
        if (method === "POST" && /^\/containers\/[^/]+\/update$/.test(pathname)) return { code: 200, data: null };

        return { code: 404, data: { message: `unexpected ${method} ${rawPath}` } };
    }
}

const OLD_ID = "a".repeat(64);
const OLD_IMAGE_ID = "sha256:" + "1".repeat(64);
const NEW_IMAGE_ID = "sha256:" + "2".repeat(64);
const TARGET_REF = "ghcr.io/emperorclaw/emperorclaw:v0.47.0";
const OLD_REF = "ghcr.io/emperorclaw/emperorclaw:v0.46.5";

function seedSwap(
    fake: FakeDocker,
    options: {
        runningImageId?: string;
        newVersion?: string;
        extraEnv?: string[];
        extraNetworks?: Record<string, Json>;
    } = {},
) {
    const oldVersion = "v0.46.5";
    const newVersion = options.newVersion ?? "v0.47.0";
    fake.addImage({
        Id: OLD_IMAGE_ID,
        refs: [OLD_REF],
        Config: {
            Env: ["PATH=/usr/bin", `APP_VERSION=${oldVersion}`],
            Labels: {},
            Cmd: ["sh", "-c", "old"],
            Entrypoint: null,
            WorkingDir: "/app",
            User: "",
            Healthcheck: null,
            ExposedPorts: { "3000/tcp": {} },
        },
    });
    fake.addImage({
        Id: NEW_IMAGE_ID,
        refs: [TARGET_REF],
        RepoDigests: [`ghcr.io/emperorclaw/emperorclaw@sha256:${"b".repeat(64)}`],
        Config: {
            Env: ["PATH=/usr/bin", `APP_VERSION=${newVersion}`],
            Labels: {},
            Cmd: ["sh", "-c", "new"],
            Entrypoint: null,
            WorkingDir: "/app",
            User: "",
            Healthcheck: null,
            ExposedPorts: { "3000/tcp": {} },
        },
    });
    const oldContainer = fake.addContainer({
        Id: OLD_ID,
        Name: "/emperorclaw",
        Image: options.runningImageId ?? OLD_IMAGE_ID,
        Config: {
            Image: OLD_REF,
            Hostname: OLD_ID.slice(0, 12),
            Env: [
                "PATH=/usr/bin",
                `APP_VERSION=${oldVersion}`,
                ...(options.extraEnv ?? []),
            ],
            Cmd: ["sh", "-c", "old"],
            Entrypoint: null,
            WorkingDir: "/app",
            User: "",
            Healthcheck: null,
            Labels: {
                "com.docker.compose.project": "emperorclaw",
                "com.docker.compose.service": "app",
                "com.docker.compose.image": OLD_IMAGE_ID,
            },
            ExposedPorts: { "3000/tcp": {} },
        },
        HostConfig: {
            Binds: ["appdata:/app/.data"],
            Mounts: [{ Type: "volume", Source: "appdata", Target: "/app/.data" }],
            RestartPolicy: { Name: "unless-stopped" },
            NetworkMode: "appnet",
        },
        NetworkSettings: {
            Networks: {
                appnet: {
                    Aliases: [OLD_ID.slice(0, 12), "emperorclaw"],
                    IPAMConfig: { IPv4Address: "172.18.0.9" },
                    IPAddress: "172.18.0.9",
                    MacAddress: "02:aa:aa:aa:aa:aa",
                    EndpointID: "ep1",
                    NetworkID: "net1",
                    Gateway: "172.18.0.1",
                },
                extra: {
                    Aliases: ["extra-alias"],
                    IPAddress: "172.19.0.2",
                    MacAddress: "02:bb:bb:bb:bb:bb",
                },
                ...(options.extraNetworks ?? {}),
            },
        },
        State: {
            Running: true,
            Status: "running",
            RestartCount: 0,
            StartedAt: new Date(fake.clock.now() - 100_000).toISOString(),
        },
    });
    return {
        oldId: OLD_ID,
        oldImageId: OLD_IMAGE_ID,
        newImageId: NEW_IMAGE_ID,
        targetRef: TARGET_REF,
        oldContainer,
    };
}

function updaterConfig(overrides: Partial<UpdaterConfig> = {}): UpdaterConfig {
    return {
        id: "update-1",
        oldContainerId: OLD_ID,
        oldContainerName: "emperorclaw",
        targetRef: TARGET_REF,
        targetImageId: NEW_IMAGE_ID,
        fromVersion: "0.46.5",
        toVersion: "0.47.0",
        ...overrides,
    };
}

function updaterDeps(fake: FakeDocker, clock: ReturnType<typeof makeClock>, writes: UpdateResult[] = []): UpdaterDeps {
    return {
        dockerCall: (method, path, body) => fake.call(method, path, body),
        now: clock.now,
        sleep: clock.sleep,
        writeResult: (result) => { writes.push(result); },
        removeSelf: async () => { fake.selfRemoved++; },
        pollMs: 1000,
        healthTimeoutMs: 10 * 60_000,
    };
}

test("container body drops old image defaults, keeps operator config, Compose labels and all networks", () => {
    const shortId = OLD_ID.slice(0, 12);
    const oldImage = {
        Id: OLD_IMAGE_ID,
        Config: {
            Env: ["PATH=/usr/local/bin", "APP_VERSION=v0.46.5", "NODE_VERSION=20"],
            Cmd: ["sh", "-c", "old"],
            Entrypoint: ["/old-entry"],
            WorkingDir: "/app",
            User: "nextjs",
            Healthcheck: { Test: ["CMD", "true"], Interval: 1_000_000_000 },
            Labels: { "org.opencontainers.image.title": "old", "com.docker.compose.image": OLD_IMAGE_ID },
            ExposedPorts: { "3000/tcp": {} },
        },
    };
    const newImage = {
        Id: NEW_IMAGE_ID,
        Config: {
            Env: ["PATH=/new/bin", "APP_VERSION=v0.47.0"],
            Cmd: ["sh", "-c", "new"],
            Entrypoint: ["/new-entry"],
            WorkingDir: "/newapp",
            User: "newuser",
            Healthcheck: { Test: ["CMD", "new"], Interval: 2_000_000_000 },
            Labels: { "org.opencontainers.image.title": "new" },
            ExposedPorts: { "3000/tcp": {}, "9000/tcp": {} },
        },
    };
    const oldContainer = {
        Id: OLD_ID,
        Name: "/emperorclaw",
        Config: {
            Hostname: shortId,
            Env: [
                "PATH=/usr/local/bin",
                "APP_VERSION=v0.46.5",
                "NODE_VERSION=20",
                "OPENAI_API_KEY=operator-secret",
                "CUSTOM_FLAG=1",
            ],
            Cmd: ["sh", "-c", "old"],
            Entrypoint: ["/old-entry"],
            WorkingDir: "/app",
            User: "nextjs",
            Healthcheck: { Test: ["CMD", "true"], Interval: 1_000_000_000 },
            Labels: {
                "org.opencontainers.image.title": "old",
                "com.docker.compose.project": "emperorclaw",
                "com.docker.compose.service": "app",
                "com.docker.compose.image": OLD_IMAGE_ID,
                "operator.label": "keep",
            },
            ExposedPorts: { "3000/tcp": {}, "8080/tcp": {} },
        },
        HostConfig: {
            Binds: ["appdata:/app/.data"],
            Mounts: [{ Type: "volume", Source: "appdata", Target: "/app/.data" }],
            PortBindings: { "3000/tcp": [{ HostPort: "3000" }] },
            RestartPolicy: { Name: "unless-stopped" },
            NetworkMode: "appnet",
            VolumesFrom: [],
        },
        NetworkSettings: {
            Networks: {
                "emperor-agents-emperorclaw": {
                    Aliases: ["emperorclaw", shortId],
                    IPAddress: "172.20.0.5",
                    MacAddress: "02:cc:cc:cc:cc:cc",
                    EndpointID: "ep-agents",
                    NetworkID: "net-agents",
                },
                appnet: {
                    Aliases: [shortId, "emperorclaw-app"],
                    IPAMConfig: { IPv4Address: "172.18.0.9", IPv6Address: "fd00::9" },
                    IPAddress: "172.18.0.9",
                    IPPrefixLen: 16,
                    Gateway: "172.18.0.1",
                    MacAddress: "02:aa:aa:aa:aa:aa",
                    EndpointID: "ep-app",
                    NetworkID: "net-app",
                },
                extra: {
                    Aliases: ["extra-alias"],
                    IPAddress: "172.19.0.2",
                    MacAddress: "02:bb:bb:bb:bb:bb",
                },
            },
        },
    };

    const plan = buildReplacementBody(oldContainer, oldImage, newImage, TARGET_REF);
    const body = plan.body as Json;
    assert.equal(body.Image, TARGET_REF);
    const env = body.Env as string[];
    assert.equal(env.includes("APP_VERSION=v0.46.5"), false);
    assert.equal(env.includes("PATH=/usr/local/bin"), false);
    assert.equal(env.includes("NODE_VERSION=20"), false);
    assert.equal(env.includes("OPENAI_API_KEY=operator-secret"), true);
    assert.equal(env.includes("CUSTOM_FLAG=1"), true);
    assert.equal("Cmd" in body, false);
    assert.equal("Entrypoint" in body, false);
    assert.equal("WorkingDir" in body, false);
    assert.equal("User" in body, false);
    assert.equal("Healthcheck" in body, false);
    assert.equal("Hostname" in body, false);
    assert.deepEqual(body.ExposedPorts, { "8080/tcp": {} });

    const labels = body.Labels as Record<string, string>;
    assert.equal(labels["com.docker.compose.project"], "emperorclaw");
    assert.equal(labels["com.docker.compose.service"], "app");
    assert.equal(labels["com.docker.compose.image"], NEW_IMAGE_ID);
    assert.equal(labels["operator.label"], "keep");
    assert.equal("org.opencontainers.image.title" in labels, false);

    const hostConfig = body.HostConfig as Json;
    assert.equal(hostConfig.NetworkMode, "appnet");
    assert.deepEqual(hostConfig.Binds, ["appdata:/app/.data"]);
    assert.deepEqual(hostConfig.Mounts, [{ Type: "volume", Source: "appdata", Target: "/app/.data" }]);
    assert.deepEqual(hostConfig.PortBindings, { "3000/tcp": [{ HostPort: "3000" }] });
    assert.deepEqual(hostConfig.RestartPolicy, { Name: "unless-stopped" });

    const endpoints = (body.NetworkingConfig as Json).EndpointsConfig as Record<string, Json>;
    assert.deepEqual(Object.keys(endpoints), ["appnet"]);
    const appnet = endpoints.appnet;
    assert.deepEqual(appnet.Aliases, ["emperorclaw-app"]);
    assert.deepEqual(appnet.IPAMConfig, { IPv4Address: "172.18.0.9", IPv6Address: "fd00::9" });
    assert.equal("IPAddress" in appnet, false);
    assert.equal("MacAddress" in appnet, false);
    assert.equal("EndpointID" in appnet, false);
    assert.equal("NetworkID" in appnet, false);
    assert.equal("Gateway" in appnet, false);

    assert.deepEqual(plan.networksToConnect.map((n) => n.name), ["emperor-agents-emperorclaw", "extra"]);
    assert.deepEqual(plan.networksToConnect[0].aliases, ["emperorclaw"]);
    assert.deepEqual(plan.networksToConnect[1].aliases, ["extra-alias"]);
    assert.deepEqual(extractNetworks(oldContainer).map((n) => n.name), [
        "emperor-agents-emperorclaw",
        "appnet",
        "extra",
    ]);
    assert.deepEqual(endpointConfig(plan.networksToConnect[0]), { Aliases: ["emperorclaw"] });
    assert.equal(buildReplacementBody(oldContainer, oldImage, newImage, TARGET_REF).primaryNetwork, "appnet");
});

test("container body keeps operator overrides and a custom hostname", () => {
    const oldImage = {
        Id: OLD_IMAGE_ID,
        Config: {
            Env: ["PATH=/usr/bin"],
            Cmd: ["sh", "-c", "old"],
            Entrypoint: ["/old"],
            WorkingDir: "/app",
            User: "default",
            Healthcheck: { Test: ["CMD", "true"] },
            Labels: { "image.label": "default" },
            ExposedPorts: { "3000/tcp": {} },
        },
    };
    const newImage = { Id: NEW_IMAGE_ID, Config: { Env: [], Labels: {} } };
    const oldContainer = {
        Id: OLD_ID,
        Config: {
            Hostname: "my-custom-host",
            Env: ["PATH=/usr/bin", "CUSTOM=1"],
            Cmd: ["node", "custom.js"],
            Entrypoint: ["/custom-entry"],
            WorkingDir: "/custom",
            User: "root",
            Healthcheck: { Test: ["NONE"] },
            Labels: { "image.label": "changed", "operator.label": "yes" },
            ExposedPorts: { "3000/tcp": {}, "9229/tcp": {} },
        },
        HostConfig: {},
        NetworkSettings: { Networks: {} },
    };

    const plan = buildReplacementBody(oldContainer, oldImage, newImage, TARGET_REF);
    const body = plan.body as Json;
    assert.equal(body.Hostname, "my-custom-host");
    assert.deepEqual(body.Cmd, ["node", "custom.js"]);
    assert.deepEqual(body.Entrypoint, ["/custom-entry"]);
    assert.equal(body.WorkingDir, "/custom");
    assert.equal(body.User, "root");
    assert.deepEqual(body.Healthcheck, { Test: ["NONE"] });
    const labels = body.Labels as Record<string, string>;
    assert.equal(labels["image.label"], "changed");
    assert.equal(labels["operator.label"], "yes");
    assert.deepEqual(body.ExposedPorts, { "9229/tcp": {} });
    assert.equal(plan.primaryNetwork, "bridge");
});

test("updater succeeds: renames old, creates new with primary network, connects others before start, removes old without volumes", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    const fixture = seedSwap(fake);
    const writes: UpdateResult[] = [];
    const result = await runUpdater(updaterConfig(), updaterDeps(fake, clock, writes));

    assert.equal(result.status, "succeeded");
    assert.equal(result.step, "done");
    assert.equal(result.finishedAt === null, false);
    assert.equal(fake.selfRemoved, 1);
    assert.equal(fake.deletedVolumes, false);

    const createCallIndex = fake.calls.findIndex((c) => c.method === "POST" && c.path.startsWith("/containers/create"));
    assert.ok(createCallIndex >= 0);
    const createdBody = fake.createdBodies.find((b) => b.name === "emperorclaw")?.body;
    assert.ok(createdBody);
    assert.equal(createdBody.Image, TARGET_REF);
    const endpoints = (createdBody.NetworkingConfig as Json).EndpointsConfig as Record<string, Json>;
    assert.deepEqual(Object.keys(endpoints), ["appnet"]);
    assert.deepEqual(endpoints.appnet.Aliases, ["emperorclaw"]);
    assert.deepEqual(endpoints.appnet.IPAMConfig, { IPv4Address: "172.18.0.9" });

    const connectExtraIndex = fake.calls.findIndex((c) => c.method === "POST" && c.path === "/networks/extra/connect");
    const stopOldIndex = fake.calls.findIndex((c) => c.method === "POST" && c.path.startsWith(`/containers/${OLD_ID}/stop`));
    const startNewIndex = fake.calls.findIndex((c) => c.method === "POST" && c.path.endsWith("/start") && !c.path.includes(OLD_ID));
    assert.ok(connectExtraIndex >= 0);
    assert.ok(connectExtraIndex < startNewIndex);
    assert.ok(stopOldIndex >= 0);
    assert.ok(stopOldIndex < startNewIndex);

    const oldDeleteCalls = fake.calls.filter((c) => c.method === "DELETE" && c.path.includes(OLD_ID));
    assert.equal(oldDeleteCalls.length, 1);
    assert.equal(/[?&]v=1/.test(oldDeleteCalls[0].path), false);
    assert.equal(fake.calls.some((c) => c.path.startsWith("/volumes/")), false);

    assert.equal(fake.containers.has(OLD_ID), false);
    const newContainer = Array.from(fake.containers.values()).find((c) => c.Name === "/emperorclaw");
    assert.ok(newContainer);
    assert.equal(newContainer.State.Running, true);
    assert.ok("appnet" in newContainer.NetworkSettings.Networks);
    assert.ok("extra" in newContainer.NetworkSettings.Networks);
    assert.equal(fake.containers.size, 1);
    assert.equal(writes[writes.length - 1].status, "succeeded");
    assert.equal(writes.some((w) => w.status === "running" && w.id === "update-1"), true);
    void fixture;
});

test("updater rolls back an unhealthy new container and restores the old one", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake);
    fake.newHealth = "unhealthy";
    const writes: UpdateResult[] = [];
    const result = await runUpdater(updaterConfig(), updaterDeps(fake, clock, writes));

    assert.equal(result.status, "rolled-back");
    assert.equal(fake.selfRemoved, 1);
    assert.equal(fake.deletedVolumes, false);
    const old = fake.containers.get(OLD_ID);
    assert.ok(old);
    assert.equal(old.Name, "/emperorclaw");
    assert.equal(old.State.Running, true);
    assert.equal(fake.containers.size, 1);
    assert.equal(fake.calls.some((c) => c.method === "DELETE" && c.path.includes(OLD_ID)), false);
    assert.equal(fake.calls.some((c) => c.method === "POST" && c.path.startsWith(`/containers/${OLD_ID}/stop`)), true);
    const startOldIndex = fake.calls
        .map((c, index) => ({ c, index }))
        .filter(({ c }) => c.method === "POST" && c.path === `/containers/${OLD_ID}/start`)
        .map(({ index }) => index)[0];
    const removeNewIndex = fake.calls.findIndex((c) => c.method === "DELETE" && !c.path.includes(OLD_ID));
    assert.ok(removeNewIndex >= 0);
    assert.ok(removeNewIndex < startOldIndex);
    assert.equal(writes[writes.length - 1].status, "rolled-back");
});

test("updater failure before stop leaves the old container running under its original name", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake);
    fake.failOn = (method, requestPath) => {
        if (method === "POST" && requestPath.startsWith("/containers/create")) {
            return { code: 500, data: { message: "create failed" } };
        }
        return null;
    };
    const writes: UpdateResult[] = [];
    const result = await runUpdater(updaterConfig(), updaterDeps(fake, clock, writes));

    assert.equal(result.status, "failed");
    assert.equal(fake.deletedVolumes, false);
    const old = fake.containers.get(OLD_ID);
    assert.ok(old);
    assert.equal(old.Name, "/emperorclaw");
    assert.equal(old.State.Running, true);
    assert.equal(fake.containers.size, 1);
    assert.equal(fake.calls.some((c) => c.method === "DELETE" && c.path.includes(OLD_ID)), false);
    assert.equal(writes[writes.length - 1].status, "failed");
});

test("updater resumes after a crash at each step", async () => {
    const crashCases: { name: string; crashWhen: (method: string, requestPath: string) => boolean; crashBefore?: boolean; extraNetworks?: Record<string, Json> }[] = [
        {
            name: "after rename",
            crashWhen: (method, requestPath) => method === "POST" && requestPath.includes("/rename"),
        },
        {
            name: "after create",
            crashWhen: (method, requestPath) => method === "POST" && requestPath.startsWith("/containers/create"),
        },
        {
            name: "after connect",
            crashWhen: (method, requestPath) => method === "POST" && requestPath.includes("/connect"),
            extraNetworks: { extra2: { Aliases: ["extra2-alias"] } },
        },
        {
            name: "after stop",
            crashWhen: (method, requestPath) => method === "POST" && requestPath.includes("/stop"),
        },
        {
            name: "after start",
            crashWhen: (method, requestPath) => method === "POST" && requestPath.endsWith("/start"),
        },
        {
            name: "before removing old",
            crashWhen: (method, requestPath) => method === "DELETE" && requestPath.includes(OLD_ID),
            crashBefore: true,
        },
        {
            name: "after removing old",
            crashWhen: (method, requestPath) => method === "DELETE" && requestPath.includes(OLD_ID),
        },
    ];

    for (const crashCase of crashCases) {
        const clock = makeClock();
        const fake = new FakeDocker(clock);
        seedSwap(fake, { extraNetworks: crashCase.extraNetworks });
        fake.crashWhen = crashCase.crashWhen;
        fake.crashBefore = crashCase.crashBefore ?? false;
        const config = updaterConfig({ id: `resume-${crashCase.name}` });
        const writes: UpdateResult[] = [];
        const deps = updaterDeps(fake, clock, writes);

        const firstRun = runUpdater(config, deps);
        await fake.waitForCrash();
        fake.crashWhen = undefined;
        const resumed = await runUpdater(config, deps);
        assert.equal(resumed.status, "succeeded", `resume ${crashCase.name}`);
        assert.equal(fake.containers.has(OLD_ID), false, `old removed ${crashCase.name}`);
        const newContainer = Array.from(fake.containers.values()).find((c) => c.Name === "/emperorclaw");
        assert.ok(newContainer, `new present ${crashCase.name}`);
        assert.equal(newContainer.State.Running, true, `new running ${crashCase.name}`);
        assert.equal(fake.deletedVolumes, false, `no volumes deleted ${crashCase.name}`);
        void firstRun;
    }
});

test("secrets never appear in the result file", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake, {
        extraEnv: [
            "POSTGRES_CONNECTION_STRING=postgres://postgres:supersecret@db:5432/emperor",
            "NEXTAUTH_SECRET=topsecret-value",
            "EMPEROR_CLAW_MASTER_KEY=masterkey-value",
        ],
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emperor-update-result-"));
    const env = { STORAGE_LOCAL_DIR: dir };
    try {
        const deps = updaterDeps(fake, clock);
        deps.writeResult = (result) => writeLastUpdateFile(env, result);
        const result = await runUpdater(updaterConfig(), deps);
        assert.equal(result.status, "succeeded");
        const raw = fs.readFileSync(path.join(dir, "updates", "last-update.json"), "utf8");
        assert.equal(raw.includes("supersecret"), false);
        assert.equal(raw.includes("topsecret-value"), false);
        assert.equal(raw.includes("masterkey-value"), false);
        assert.equal(raw.includes("POSTGRES_CONNECTION_STRING"), false);
        assert.equal(raw.includes("NEXTAUTH_SECRET"), false);
        assert.equal(raw.includes("password"), false);
        const parsed = readLastUpdate(env);
        assert.ok(parsed);
        assert.equal(parsed.status, "succeeded");
        assert.equal(parsed.fromVersion, "0.46.5");
        assert.equal(parsed.toVersion, "0.47.0");
        assert.equal(parsed.automatic, false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function startDeps(
    fake: FakeDocker,
    clock: ReturnType<typeof makeClock>,
    oldId: string,
    dir: string,
    envOverrides: Record<string, string> = {},
) {
    const own = fake.containers.get(oldId);
    if (own) own.Mounts = [{ Type: "volume", Name: "appdata", Destination: path.posix.resolve("/app", dir.replace(/\\/g, "/")) }];
    const env: Record<string, string | undefined> = {
        STORAGE_LOCAL_DIR: dir,
        POSTGRES_CONNECTION_STRING: "",
        DATABASE_URL: "",
        EMPEROR_UPDATE_IMAGE: TARGET_REF,
        ...envOverrides,
    };
    return {
        isDockerAvailable: () => true,
        getOwnContainerId: async () => oldId,
        dockerCall: (method: string, requestPath: string, body?: unknown) => fake.call(method, requestPath, body),
        dockerPull: async () => "pulled",
        appVersion: () => "0.46.5",
        now: clock.now,
        env,
    };
}

test("startDockerUpdate reports already up to date and does not launch a helper", async (t) => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    const fixture = seedSwap(fake, { runningImageId: NEW_IMAGE_ID });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emperor-update-uptodate-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const result = await startDockerUpdate({
        automatic: false,
        deps: startDeps(fake, clock, fixture.oldId, dir),
    });
    assert.equal(result.started, false);
    assert.equal(result.alreadyUpToDate, true);
    assert.equal(result.refused, false);
    assert.equal(result.steps.some((s) => s.step === "already-up-to-date" && s.status === "ok"), true);
    assert.equal(fake.calls.some((c) => c.method === "POST" && c.path === "/containers/create"), false);
});

test("startDockerUpdate refuses an older image", async (t) => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    const fixture = seedSwap(fake, { newVersion: "v0.46.4" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emperor-update-older-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const result = await startDockerUpdate({
        automatic: false,
        deps: startDeps(fake, clock, fixture.oldId, dir),
    });
    assert.equal(result.started, false);
    assert.equal(result.refused, true);
    assert.equal(result.steps.some((s) => s.step === "version-guard" && s.status === "error"), true);
    assert.equal(fake.calls.some((c) => c.method === "POST" && c.path === "/containers/create"), false);
});

test("startDockerUpdate launches the helper from the running image id with a safe config", async (t) => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    const fixture = seedSwap(fake);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emperor-update-start-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const result = await startDockerUpdate({
        automatic: true,
        deps: startDeps(fake, clock, fixture.oldId, dir),
    });
    assert.equal(result.started, true);
    assert.equal(result.refused, false);
    assert.ok(result.id);

    const helperCreate = fake.createdBodies.find((b) => b.name === null)?.body;
    assert.ok(helperCreate);
    assert.equal(helperCreate.Image, OLD_IMAGE_ID);
    assert.deepEqual(helperCreate.Cmd, ["node", "/app/emperor-updater.js"]);
    assert.equal(helperCreate.User, "0");
    const labels = helperCreate.Labels as Record<string, string>;
    assert.equal(labels["org.emperorclaw.role"], "updater");
    assert.equal(labels["com.centurylinklabs.watchtower.enable"], "false");
    const hostConfig = helperCreate.HostConfig as Json;
    assert.deepEqual(hostConfig.VolumesFrom, [fixture.oldId]);
    assert.equal(hostConfig.NetworkMode, "none");
    assert.deepEqual(hostConfig.RestartPolicy, { Name: "unless-stopped" });
    const env = helperCreate.Env as string[];
    assert.equal(env.some((e) => e === `EMPEROR_UPDATE_ID=${result.id}`), true);
    assert.equal(env.some((e) => e === `EMPEROR_UPDATE_OLD_CONTAINER_ID=${fixture.oldId}`), true);
    assert.equal(env.some((e) => e === `EMPEROR_UPDATE_TARGET_REF=${TARGET_REF}`), true);
    assert.equal(env.some((e) => e === `EMPEROR_UPDATE_TARGET_IMAGE_ID=${NEW_IMAGE_ID}`), true);
    assert.equal(env.some((e) => e === "EMPEROR_UPDATE_AUTOMATIC=1"), true);
    assert.equal(env.some((e) => e.includes("POSTGRES") || e.includes("SECRET")), false);

    const last = readLastUpdate({ STORAGE_LOCAL_DIR: dir });
    assert.ok(last);
    assert.equal(last.status, "running");
    assert.equal(last.id, result.id);
    assert.equal(last.automatic, true);
    assert.equal(fake.calls.some((c) => c.method === "POST" && c.path.endsWith("/start")), true);
});

test("backup picks the right Postgres container among several", async () => {
    const appInfo = {
        NetworkSettings: { Networks: { appnet: {} } },
    };
    const containers = [
        {
            Id: "pg-other",
            Names: ["/other-postgres"],
            Image: "postgres:16",
            NetworkSettings: { Networks: { othernet: { Aliases: ["db"] } } },
        },
        {
            Id: "pg-right",
            Names: ["/emperorclaw-db"],
            Image: "postgres:17-alpine",
            NetworkSettings: { Networks: { appnet: { Aliases: ["db", "postgres-db"] } } },
        },
        {
            Id: "pg-second",
            Names: ["/another-postgres"],
            Image: "postgres:15",
            NetworkSettings: { Networks: { appnet: { Aliases: ["other-db"] } } },
        },
    ];
    const dockerCall = async (method: string, requestPath: string) => {
        if (method === "GET" && requestPath === "/containers/json") {
            return { code: 200, data: containers };
        }
        const listed = containers.find((container) => requestPath === `/containers/${container.Id}/json`);
        if (listed) return { code: 200, data: listed };
        return { code: 404, data: null };
    };

    const byAlias = await findPostgresContainer(
        dockerCall,
        parsePgConn("postgres://user:pass@db:5432/emperor") as NonNullable<ReturnType<typeof parsePgConn>>,
        appInfo,
    );
    assert.equal(byAlias, "pg-right");

    const byName = await findPostgresContainer(
        dockerCall,
        parsePgConn("postgres://user:pass@emperorclaw-db:5432/emperor") as NonNullable<ReturnType<typeof parsePgConn>>,
        appInfo,
    );
    assert.equal(byName, "pg-right");

    // Not knowing which one it is must stop the update, not skip the backup.
    await assert.rejects(findPostgresContainer(
        async (method, requestPath) => requestPath === "/containers/json" ? dockerCall(method, requestPath) : { code: 500, data: null },
        parsePgConn("postgres://user:pass@db:5432/emperor") as NonNullable<ReturnType<typeof parsePgConn>>,
        appInfo,
    ), /HTTP 500/);

    const noMatchAmongSeveral = await findPostgresContainer(
        dockerCall,
        parsePgConn("postgres://user:pass@missing:5432/emperor") as NonNullable<ReturnType<typeof parsePgConn>>,
        appInfo,
    );
    assert.equal(noMatchAmongSeveral, null);

    const singlePostgresCall = async (method: string, requestPath: string) => {
        if (method === "GET" && requestPath === "/containers/json") {
            return { code: 200, data: [containers[0]] };
        }
        return { code: 404, data: null };
    };
    const sole = await findPostgresContainer(
        singlePostgresCall,
        parsePgConn("postgres://user:pass@missing:5432/emperor") as NonNullable<ReturnType<typeof parsePgConn>>,
        appInfo,
    );
    assert.equal(sole, "pg-other");
});

test("cleanup removes its own finished helper on boot, never another installation's, and no volumes", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    fake.addContainer({
        Id: "helper-finished",
        Name: "/updater-finished",
        Image: OLD_IMAGE_ID,
        Config: { Labels: { "org.emperorclaw.role": "updater", "org.emperorclaw.update.id": "u-mine" } },
        Labels: { "org.emperorclaw.role": "updater", "org.emperorclaw.update.id": "u-mine" },
        State: { Running: false, Status: "exited" },
    });
    fake.addContainer({
        Id: "helper-running",
        Name: "/updater-running",
        Image: OLD_IMAGE_ID,
        Config: { Labels: { "org.emperorclaw.role": "updater", "org.emperorclaw.update.id": "u-running" } },
        Labels: { "org.emperorclaw.role": "updater", "org.emperorclaw.update.id": "u-running" },
        State: { Running: false, Status: "restarting" },
    });
    fake.addContainer({
        Id: "app",
        Name: "/emperorclaw",
        Image: OLD_IMAGE_ID,
        Config: { Labels: {} },
        Labels: {},
        State: { Running: true, Status: "running" },
    });

    const removed = await cleanupFinishedUpdaters({
        dockerCall: (method, requestPath, body) => fake.call(method, requestPath, body),
        isDockerAvailable: () => true,
        readLastUpdate: () => ({ id: "u-mine", status: "succeeded", startedAt: "" } as UpdateResult),
    });
    assert.equal(removed, 1);
    assert.equal(fake.containers.has("helper-finished"), false);
    assert.equal(fake.containers.has("helper-running"), true);
    assert.equal(fake.containers.has("app"), true);
    assert.equal(fake.deletedVolumes, false);
});

test("endpoint config preserves only static network data", () => {
    assert.deepEqual(
        endpointConfig({
            name: "appnet",
            aliases: ["emperorclaw"],
            ipamConfig: { IPv4Address: "172.18.0.9" },
        }),
        { Aliases: ["emperorclaw"], IPAMConfig: { IPv4Address: "172.18.0.9" } },
    );
});

test("a healthy new version is kept when the old container cannot be removed", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake);
    fake.failOn = (method, requestPath) => method === "DELETE" && requestPath.includes(OLD_ID) ? { code: 500, data: {} } : null;
    const result = await runUpdater(updaterConfig(), updaterDeps(fake, clock, []));
    assert.equal(result.status, "succeeded");
    assert.match(result.message, /emperorclaw-previous/);
    const current = Array.from(fake.containers.values()).find((c) => c.Name === "/emperorclaw");
    assert.equal(current?.State.Running, true);
    assert.notEqual(current?.Id, OLD_ID);
});

test("a helper restarted after it finished does not repeat the update", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake);
    fake.newHealth = "unhealthy";
    const first = await runUpdater(updaterConfig(), updaterDeps(fake, clock, []));
    assert.equal(first.status, "rolled-back");
    fake.calls.length = 0;
    const again = await runUpdater(updaterConfig(), { ...updaterDeps(fake, clock, []), readResult: () => first });
    assert.equal(again.status, "rolled-back");
    assert.equal(fake.calls.some((c) => c.method !== "GET"), false);
});

test("a result file that cannot be written does not undo a good update", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake);
    const result = await runUpdater(updaterConfig(), { ...updaterDeps(fake, clock, []), writeResult: () => { throw new Error("disk full"); } });
    assert.equal(result.status, "succeeded");
    assert.equal(fake.selfRemoved, 1);
});

test("Docker errors while waiting for the new version do not trigger a rollback", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake);
    let started = false;
    let failures = 3;
    fake.failOn = (method, requestPath) => {
        if (method === "POST" && requestPath.endsWith("/start")) started = true;
        return started && method === "GET" && failures-- > 0 ? { code: 500, data: {} } : null;
    };
    assert.equal((await runUpdater(updaterConfig(), updaterDeps(fake, clock, []))).status, "succeeded");
});

test("Docker going away right after the old version stopped still ends with a running app", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake);
    const deps = updaterDeps(fake, clock, []);
    let sleeps = 0;
    const result = await runUpdater(updaterConfig(), {
        ...deps,
        dockerCall: async (method, requestPath, body) => {
            const response = await deps.dockerCall(method, requestPath, body);
            // The stop is done, but its answer never arrives.
            if (method === "POST" && requestPath.includes("/stop") && sleeps === 0) {
                fake.outage = true;
                throw new Error("socket hang up");
            }
            return response;
        },
        sleep: async (ms) => { await deps.sleep(ms); if (++sleeps === 4) fake.outage = false; },
    });
    assert.equal(result.status, "succeeded");
    assert.equal(Array.from(fake.containers.values()).find((c) => c.Name === "/emperorclaw")?.State.Running, true);
});

test("Docker staying away never writes a final result, so the helper resumes later", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake);
    fake.outage = true;
    const writes: UpdateResult[] = [];
    await assert.rejects(runUpdater(updaterConfig(), updaterDeps(fake, clock, writes)), DockerUnavailableError);
    assert.equal(writes.every((write) => write.status === "running"), true);
    assert.equal(fake.selfRemoved, 0);
});

test("a crash loop is rolled back well before the 10 minute limit", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake);
    fake.newHealth = "restart";
    const before = clock.now();
    const result = await runUpdater(updaterConfig(), updaterDeps(fake, clock, []));
    assert.equal(result.status, "rolled-back");
    assert.ok(clock.now() - before < 60_000);
});

test("without a health check, the app must answer before the old version is removed", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake);
    fake.appAnswers = false;
    const result = await runUpdater(updaterConfig(), updaterDeps(fake, clock, []));
    assert.equal(result.status, "rolled-back");
    assert.equal(fake.containers.get(OLD_ID)?.State.Running, true);
});

test("a stopped copy left by an earlier update does not block the next one", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake);
    const image = String(fake.containers.get(OLD_ID)?.Config.Image);
    fake.addContainer({ Id: "leftover", Name: "/emperorclaw-previous", Image: "x", Config: { Image: image }, State: { Running: false, Status: "exited" } });
    assert.equal((await runUpdater(updaterConfig(), updaterDeps(fake, clock, []))).status, "succeeded");
    assert.equal(fake.containers.has("leftover"), false);
});

test("anonymous volumes keep their data in the new container", () => {
    const plan = buildReplacementBody({
        Id: OLD_ID, Config: {}, HostConfig: { Binds: ["named:/data", "/host/x:/x:ro"] }, NetworkSettings: { Networks: {} },
        Mounts: [
            { Type: "volume", Name: "named", Destination: "/data", RW: true },
            { Type: "bind", Source: "/host/x", Destination: "/x", RW: false },
            { Type: "volume", Name: "f00d", Destination: "/app/.data/storage", RW: true },
        ],
    }, { Config: {} }, { Id: NEW_IMAGE_ID, Config: {} }, TARGET_REF);
    assert.deepEqual((plan.body.HostConfig as Json).Binds, ["named:/data", "/host/x:/x:ro", "f00d:/app/.data/storage"]);
});

test("an update is refused when files live inside the container", async (t) => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    const fixture = seedSwap(fake);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emperor-update-nomount-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const deps = startDeps(fake, clock, fixture.oldId, dir);
    fake.containers.get(fixture.oldId)!.Mounts = [];
    const result = await startDockerUpdate({ deps });
    assert.equal(result.refused, true);
    assert.equal(fake.createdBodies.length, 0);
    const mount = (Destination: string) => ({ Config: { WorkingDir: "/app" }, Mounts: [{ Type: "volume", Destination }] });
    assert.equal(storageIsMounted(mount("/app/.data/storage"), "./.data/storage"), true);
    assert.equal(storageIsMounted(mount("/app/.data"), "./.data/storage"), true);
    assert.equal(storageIsMounted(mount("/var/run/docker.sock"), "./.data/storage"), false);
});

test("a database on another server is never mistaken for a local Postgres", async () => {
    const list = [{ Id: "pg1", Names: ["/unrelated"], Image: "postgres:16", Ports: [{ PublicPort: 5433 }], NetworkSettings: { Networks: { n: { IPAddress: "172.18.0.4" } } } }];
    const call = async (_method: string, requestPath: string) => ({ code: 200, data: requestPath === "/containers/json" ? list : {} });
    const find = (host: string, port = 5433) => findPostgresContainer(call, { user: "u", password: "p", database: "d", host, port }, null);
    assert.equal(await find("db.example.com"), null);
    assert.equal(await find("8.8.8.8"), null);
    assert.equal(await find("host.docker.internal"), "pg1");
    assert.equal(await find("172.17.0.1"), "pg1");
    assert.equal(await find("172.18.0.4", 5432), "pg1");
    assert.equal(await find("192.168.1.20", 5432), null);
});

test("cleanup leaves an unfinished helper alone, then clears it once it is stale", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    const labels = { "org.emperorclaw.role": "updater", "org.emperorclaw.update.id": "u1" };
    fake.addContainer({ Id: "h1", Name: "/h1", Image: OLD_IMAGE_ID, Labels: labels, State: { Running: false, Status: "restarting" } });
    const last = { id: "u1", status: "running", startedAt: new Date(clock.now()).toISOString() } as UpdateResult;
    const clean = (now: number) => cleanupFinishedUpdaters({ now, dockerCall: (m, p, b) => fake.call(m, p, b), isDockerAvailable: () => true, readLastUpdate: () => last });
    assert.equal(await clean(clock.now() + 60_000), 0);
    assert.equal(await clean(clock.now() + 2 * 3_600_000), 1);
});

test("a short container id never makes the old container look like the new one", async (t) => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    const fixture = seedSwap(fake);
    const short = fixture.oldId.slice(0, 12);
    const result = await runUpdater({ ...updaterConfig(), oldContainerId: short }, updaterDeps(fake, clock, []));
    assert.equal(result.status, "succeeded");
    assert.equal(fake.containers.has(fixture.oldId), false);
    const app = Array.from(fake.containers.values()).find((c) => c.Name === "/emperorclaw");
    assert.equal(app?.State.Running, true);
    assert.equal(app?.Image === OLD_IMAGE_ID, false);

    const second = new FakeDocker(clock);
    seedSwap(second);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emperor-update-short-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const deps = startDeps(second, clock, fixture.oldId, dir);
    let launches = 0;
    const started = await startDockerUpdate({ deps: { ...deps, getOwnContainerId: async () => short }, beforeLaunch: async () => { launches++; } });
    assert.equal(started.started, true);
    assert.equal(launches, 1);
    const env = second.createdBodies.at(-1)?.body.Env as string[];
    assert.ok(env.includes(`EMPEROR_UPDATE_OLD_CONTAINER_ID=${fixture.oldId}`));
});

test("a rollback that cannot start the old version keeps trying instead of giving up", async () => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    seedSwap(fake);
    fake.newHealth = "unhealthy";
    const deps = updaterDeps(fake, clock, []);
    let refused = 0;
    const result = await runUpdater(updaterConfig(), {
        ...deps,
        dockerCall: async (method, requestPath, body) => {
            if (method === "POST" && requestPath === `/containers/${OLD_ID}/start` && refused < 25) { refused++; return { code: 500, data: null }; }
            return deps.dockerCall(method, requestPath, body);
        },
    });
    assert.equal(refused, 25);
    assert.equal(result.status, "rolled-back");
    assert.equal(fake.containers.get(OLD_ID)?.State.Running, true);
});

test("volumes declared without a name, with options or a trailing slash are carried over once", () => {
    const plan = buildReplacementBody({
        Id: OLD_ID, Config: {}, NetworkSettings: { Networks: {} },
        HostConfig: { Binds: ["a:/data:rw,Z", "b:/logs/"], Mounts: [{ Type: "volume", Target: "/files" }] },
        Mounts: [
            { Type: "volume", Name: "a", Destination: "/data", RW: true },
            { Type: "volume", Name: "b", Destination: "/logs", RW: true },
            { Type: "volume", Name: "f00d", Destination: "/files", RW: true },
        ],
    }, { Config: {} }, { Id: NEW_IMAGE_ID, Config: {} }, TARGET_REF);
    const host = plan.body.HostConfig as Json;
    assert.deepEqual(host.Binds, ["a:/data:rw,Z", "b:/logs/"]);
    assert.deepEqual(host.Mounts, [{ Type: "volume", Target: "/files", Source: "f00d" }]);
});

test("a container of another image under the app's name is never adopted or deleted", async () => {
    for (const [ownName, configured] of [["/emperorclaw-previous", "emperorclaw-previous"], ["/emperorclaw", "emperorclaw"]]) {
        for (const health of ["healthy", "unhealthy"] as const) {
            const clock = makeClock();
            const fake = new FakeDocker(clock);
            seedSwap(fake);
            fake.newHealth = health;
            fake.containers.get(OLD_ID)!.Name = ownName;
            // What a failed rollback leaves, or simply someone else's container.
            const other = ownName === "/emperorclaw" ? "/emperorclaw-previous" : "/emperorclaw";
            fake.addContainer({ Id: "other", Name: other, Image: "sha256:other", Config: { Image: "unrelated:1" }, State: { Running: true, Status: "running" } });
            const result = await runUpdater({ ...updaterConfig(), oldContainerName: configured }, updaterDeps(fake, clock, []));
            assert.equal(fake.containers.has("other"), true, `${ownName} ${health}: the other container is kept`);
            const app = Array.from(fake.containers.values()).find((c) => c.Name === ownName);
            assert.equal(app?.State.Running, true, `${ownName} ${health}: ${result.status} ${result.message}`);
        }
    }
});

test("another installation's running helper does not block an update; its own does", async (t) => {
    const clock = makeClock();
    const fake = new FakeDocker(clock);
    const fixture = seedSwap(fake);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "emperor-update-two-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const labels = { "org.emperorclaw.role": "updater", "org.emperorclaw.update.id": "someone-else" };
    fake.addContainer({ Id: "h-other", Name: "/h-other", Image: OLD_IMAGE_ID, Labels: labels, State: { Running: true, Status: "running" } });
    const deps = startDeps(fake, clock, fixture.oldId, dir);
    assert.equal((await startDockerUpdate({ deps })).started, true);
    assert.equal(fake.containers.has("h-other"), true);
    const second = await startDockerUpdate({ deps });
    assert.equal(second.started, false);
    assert.equal(second.refused, true);
});
