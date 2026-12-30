import test from "node:test";
import assert from "node:assert/strict";
import {
    AGENT_APP_ALIAS,
    AGENT_NETWORK_LABEL,
    agentNetworkKey,
    agentNetworkName,
    appNetworkAliases,
    chooseOwnNetwork,
    endpointHostMatchesNetwork,
    ensureAgentNetwork,
    findEndpointConflict,
    moveExistingAgentsToAgentNetwork,
    sanitizeAgentNetworkKey,
} from "../../src/lib/agent-network";

type Call = { method: string; path: string; body?: unknown };
type Handler = (method: string, path: string, body?: unknown) => Promise<{ code: number; data: unknown }> | { code: number; data: unknown };

function fakeDocker(handler: Handler) {
    const calls: Call[] = [];
    const dockerCall = async (method: string, path: string, body?: unknown) => {
        calls.push({ method, path, body });
        return handler(method, path, body);
    };
    return { calls, dockerCall };
}

const appInfo = (overrides: Record<string, unknown> = {}) => ({
    Id: "app1",
    Name: "/emperorclaw-new",
    Config: { Labels: {} as Record<string, string> },
    NetworkSettings: { Networks: { appnet: {} } as Record<string, unknown> },
    ...overrides,
});

/** Like the real API: the list reports null aliases, only inspect returns them. */
function dockerReads(containers: { Id: string; NetworkSettings: { Networks: Record<string, object> } }[], path: string) {
    if (path.startsWith("/containers/json")) {
        return { code: 200, data: containers.map((c) => ({
            ...c,
            NetworkSettings: { Networks: Object.fromEntries(Object.entries(c.NetworkSettings.Networks).map(([name, net]) => [name, { ...net, Aliases: null, DNSNames: null }])) },
        })) };
    }
    const one = containers.find((c) => path === `/containers/${c.Id}/json`);
    return one ? { code: 200, data: one } : null;
}

test("agent network name uses the compose project, then the container name without -new", () => {
    assert.equal(
        agentNetworkName({ Name: "/emperorclaw-new", Config: { Labels: { "com.docker.compose.project": "My Project" } } }),
        "emperor-agents-my-project",
    );
    assert.equal(
        agentNetworkKey({ Name: "/emperorclaw-new", Config: { Labels: {} } }),
        "emperorclaw",
    );
    assert.equal(sanitizeAgentNetworkKey("  Weird__Proj.1  "), "weird__proj.1");
    assert.equal(sanitizeAgentNetworkKey("!!!"), "default");
});

test("app network aliases include emperor-app, the base name and the actual name", () => {
    assert.deepEqual(appNetworkAliases({ Name: "/emperorclaw-new" }), [
        AGENT_APP_ALIAS,
        "emperorclaw",
        "emperorclaw-new",
    ]);
    assert.deepEqual(appNetworkAliases({ Name: "/emperorclaw" }), [AGENT_APP_ALIAS, "emperorclaw"]);
});

test("the app's primary network ignores the agents network regardless of order", () => {
    assert.equal(chooseOwnNetwork(["emperor-agents-proj", "appnet"], null), "appnet");
    assert.equal(chooseOwnNetwork(["appnet", "emperor-agents-proj"], null), "appnet");
    assert.equal(chooseOwnNetwork(["shared-agents", "appnet"], "shared-agents"), "appnet");
    assert.equal(chooseOwnNetwork(["emperor-agents-proj"], null), "emperor-agents-proj");
    assert.equal(chooseOwnNetwork([], null), "bridge");
});

test("ensureAgentNetwork creates the bridge network with its label and connects the app", async () => {
    const { calls, dockerCall } = fakeDocker((method, path) => {
        if (method === "GET" && path === "/containers/app1/json") return { code: 200, data: appInfo() };
        if (method === "GET" && path.startsWith("/networks/")) return { code: 404, data: { message: "not found" } };
        if (method === "POST" && path === "/networks/create") return { code: 201, data: { Id: "net1" } };
        if (method === "POST" && path.endsWith("/connect")) return { code: 200, data: {} };
        throw new Error(`unexpected ${method} ${path}`);
    });

    const name = await ensureAgentNetwork({
        dockerCall,
        getOwnContainerId: async () => "app1",
        isDockerAvailable: () => true,
        env: {},
        warn: () => {},
    });

    assert.equal(name, "emperor-agents-emperorclaw");
    const create = calls.find((c) => c.path === "/networks/create");
    assert.deepEqual(create?.body, {
        Name: "emperor-agents-emperorclaw",
        Driver: "bridge",
        Labels: { [AGENT_NETWORK_LABEL]: "emperorclaw" },
    });
    const connect = calls.find((c) => c.method === "POST" && c.path.endsWith("/connect"));
    assert.deepEqual(connect?.body, {
        Container: "app1",
        EndpointConfig: { Aliases: [AGENT_APP_ALIAS, "emperorclaw", "emperorclaw-new"] },
    });
});

test("network create is idempotent: a 409 is success", async () => {
    const { dockerCall } = fakeDocker((method, path) => {
        if (method === "GET" && path === "/containers/app1/json") return { code: 200, data: appInfo() };
        if (method === "GET" && path.startsWith("/networks/")) return { code: 404, data: {} };
        if (method === "POST" && path === "/networks/create") return { code: 409, data: { message: "exists" } };
        if (method === "POST" && path.endsWith("/connect")) return { code: 200, data: {} };
        throw new Error(`unexpected ${method} ${path}`);
    });

    const name = await ensureAgentNetwork({
        dockerCall,
        getOwnContainerId: async () => "app1",
        isDockerAvailable: () => true,
        env: {},
        warn: () => {},
    });

    assert.equal(name, "emperor-agents-emperorclaw");
});

test("an already attached app succeeds without a connect call", async () => {
    const info = appInfo({
        NetworkSettings: { Networks: { appnet: {}, "emperor-agents-emperorclaw": {} } },
    });
    const { calls, dockerCall } = fakeDocker((method, path) => {
        if (method === "GET" && path === "/containers/app1/json") return { code: 200, data: info };
        if (method === "GET" && path.startsWith("/networks/")) return { code: 200, data: {} };
        throw new Error(`unexpected ${method} ${path}`);
    });

    const name = await ensureAgentNetwork({
        dockerCall,
        getOwnContainerId: async () => "app1",
        isDockerAvailable: () => true,
        env: {},
        warn: () => {},
    });

    assert.equal(name, "emperor-agents-emperorclaw");
    assert.equal(calls.some((c) => c.path.endsWith("/connect")), false);
});

test("legacy mode changes nothing when the automatic network never existed", async () => {
    const { calls, dockerCall } = fakeDocker((_method, path) => path === "/containers/app1/json" ? { code: 200, data: appInfo() } : { code: 404, data: {} });
    const result = await ensureAgentNetwork({ dockerCall, getOwnContainerId: async () => "app1", isDockerAvailable: () => true, env: { EMPEROR_AGENT_NETWORK: "legacy" }, warn: () => {} });
    assert.equal(result, null);
    assert.equal(calls.some((c) => c.method !== "GET"), false);
});

test("a custom network is used as-is and never created", async () => {
    const { calls, dockerCall } = fakeDocker((method, path) => {
        if (method === "GET" && path === "/containers/app1/json") return { code: 200, data: appInfo() };
        if (method === "GET" && path.startsWith("/networks/emperor-agents-")) return { code: 404, data: {} };
        if (method === "GET" && path === "/networks/shared-agents") return { code: 200, data: {} };
        if (method === "POST" && path === "/networks/shared-agents/connect") return { code: 200, data: {} };
        throw new Error(`unexpected ${method} ${path}`);
    });

    const name = await ensureAgentNetwork({
        dockerCall,
        getOwnContainerId: async () => "app1",
        isDockerAvailable: () => true,
        env: { EMPEROR_AGENT_NETWORK: "shared-agents" },
        warn: () => {},
    });

    assert.equal(name, "shared-agents");
    assert.equal(calls.some((c) => c.path === "/networks/create"), false);
    assert.equal(calls.some((c) => c.path === "/networks/shared-agents/connect"), true);
});

test("a missing custom network falls back without creating it", async () => {
    const warnings: string[] = [];
    const { calls, dockerCall } = fakeDocker((method, path) => {
        if (method === "GET" && path === "/containers/app1/json") return { code: 200, data: appInfo() };
        if (method === "GET" && path.startsWith("/networks/emperor-agents-")) return { code: 404, data: {} };
        if (method === "GET" && path === "/networks/missing-agents") return { code: 404, data: {} };
        throw new Error(`unexpected ${method} ${path}`);
    });

    const name = await ensureAgentNetwork({
        dockerCall,
        getOwnContainerId: async () => "app1",
        isDockerAvailable: () => true,
        env: { EMPEROR_AGENT_NETWORK: "missing-agents" },
        warn: (message) => warnings.push(message),
    });

    assert.equal(name, null);
    assert.equal(calls.some((c) => c.path === "/networks/create"), false);
    assert.equal(warnings.some((w) => w.includes("does not exist")), true);
});

test("a failed network create falls back and logs a warning", async () => {
    const warnings: string[] = [];
    const { calls, dockerCall } = fakeDocker((method, path) => {
        if (method === "GET" && path === "/containers/app1/json") return { code: 200, data: appInfo() };
        if (method === "GET" && path.startsWith("/networks/")) return { code: 404, data: {} };
        if (method === "POST" && path === "/networks/create") return { code: 500, data: { message: "boom" } };
        throw new Error(`unexpected ${method} ${path}`);
    });

    const name = await ensureAgentNetwork({
        dockerCall,
        getOwnContainerId: async () => "app1",
        isDockerAvailable: () => true,
        env: {},
        warn: (message) => warnings.push(message),
    });

    assert.equal(name, null);
    assert.equal(calls.some((c) => c.path.endsWith("/connect")), false);
    assert.equal(warnings.some((w) => w.includes("could not create")), true);
});

test("the endpoint rule matches a container name or alias on the app network only", async () => {
    const containers = [
        {
            Id: "ollama1",
            Names: ["/ollama"],
            NetworkSettings: { Networks: { appnet: { Aliases: ["ollama", "llm-alias"] } } },
        },
        {
            Id: "other1",
            Names: ["/other"],
            NetworkSettings: { Networks: { othernet: { Aliases: ["other"] } } },
        },
    ];

    assert.deepEqual(
        endpointHostMatchesNetwork("http://ollama:11434/v1", containers, "appnet"),
        { host: "ollama", container: "ollama", matchedHost: "ollama" },
    );
    assert.equal(
        endpointHostMatchesNetwork("http://llm-alias:11434", containers, "appnet").container,
        "ollama",
    );
    assert.equal(
        endpointHostMatchesNetwork("http://other:11434", containers, "appnet").container,
        null,
    );
    assert.equal(
        endpointHostMatchesNetwork("http://public.example:11434", containers, "appnet").container,
        null,
    );

    const { dockerCall } = fakeDocker((method, path) => {
        if (method === "GET") {
            const reply = dockerReads(containers, path);
            if (reply) return reply;
        }
        throw new Error(`unexpected ${method} ${path}`);
    });
    const found = await findEndpointConflict("http://ollama:11434", "appnet", { dockerCall });
    assert.deepEqual(found, { conflict: true, container: "ollama", checked: true });
});

test("endpoint conflict check is conservative when the container list is unavailable", async () => {
    const { dockerCall } = fakeDocker(() => ({ code: 500, data: {} }));
    const found = await findEndpointConflict("http://ollama:11434", "appnet", { dockerCall });
    assert.equal(found.conflict, true);
    assert.equal(found.checked, false);
});

test("existing agents connect to the new network before disconnecting from the app network", async () => {
    const own = appInfo({
        NetworkSettings: { Networks: { appnet: {}, agentsnet: { Aliases: [AGENT_APP_ALIAS] } } },
    });
    const containers = [
        {
            Id: "agent1",
            Names: ["/hermes-a"],
            Labels: { "org.emperorclaw.managed-runtime": "hermes" },
            NetworkSettings: { Networks: { appnet: {} } },
        },
        {
            Id: "ollama1",
            Names: ["/ollama"],
            Labels: {},
            NetworkSettings: { Networks: { appnet: {} } },
        },
    ];
    const { calls, dockerCall } = fakeDocker((method, path) => {
        if (method === "GET" && path === "/containers/app1/json") return { code: 200, data: own };
        if (method === "GET") {
            const reply = dockerReads(containers, path);
            if (reply) return reply;
        }
        if (method === "POST" && path === "/networks/agentsnet/connect") return { code: 200, data: {} };
        if (method === "POST" && path === "/networks/appnet/disconnect") return { code: 200, data: {} };
        throw new Error(`unexpected ${method} ${path}`);
    });

    const result = await moveExistingAgentsToAgentNetwork({
        network: "agentsnet",
        primaryNetwork: "appnet",
        endpoints: { agent1: null, agent2: null },
        dockerCall,
        getOwnContainerId: async () => "app1",
        isDockerAvailable: () => true,
        warn: () => {},
    });

    assert.deepEqual(result.moved, ["hermes-a"]);
    assert.equal(result.failed.length, 0);
    const connectIndex = calls.findIndex((c) => c.path === "/networks/agentsnet/connect");
    const disconnectIndex = calls.findIndex((c) => c.path === "/networks/appnet/disconnect");
    assert.ok(connectIndex >= 0 && disconnectIndex > connectIndex);
    assert.deepEqual(calls[connectIndex].body, {
        Container: "agent1",
        EndpointConfig: { Aliases: ["hermes-a"] },
    });
    assert.deepEqual(calls[disconnectIndex].body, { Container: "agent1", Force: false });
});

test("existing agents are left alone while the app is not attached to the agents network", async () => {
    const own = appInfo();
    const { calls, dockerCall } = fakeDocker((method, path) => {
        if (method === "GET" && path === "/containers/app1/json") return { code: 200, data: own };
        throw new Error(`unexpected ${method} ${path}`);
    });

    const result = await moveExistingAgentsToAgentNetwork({
        network: "agentsnet",
        primaryNetwork: "appnet",
        endpoints: { agent1: null, agent2: null },
        dockerCall,
        getOwnContainerId: async () => "app1",
        isDockerAvailable: () => true,
        warn: () => {},
    });

    assert.equal(result.moved.length, 0);
    assert.equal(calls.some((c) => c.method === "POST"), false);
});

test("one failing agent does not stop the others", async () => {
    const own = appInfo({
        NetworkSettings: { Networks: { appnet: {}, agentsnet: {} } },
    });
    const containers = [
        {
            Id: "agent1",
            Names: ["/hermes-a"],
            Labels: { "org.emperorclaw.managed-runtime": "hermes" },
            NetworkSettings: { Networks: { appnet: {} } },
        },
        {
            Id: "agent2",
            Names: ["/hermes-b"],
            Labels: { "org.emperorclaw.managed-runtime": "hermes" },
            NetworkSettings: { Networks: { appnet: {} } },
        },
    ];
    const { calls, dockerCall } = fakeDocker((method, path, body) => {
        if (method === "GET" && path === "/containers/app1/json") return { code: 200, data: own };
        if (method === "GET") {
            const reply = dockerReads(containers, path);
            if (reply) return reply;
        }
        if (method === "POST" && path === "/networks/agentsnet/connect") {
            const id = (body as { Container?: string })?.Container;
            return id === "agent1" ? { code: 500, data: { message: "boom" } } : { code: 200, data: {} };
        }
        if (method === "POST" && path === "/networks/appnet/disconnect") return { code: 200, data: {} };
        throw new Error(`unexpected ${method} ${path}`);
    });

    const result = await moveExistingAgentsToAgentNetwork({
        network: "agentsnet",
        primaryNetwork: "appnet",
        endpoints: { agent1: null, agent2: null },
        dockerCall,
        getOwnContainerId: async () => "app1",
        isDockerAvailable: () => true,
        warn: () => {},
    });

    assert.deepEqual(result.failed, ["hermes-a"]);
    assert.deepEqual(result.moved, ["hermes-b"]);
    const disconnects = calls.filter((c) => c.path === "/networks/appnet/disconnect");
    assert.equal(disconnects.length, 1);
    assert.deepEqual(disconnects[0].body, { Container: "agent2", Force: false });
});

test("an agent whose custom LLM endpoint is on the app network is skipped with a warning", async () => {
    const own = appInfo({
        NetworkSettings: { Networks: { appnet: {}, agentsnet: {} } },
    });
    const containers = [
        {
            Id: "agent1",
            Names: ["/hermes-a"],
            Labels: { "org.emperorclaw.managed-runtime": "hermes" },
            NetworkSettings: { Networks: { appnet: {} } },
        },
        {
            Id: "ollama1",
            Names: ["/ollama"],
            Labels: {},
            NetworkSettings: { Networks: { appnet: { Aliases: ["ollama"] } } },
        },
    ];
    const { calls, dockerCall } = fakeDocker((method, path) => {
        if (method === "GET" && path === "/containers/app1/json") return { code: 200, data: own };
        if (method === "GET") {
            const reply = dockerReads(containers, path);
            if (reply) return reply;
        }
        throw new Error(`unexpected ${method} ${path}`);
    });

    const result = await moveExistingAgentsToAgentNetwork({
        network: "agentsnet",
        primaryNetwork: "appnet",
        endpoints: { agent1: "http://ollama:11434" },
        dockerCall,
        getOwnContainerId: async () => "app1",
        isDockerAvailable: () => true,
        warn: () => {},
    });

    assert.deepEqual(result.skipped, ["hermes-a"]);
    assert.equal(result.moved.length, 0);
    assert.equal(calls.some((c) => c.method === "POST"), false);
    assert.equal(result.warnings.some((w) => w.includes("http://ollama") || w.includes('"ollama"')), true);
});

test("a Compose service alias is found although the container list omits aliases", async () => {
    const containers = [{ Id: "o1", Names: ["/proj-ollama-1"], NetworkSettings: { Networks: { appnet: { Aliases: ["ollama"] } } } }];
    const { dockerCall } = fakeDocker((_method, path) => dockerReads(containers, path) ?? { code: 404, data: {} });
    assert.equal((await findEndpointConflict("http://ollama:11434", "appnet", { dockerCall })).container, "proj-ollama-1");
});

test("another installation's agents on the same network are never moved", async () => {
    const own = appInfo({ NetworkSettings: { Networks: { appnet: {}, agentsnet: {} } } });
    const containers = [{ Id: "foreign", Names: ["/x"], Labels: { "org.emperorclaw.managed-runtime": "hermes" }, NetworkSettings: { Networks: { appnet: {} } } }];
    const { calls, dockerCall } = fakeDocker((_method, path) => path === "/containers/app1/json" ? { code: 200, data: own } : dockerReads(containers, path) ?? { code: 404, data: {} });
    await moveExistingAgentsToAgentNetwork({ network: "agentsnet", primaryNetwork: "appnet", endpoints: {}, dockerCall, getOwnContainerId: async () => "app1", isDockerAvailable: () => true, warn: () => {} });
    assert.equal(calls.some((c) => c.method === "POST"), false);
});

test("legacy mode keeps the app reachable for agents already on the automatic network", async () => {
    const own = appInfo();
    const { calls, dockerCall } = fakeDocker((method, path) => {
        if (path === "/containers/app1/json") return { code: 200, data: own };
        if (method === "GET" && path.startsWith("/networks/")) return { code: 200, data: {} };
        return { code: 200, data: {} };
    });
    const name = await ensureAgentNetwork({ dockerCall, getOwnContainerId: async () => "app1", isDockerAvailable: () => true, env: { EMPEROR_AGENT_NETWORK: "legacy" }, warn: () => {} });
    assert.equal(name, null);
    assert.equal(calls.filter((c) => c.method === "POST" && c.path.endsWith("/connect")).length, 1);
});

test("the agents network name does not change while an update has the app renamed", () => {
    for (const name of ["/emperorclaw", "/emperorclaw-previous", "/emperorclaw-new"]) {
        assert.equal(agentNetworkName({ Name: name, Config: { Labels: {} } }), "emperor-agents-emperorclaw");
    }
});

test("a model endpoint given by address counts as on the app network", async () => {
    const dockerCall = async (_method: string, path: string) => path.startsWith("/networks/")
        ? { code: 200, data: { IPAM: { Config: [{ Subnet: "172.18.0.0/16" }] } } }
        : { code: 200, data: [] };
    const conflict = async (url: string) => (await findEndpointConflict(url, "appnet", { dockerCall })).conflict;
    assert.equal(await conflict("http://172.18.0.4:11434/v1"), true);
    assert.equal(await conflict("http://192.168.1.50:11434/v1"), false);
    const broken = async (_method: string, path: string) => path.startsWith("/networks/") ? { code: 500, data: null } : { code: 200, data: [] };
    assert.equal((await findEndpointConflict("http://172.18.0.4/v1", "appnet", { dockerCall: broken })).conflict, true);
});
