import {
    buildReplacementBody,
    endpointConfig,
    type ReplacementPlan,
} from "./container-body";

export type DockerCall = (method: string, path: string, body?: unknown) => Promise<{ code: number; data: unknown }>;

export type UpdateStatus = "running" | "succeeded" | "rolled-back" | "failed";

export type UpdateResult = {
    id: string;
    status: UpdateStatus;
    fromVersion: string;
    toVersion: string;
    step: string;
    message: string;
    startedAt: string;
    finishedAt: string | null;
    automatic: boolean;
    /** The replaced image, removed once nothing uses it. */
    fromImageId?: string;
};

export type UpdaterConfig = {
    id: string;
    oldContainerId: string;
    oldContainerName?: string;
    targetRef: string;
    targetImageId: string;
    automatic?: boolean;
    fromVersion?: string;
    toVersion?: string;
};

export type UpdaterDeps = {
    dockerCall: DockerCall;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    writeResult: (result: UpdateResult) => void | Promise<void>;
    readResult?: () => UpdateResult | null | Promise<UpdateResult | null>;
    removeSelf: () => void | Promise<void>;
    healthTimeoutMs?: number;
    pollMs?: number;
};

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as JsonObject
        : {};
}

function fieldString(obj: JsonObject, key: string): string {
    const value = obj[key];
    return typeof value === "string" ? value : "";
}

function containerName(info: JsonObject): string {
    return fieldString(info, "Name").replace(/^\/+/, "");
}

function isRunning(info: JsonObject): boolean {
    const state = asObject(info.State);
    if (typeof state.Running === "boolean") return state.Running;
    return state.Status === "running";
}

function versionFromImage(info: JsonObject): string | null {
    const config = asObject(info.Config);
    const env = Array.isArray(config.Env) ? config.Env : [];
    for (const entry of env) {
        if (typeof entry === "string" && entry.startsWith("APP_VERSION=")) {
            const version = entry.slice("APP_VERSION=".length).trim().replace(/^v(?=\d)/i, "");
            if (version) return version;
        }
    }
    return null;
}

class UpdaterStepError extends Error {
    step: string;
    constructor(step: string, message: string) {
        super(message);
        this.name = "UpdaterStepError";
        this.step = step;
    }
}

/** Docker did not answer, so nothing is known about the containers. Never a reason to give up. */
export class DockerUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "DockerUnavailableError";
    }
}

async function getContainer(call: DockerCall, ref: string): Promise<JsonObject | null> {
    const { code, data } = await call("GET", `/containers/${encodeURIComponent(ref)}/json`);
    if (code === 200) return asObject(data);
    if (code === 404) return null;
    throw new DockerUnavailableError(`inspect container HTTP ${code}`);
}

async function getImage(call: DockerCall, ref: string): Promise<JsonObject> {
    const { code, data } = await call("GET", `/images/${encodeURIComponent(ref)}/json`);
    if (code !== 200) throw new UpdaterStepError("inspect-image", `inspect image HTTP ${code}`);
    return asObject(data);
}

async function getImageOrNull(call: DockerCall, ref: string): Promise<JsonObject | null> {
    if (!ref) return null;
    const { code, data } = await call("GET", `/images/${encodeURIComponent(ref)}/json`);
    if (code === 200) return asObject(data);
    if (code === 404) return null;
    throw new DockerUnavailableError(`inspect image HTTP ${code}`);
}

async function listContainers(call: DockerCall): Promise<JsonObject[]> {
    const { code, data } = await call("GET", "/containers/json?all=1");
    if (code !== 200 || !Array.isArray(data)) return [];
    return data.map((item) => asObject(item));
}

/** The container under the app's name is only ours when it runs the image being installed. */
async function findNewByName(call: DockerCall, name: string, oldId: string, targetImageId: string): Promise<JsonObject | null> {
    if (!name) return null;
    const info = await getContainer(call, name);
    if (info && fieldString(info, "Id") !== oldId && fieldString(info, "Image") === targetImageId) return info;
    return null;
}

async function findNewByImage(call: DockerCall, targetImageId: string, targetRef: string, oldId: string): Promise<JsonObject | null> {
    const containers = await listContainers(call);
    for (const c of containers) {
        const id = fieldString(c, "Id");
        if (!id || id === oldId) continue;
        const image = fieldString(c, "Image");
        if (image && (image === targetImageId || image === targetRef)) return await getContainer(call, id);
    }
    return null;
}

function isAlreadyConnected(response: { code: number; data: unknown }): boolean {
    if (response.code === 200 || response.code === 204) return true;
    if (response.code !== 403 && response.code !== 409) return false;
    const text = typeof response.data === "string" ? response.data : JSON.stringify(response.data ?? "");
    return /already (exists|connected)/i.test(text);
}

/** A crash loop, as opposed to one restart while the database comes up. */
const MAX_RESTARTS = 5;

async function waitUntilHealthy(
    call: DockerCall,
    newId: string,
    deps: UpdaterDeps,
    healthTimeoutMs: number,
    pollMs: number,
): Promise<void> {
    const waitStart = deps.now();
    for (;;) {
        let info: JsonObject | null;
        try {
            info = await getContainer(call, newId);
        } catch (error) {
            // Docker itself may be busy or restarting; that says nothing about the app.
            if (deps.now() - waitStart >= healthTimeoutMs) throw error;
            await deps.sleep(pollMs);
            continue;
        }
        if (!info) throw new UpdaterStepError("health", "new container disappeared");
        const state = asObject(info.State);
        const status = fieldString(state, "Status");
        if (status === "exited" || status === "dead") {
            throw new UpdaterStepError("health", `new container ${status}`);
        }
        // Docker reports the restart count next to State, not inside it.
        const restartCount = typeof info.RestartCount === "number" ? info.RestartCount : 0;
        if (restartCount >= MAX_RESTARTS) {
            throw new UpdaterStepError("health", "new container keeps restarting");
        }

        const health = asObject(state.Health);
        const healthStatus = fieldString(health, "Status");
        if (healthStatus) {
            // "unhealthy" can be a long migration: keep waiting until the deadline.
            if (healthStatus === "healthy") return;
        } else {
            const running = state.Running === true || status === "running";
            if (running && await answersHealth(call, info, deps)) return;
        }

        if (deps.now() - waitStart >= healthTimeoutMs) {
            throw new UpdaterStepError("health", "timed out waiting for new container to become healthy");
        }
        await deps.sleep(pollMs);
    }
}

function errorMessage(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    return raw.replace(/\s+/g, " ").trim().slice(0, 500) || "update failed";
}

async function removeContainer(call: DockerCall, id: string, deps: UpdaterDeps): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt++) {
        const { code } = await call("DELETE", `/containers/${encodeURIComponent(id)}?force=true`);
        if (code === 204 || code === 200 || code === 404) return true;
        await deps.sleep(2_000);
    }
    return false;
}

function imageRepository(info: JsonObject): string {
    return fieldString(asObject(info.Config), "Image").replace(/@.*$/, "").replace(/:[^:/]*$/, "");
}

/** A stopped copy an earlier update could not remove would block every later rename. */
async function removeStalePrevious(call: DockerCall, name: string, current: JsonObject, deps: UpdaterDeps): Promise<void> {
    const stale = await getContainer(call, name);
    if (!stale || isRunning(stale) || fieldString(stale, "Id") === fieldString(current, "Id")) return;
    if (imageRepository(stale) !== imageRepository(current)) return;
    await removeContainer(call, fieldString(stale, "Id"), deps);
}

/** Ask the app itself, for containers that have no health check. */
async function answersHealth(call: DockerCall, info: JsonObject, deps: UpdaterDeps): Promise<boolean> {
    const env = asObject(info.Config).Env;
    const port = (Array.isArray(env) ? env : []).map((entry) => /^PORT=(\d+)$/.exec(String(entry))?.[1]).find(Boolean) ?? "3000";
    const created = await call("POST", `/containers/${encodeURIComponent(fieldString(info, "Id"))}/exec`, {
        Cmd: ["wget", "-q", "-T", "5", "-O", "/dev/null", `http://127.0.0.1:${port}/api/health`],
    });
    const execId = fieldString(asObject(created.data), "Id");
    if (created.code !== 201 || !execId) return false;
    const started = await call("POST", `/exec/${execId}/start`, { Detach: true });
    if (started.code !== 200 && started.code !== 204) return false;
    for (let attempt = 0; attempt < 8; attempt++) {
        await deps.sleep(1_000);
        const { data } = await call("GET", `/exec/${execId}/json`);
        const result = asObject(data);
        if (result.Running === false) return result.ExitCode === 0;
    }
    return false;
}

async function safeRemoveSelf(deps: UpdaterDeps): Promise<void> {
    try { await deps.removeSelf(); } catch { /* best effort */ }
}

const UNAVAILABLE_RETRIES = 60;
const UNAVAILABLE_WAIT_MS = 5_000;

/**
 * Every pass starts from what Docker reports, so when Docker stops answering
 * (a daemon restart, for example) the safe move is to wait and go again.
 * Still unavailable after that: throw, and the restart policy brings us back.
 */
export async function runUpdater(config: UpdaterConfig, deps: UpdaterDeps): Promise<UpdateResult> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await runUpdaterPass(config, deps);
        } catch (error) {
            if (!(error instanceof DockerUnavailableError) || attempt >= UNAVAILABLE_RETRIES) throw error;
            await deps.sleep(UNAVAILABLE_WAIT_MS);
        }
    }
}

async function runUpdaterPass(config: UpdaterConfig, deps: UpdaterDeps): Promise<UpdateResult> {
    const call: DockerCall = async (method, path, body) => {
        try {
            return await deps.dockerCall(method, path, body);
        } catch (error) {
            throw new DockerUnavailableError(errorMessage(error));
        }
    };
    const healthTimeoutMs = deps.healthTimeoutMs ?? 10 * 60_000;
    const pollMs = deps.pollMs ?? 2_000;

    let previous: UpdateResult | null = null;
    if (deps.readResult) {
        try { previous = await deps.readResult(); } catch { previous = null; }
    }
    // Finished, but this container was restarted before it could be removed.
    if (previous && previous.id === config.id && previous.status !== "running") {
        await safeRemoveSelf(deps);
        return previous;
    }
    const startedAt = previous && previous.id === config.id
        ? previous.startedAt
        : new Date(deps.now()).toISOString();

    const base = {
        id: config.id,
        fromVersion: config.fromVersion ?? "unknown",
        toVersion: config.toVersion ?? "unknown",
        startedAt,
        automatic: config.automatic ?? false,
        fromImageId: previous?.id === config.id ? previous.fromImageId : undefined,
    };
    const snapshot = (
        status: UpdateStatus,
        step: string,
        message: string,
        finishedAt: string | null,
    ): UpdateResult => ({
        id: base.id,
        status,
        fromVersion: base.fromVersion,
        toVersion: base.toVersion,
        step,
        message,
        startedAt: base.startedAt,
        finishedAt,
        automatic: base.automatic,
        ...(base.fromImageId ? { fromImageId: base.fromImageId } : {}),
    });

    const report = async (step: string, message: string): Promise<void> => {
        try {
            await deps.writeResult(snapshot("running", step, message, null));
        } catch { /* progress is best effort */ }
    };

    /** Never throws: the containers are already in their final state. */
    const writeFinal = async (result: UpdateResult): Promise<void> => {
        for (let attempt = 0; attempt < 3; attempt++) {
            try { await deps.writeResult(result); return; } catch { await deps.sleep(1_000); }
        }
    };

    let oldId = config.oldContainerId;
    let leftover = "";
    let oldInfo: JsonObject | null = null;
    let newInfo: JsonObject | null = null;
    let newId: string | null = null;
    let originalName = "";
    let previousName = "";
    let swapStarted = false;

    try {
        await report("starting", "Update helper started");
        oldInfo = await getContainer(call, oldId);
        // Ids are compared below, and a hostname is only the first 12 characters.
        if (oldInfo) oldId = fieldString(oldInfo, "Id") || oldId;

        if (oldInfo) {
            // The name when the update began: an app may really be called "x-previous".
            originalName = (config.oldContainerName ?? "").replace(/^\/+/, "")
                || containerName(oldInfo).replace(/-previous$/, "");
            previousName = originalName ? `${originalName}-previous` : "";
        } else if (config.oldContainerName) {
            originalName = config.oldContainerName.replace(/^\/+/, "");
            previousName = originalName ? `${originalName}-previous` : "";
        }

        newInfo = await findNewByName(call, originalName, oldId, config.targetImageId);
        if (!newInfo && !originalName && !oldInfo) {
            newInfo = await findNewByImage(call, config.targetImageId, config.targetRef, oldId);
            if (newInfo) {
                originalName = containerName(newInfo);
                previousName = originalName ? `${originalName}-previous` : "";
            }
        }
        if (!oldInfo && !newInfo && config.oldContainerName) {
            originalName = config.oldContainerName.replace(/^\/+/, "");
            previousName = `${originalName}-previous`;
            newInfo = await findNewByName(call, originalName, oldId, config.targetImageId);
        }

        if (oldInfo && !originalName) {
            throw new UpdaterStepError("prepare", "cannot determine container name");
        }
        if (!oldInfo && !newInfo) {
            throw new UpdaterStepError("prepare", "old container not found");
        }

        let plan: ReplacementPlan | null = null;
        if (oldInfo) {
            const oldImageId = fieldString(oldInfo, "Image");
            if (!oldImageId) throw new UpdaterStepError("prepare", "old container has no image id");
            const oldImage = await getImage(call, oldImageId);
            let newImage = await getImageOrNull(call, config.targetImageId);
            if (!newImage) newImage = await getImageOrNull(call, config.targetRef);
            if (!newImage) throw new UpdaterStepError("prepare", "new image not found");

            base.fromVersion = versionFromImage(oldImage) ?? base.fromVersion;
            base.toVersion = versionFromImage(newImage) ?? base.toVersion;
            plan = buildReplacementBody(oldInfo, oldImage, newImage, config.targetRef);

            if (!newInfo) {
                if (containerName(oldInfo) !== previousName) {
                    await report("rename-old", `Renaming ${originalName} to ${previousName}`);
                    await removeStalePrevious(call, previousName, oldInfo, deps);
                    const renamed = await call(
                        "POST",
                        `/containers/${encodeURIComponent(oldId)}/rename?name=${encodeURIComponent(previousName)}`,
                    );
                    if (renamed.code !== 204 && renamed.code !== 200) {
                        throw new UpdaterStepError("rename-old", `rename failed HTTP ${renamed.code}`);
                    }
                }

                await report("create-new", `Creating ${originalName}`);
                const created = await call(
                    "POST",
                    `/containers/create?name=${encodeURIComponent(originalName)}`,
                    plan.body,
                );
                if (created.code !== 201) {
                    throw new UpdaterStepError("create-new", `create failed HTTP ${created.code}`);
                }
                newId = fieldString(asObject(created.data), "Id");
                if (!newId) throw new UpdaterStepError("create-new", "create returned no id");
                newInfo = await getContainer(call, newId);
                if (!newInfo) throw new UpdaterStepError("create-new", "created container not found");
            } else if (containerName(oldInfo) !== previousName) {
                // Resumed with a new container present but the old name still primary.
                const renamed = await call(
                    "POST",
                    `/containers/${encodeURIComponent(oldId)}/rename?name=${encodeURIComponent(previousName)}`,
                );
                if (renamed.code !== 204 && renamed.code !== 200) {
                    throw new UpdaterStepError("rename-old", `rename failed HTTP ${renamed.code}`);
                }
            }

            await report("connect-networks", "Connecting networks");
            newInfo = (newId ? await getContainer(call, newId) : null)
                ?? newInfo
                ?? await findNewByName(call, originalName, oldId, config.targetImageId);
            if (!newInfo) throw new UpdaterStepError("connect-networks", "new container not found");
            newId = fieldString(newInfo, "Id") || newId;
            if (!newId) throw new UpdaterStepError("connect-networks", "new container has no id");

            const newNetworks = asObject(asObject(newInfo.NetworkSettings).Networks);
            for (const network of plan.networksToConnect) {
                if (network.name in newNetworks) continue;
                const connected = await call(
                    "POST",
                    `/networks/${encodeURIComponent(network.name)}/connect`,
                    { Container: newId, EndpointConfig: endpointConfig(network) },
                );
                if (!isAlreadyConnected(connected)) {
                    throw new UpdaterStepError("connect-networks", `connect ${network.name} HTTP ${connected.code}`);
                }
            }

            const latestOld = await getContainer(call, oldId);
            if (!latestOld) {
                swapStarted = true;
            } else if (!isRunning(latestOld)) {
                swapStarted = true;
            } else {
                await report("stop-old", "Stopping old container");
                const stopped = await call("POST", `/containers/${encodeURIComponent(oldId)}/stop?t=10`);
                if (stopped.code !== 204 && stopped.code !== 304 && stopped.code !== 200) {
                    throw new UpdaterStepError("stop-old", `stop failed HTTP ${stopped.code}`);
                }
                swapStarted = true;
            }

            newInfo = await getContainer(call, newId) ?? newInfo;
            if (!newInfo) throw new UpdaterStepError("start-new", "new container not found");
            newId = fieldString(newInfo, "Id") || newId;
            if (!isRunning(newInfo)) {
                await report("start-new", "Starting new container");
                const started = await call("POST", `/containers/${encodeURIComponent(newId)}/start`);
                if (started.code !== 204 && started.code !== 304 && started.code !== 200) {
                    throw new UpdaterStepError("start-new", `start failed HTTP ${started.code}`);
                }
                swapStarted = true;
            } else {
                swapStarted = true;
            }

            await report("wait-healthy", "Waiting for new container to become healthy");
            await waitUntilHealthy(call, newId, deps, healthTimeoutMs, pollMs);

            if (newId === oldId) throw new UpdaterStepError("remove-old", "the new container is the old one");
            await report("remove-old", "Removing old container");
            // The new version is serving: a leftover container must never undo that.
            if (!await removeContainer(call, oldId, deps)) {
                leftover = previousName;
                // It must not come back on the next boot and take the port.
                await call("POST", `/containers/${encodeURIComponent(oldId)}/update`, { RestartPolicy: { Name: "no" } });
            }
        } else {
            // Resumed after the old container was already removed.
            if (!newInfo) throw new UpdaterStepError("prepare", "new container not found");
            newId = fieldString(newInfo, "Id");
            swapStarted = true;
            if (!newId) throw new UpdaterStepError("start-new", "new container has no id");
            if (!isRunning(newInfo)) {
                const started = await call("POST", `/containers/${encodeURIComponent(newId)}/start`);
                if (started.code !== 204 && started.code !== 304 && started.code !== 200) {
                    throw new UpdaterStepError("start-new", `start failed HTTP ${started.code}`);
                }
            }
            await report("wait-healthy", "Waiting for new container to become healthy");
            await waitUntilHealthy(call, newId, deps, healthTimeoutMs, pollMs);
        }

        const success = snapshot(
            "succeeded",
            "done",
            `Updated ${base.fromVersion} -> ${base.toVersion}${leftover ? `; remove the old container ${leftover} by hand` : ""}`,
            new Date(deps.now()).toISOString(),
        );
        await writeFinal(success);
        await safeRemoveSelf(deps);
        return success;
    } catch (error) {
        if (error instanceof DockerUnavailableError) throw error;
        const failureText = errorMessage(error);

        let hadSwap = swapStarted;
        let currentOld = await getContainer(call, oldId);
        if (!currentOld) {
            hadSwap = true;
        } else if (!isRunning(currentOld)) {
            hadSwap = true;
        }
        if (newId) {
            const currentNew = await getContainer(call, newId);
            if (currentNew && isRunning(currentNew)) hadSwap = true;
        }

        let rollbackError: string | null = null;
        if (currentOld) {
            const candidateIds = new Set<string>();
            if (newId && newId !== oldId) candidateIds.add(newId);
            if (originalName) {
                const byName = await findNewByName(call, originalName, oldId, config.targetImageId);
                if (byName) candidateIds.add(fieldString(byName, "Id"));
            }
            for (const id of candidateIds) {
                if (!id || id === oldId) continue;
                if (!await removeContainer(call, id, deps)) rollbackError = "could not remove the new container";
            }

            currentOld = await getContainer(call, oldId);
            if (currentOld) {
                if (containerName(currentOld) !== originalName) {
                    const renamed = await call(
                        "POST",
                        `/containers/${encodeURIComponent(oldId)}/rename?name=${encodeURIComponent(originalName)}`,
                    );
                    if (renamed.code !== 204 && renamed.code !== 200) {
                        rollbackError = `restore name HTTP ${renamed.code}`;
                    }
                }
                currentOld = await getContainer(call, oldId) ?? currentOld;
                if (!isRunning(currentOld)) {
                    // The last chance to leave the installation running: insist.
                    let started: { code: number } = { code: -1 };
                    for (let attempt = 0; attempt < 20; attempt++) {
                        started = await call("POST", `/containers/${encodeURIComponent(oldId)}/start`);
                        if (started.code === 204 || started.code === 304 || started.code === 200) break;
                        await deps.sleep(5_000);
                    }
                    if (started.code !== 204 && started.code !== 304 && started.code !== 200) {
                        // Nothing is serving: never settle for that. The helper goes again.
                        throw new DockerUnavailableError(`restart old HTTP ${started.code}`);
                    }
                }
            } else {
                rollbackError = "old container disappeared during rollback";
            }
        } else {
            // Old container is gone; keep the new one running if we can.
            rollbackError = "old container no longer exists";
            if (newId) {
                const currentNew = await getContainer(call, newId);
                if (currentNew && !isRunning(currentNew)) {
                    await call("POST", `/containers/${encodeURIComponent(newId)}/start`);
                }
            }
        }

        const rolledBack = hadSwap && rollbackError === null;
        const status: UpdateStatus = rolledBack ? "rolled-back" : "failed";
        const message = rollbackError
            ? `${failureText}; rollback failed: ${rollbackError}`
            : failureText;
        const final = snapshot(
            status,
            rolledBack ? "rolled-back" : "failed",
            message,
            new Date(deps.now()).toISOString(),
        );
        await writeFinal(final);
        await safeRemoveSelf(deps);
        return final;
    }
}

