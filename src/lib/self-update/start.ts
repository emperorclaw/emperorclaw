import fs from "fs";
import http from "http";
import path from "path";
import { randomUUID } from "crypto";
import {
    DOCKER_SOCKET,
    isDocker,
    dockerCall,
    dockerPull,
    getOwnContainerId,
} from "@/lib/docker";
import {
    resolveUpdateTarget,
    describeImageRef,
    parseComposeImage,
    parseImageRef,
    type UpdateTarget,
} from "@/lib/update-image";
import { isVersionNewer } from "@/lib/semver";
import { appVersion as currentAppVersion, normalizeVersion } from "@/lib/app-version";
import type { DockerCall, UpdateResult, UpdateStatus } from "./helper";

export type UpdateStep = {
    step: string;
    status: "running" | "ok" | "error";
    output: string;
};

export type StartUpdateResult = {
    started: boolean;
    refused: boolean;
    alreadyUpToDate?: boolean;
    id?: string;
    steps: UpdateStep[];
};

export type StartUpdateDeps = {
    isDockerAvailable: () => boolean;
    getOwnContainerId: () => Promise<string>;
    dockerCall: DockerCall;
    dockerPull: (image: string, platform?: string) => Promise<string>;
    appVersion: () => string;
    now: () => number;
    env: Record<string, string | undefined>;
};

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as JsonObject
        : {};
}

function stringField(obj: JsonObject, key: string): string {
    const value = obj[key];
    return typeof value === "string" ? value : "";
}

function errorMessage(error: unknown): string {
    return (error instanceof Error ? error.message : String(error))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 500) || "update failed";
}

function storageDirFromEnv(env: Record<string, string | undefined>): string {
    return (env.STORAGE_LOCAL_DIR || "./.data/storage").replace(/\\/g, "/").replace(/\/+$/, "");
}

export function lastUpdatePath(env: Record<string, string | undefined> = process.env): string {
    return path.join(storageDirFromEnv(env), "updates", "last-update.json");
}

export function readLastUpdate(env: Record<string, string | undefined> = process.env): UpdateResult | null {
    try {
        const parsed = JSON.parse(fs.readFileSync(lastUpdatePath(env), "utf8")) as UpdateResult;
        if (!parsed || typeof parsed !== "object") return null;
        if (typeof parsed.id !== "string" || typeof parsed.status !== "string") return null;
        const statuses: UpdateStatus[] = ["running", "succeeded", "rolled-back", "failed"];
        if (!statuses.includes(parsed.status)) return null;
        return parsed;
    } catch {
        return null;
    }
}

export function writeLastUpdateFile(
    env: Record<string, string | undefined>,
    result: UpdateResult,
): void {
    const file = lastUpdatePath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(result, null, 2), { encoding: "utf8", mode: 0o644 });
    try { fs.chmodSync(tmp, 0o644); } catch { /* ignore */ }
    fs.renameSync(tmp, file);
}

// ---- Postgres backup helpers ----

export type PgConn = {
    user: string;
    password: string;
    database: string;
    host: string;
    port?: number;
};

export function parsePgConn(raw: string): PgConn | null {
    if (!raw) return null;
    try {
        const u = new URL(raw);
        const database = decodeURIComponent(u.pathname.replace(/^\//, "")) || "postgres";
        return {
            user: decodeURIComponent(u.username) || "postgres",
            password: decodeURIComponent(u.password) || "",
            database,
            host: decodeURIComponent(u.hostname || ""),
            port: Number(u.port) || 5432,
        };
    } catch {
        return null;
    }
}

function isLocalDatabaseHost(host: string): boolean {
    if (!host.includes(".") && !host.includes(":")) return true;
    return host === "host.docker.internal" || host === "[::1]"
        || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
}

const KEPT_BACKUPS = 5;

function removeOldBackups(backupDir: string): void {
    try {
        const old = fs.readdirSync(backupDir).filter((name) => /^pre-update-.*\.sql$/.test(name)).sort().slice(0, -KEPT_BACKUPS);
        for (const name of old) fs.unlinkSync(path.join(backupDir, name));
    } catch { /* housekeeping only */ }
}

function containerSharesNetwork(container: JsonObject, appNetworks: Set<string>): boolean {
    if (appNetworks.size === 0) return true;
    const networks = asObject(asObject(container.NetworkSettings).Networks);
    const names = Object.keys(networks);
    return names.length === 0 || names.some((name) => appNetworks.has(name));
}

/**
 * Find the Postgres container named (or aliased) by the connection string host
 * on a network the app is attached to. Falls back to the sole Postgres-image
 * container only when exactly one matches.
 */
export async function findPostgresContainer(
    dockerCallFn: DockerCall,
    conn: PgConn,
    appInfo?: JsonObject | null,
): Promise<string | null> {
    const { code, data } = await dockerCallFn("GET", "/containers/json");
    // Not knowing is not the same as having no database here: no backup, no update.
    if (code !== 200 || !Array.isArray(data)) throw new Error(`list containers HTTP ${code}`);
    const containers = data.map((item) => asObject(item));
    const appNetworks = new Set(
        Object.keys(asObject(asObject(appInfo?.NetworkSettings).Networks)),
    );
    const target = conn.host.trim().toLowerCase();

    if (target) {
        for (const listed of containers) {
            if (!containerSharesNetwork(listed, appNetworks)) continue;
            // The list never carries aliases, and Compose's `postgres` is only an alias.
            const detail = await dockerCallFn("GET", `/containers/${encodeURIComponent(stringField(listed, "Id"))}/json`);
            if (detail.code === 404) continue; // removed since the list
            if (detail.code !== 200) throw new Error(`inspect container HTTP ${detail.code}`);
            const container: JsonObject = { ...listed, NetworkSettings: asObject(detail.data).NetworkSettings };
            const id = stringField(container, "Id");
            if (!id) continue;
            const names = Array.isArray(container.Names)
                ? container.Names.filter((name): name is string => typeof name === "string")
                    .map((name) => name.replace(/^\/+/, "").toLowerCase())
                : [];
            if (names.includes(target)) return id;

            const networks = asObject(asObject(container.NetworkSettings).Networks);
            for (const [networkName, rawEndpoint] of Object.entries(networks)) {
                if (appNetworks.size > 0 && !appNetworks.has(networkName)) continue;
                const endpoint = asObject(rawEndpoint);
                const aliases = [endpoint.Aliases, endpoint.DNSNames]
                    .flatMap((value) => (Array.isArray(value) ? value : []))
                    .filter((alias): alias is string => typeof alias === "string");
                if (aliases.some((alias) => alias.toLowerCase() === target)) return id;
            }
        }
    }

    // A database elsewhere is not the Postgres that happens to run on this machine.
    if (!isLocalDatabaseHost(target)) return null;
    const postgresMatches = containers.filter((container) => {
        const image = stringField(container, "Image");
        if (!/postgres/i.test(image)) return false;
        // By address, it must be the container behind that address.
        if (!target.includes(".") && !target.includes(":") && target !== "localhost") return true;
        const networks = Object.values(asObject(asObject(container.NetworkSettings).Networks)).map(asObject);
        const ports = Array.isArray(container.Ports) ? container.Ports.map(asObject) : [];
        return networks.some((endpoint) => endpoint.IPAddress === target)
            || ports.some((published) => published.PublicPort === (conn.port ?? 5432));
    });
    return postgresMatches.length === 1 ? stringField(postgresMatches[0], "Id") : null;
}

function dockerExecToFile(
    containerId: string,
    cmd: string[],
    env: string[],
    filePath: string,
): Promise<{ exitCode: number; stderr: string; bytes: number }> {
    return new Promise((resolve, reject) => {
        dockerCall("POST", `/containers/${containerId}/exec`, {
            AttachStdout: true, AttachStderr: true, Tty: false, Cmd: cmd, Env: env,
        }).then(({ code, data }) => {
            if (code !== 201) return reject(new Error(`exec create HTTP ${code}`));
            const execId = (data as { Id: string }).Id;
            const out = fs.createWriteStream(filePath);
            let stderr = "";
            let bytes = 0;
            let leftover = Buffer.alloc(0);

            const req = http.request({
                socketPath: DOCKER_SOCKET, method: "POST",
                path: `/exec/${execId}/start`,
                headers: { "Content-Type": "application/json" },
                timeout: 600_000, agent: false,
            }, (res) => {
                res.on("data", (chunk: Buffer) => {
                    // Demux Docker's multiplexed stream: [type(1)][000][size(4 BE)][payload]
                    let buf = Buffer.concat([leftover, chunk]);
                    while (buf.length >= 8) {
                        const size = buf.readUInt32BE(4);
                        if (buf.length < 8 + size) break;
                        const type = buf[0];
                        const payload = buf.subarray(8, 8 + size);
                        if (type === 2) stderr += payload.toString("utf-8").slice(0, 4000);
                        else {
                            bytes += payload.length;
                            if (!out.write(payload)) { res.pause(); out.once("drain", () => res.resume()); }
                        }
                        buf = buf.subarray(8 + size);
                    }
                    leftover = buf;
                });
                res.on("end", () => {
                    out.end(async (error?: Error | null) => {
                        try {
                            if (error) throw error;
                            const written = fs.statSync(filePath).size;
                            if (written !== bytes) throw new Error(`backup is incomplete: ${written} of ${bytes} bytes written`);
                            // The output can end a moment before Docker records the exit code.
                            for (let attempt = 0; attempt < 20; attempt++) {
                                const { data: inspect } = await dockerCall("GET", `/exec/${execId}/json`);
                                const { Running, ExitCode } = asObject(inspect);
                                if (Running === false && typeof ExitCode === "number") return resolve({ exitCode: ExitCode, stderr: stderr.trim(), bytes });
                                await new Promise((next) => setTimeout(next, 500));
                            }
                            throw new Error("pg_dump did not report an exit code");
                        } catch (e) { reject(e); }
                    });
                });
                res.on("error", reject);
            });
            req.on("error", reject);
            // Closing the connection also ends pg_dump, which holds locks on every table.
            req.on("timeout", () => req.destroy(new Error("pg_dump stopped sending data")));
            // A full disk must fail the backup, not pass as a short file.
            out.on("error", (error) => { reject(error); req.destroy(); });
            req.end();
        }).catch(reject);
    });
}

async function backupDatabaseViaDocker(
    env: Record<string, string | undefined>,
    dockerCallFn: DockerCall,
    appInfo: JsonObject,
): Promise<{ step: UpdateStep; fatal: boolean }> {
    const conn = parsePgConn(env.POSTGRES_CONNECTION_STRING || env.DATABASE_URL || "");
    if (!conn) {
        return { step: { step: "backup-db", status: "ok", output: "Skipped: no POSTGRES_CONNECTION_STRING to back up." }, fatal: false };
    }
    let pgId: string | null;
    try {
        pgId = await findPostgresContainer(dockerCallFn, conn, appInfo);
    } catch (e) {
        return { step: { step: "backup-db", status: "error", output: `Could not list containers: ${errorMessage(e)}` }, fatal: true };
    }
    if (!pgId) {
        return { step: { step: "backup-db", status: "ok", output: "Skipped: no unique Postgres container found (external DB — back up yourself before updating)." }, fatal: false };
    }

    const dir = storageDirFromEnv(env);
    const backupDir = `${dir.replace(/\/+$/, "")}/backups`;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const filePath = `${backupDir}/pre-update-${stamp}.sql`;
    try {
        fs.mkdirSync(backupDir, { recursive: true });
        const { exitCode, stderr, bytes } = await dockerExecToFile(
            pgId,
            ["pg_dump", "-U", conn.user, "-d", conn.database, "--no-owner", "--clean", "--if-exists"],
            [`PGPASSWORD=${conn.password}`],
            filePath,
        );
        if (exitCode !== 0 || bytes === 0) {
            try { fs.unlinkSync(filePath); } catch { /* ignore */ }
            return { step: { step: "backup-db", status: "error", output: `pg_dump exit ${exitCode}${stderr ? `: ${stderr}` : ""} (${bytes} bytes)` }, fatal: true };
        }
        removeOldBackups(backupDir);
        return { step: { step: "backup-db", status: "ok", output: `Backed up ${(bytes / 1024).toFixed(0)} KB → ${filePath}` }, fatal: false };
    } catch (e) {
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
        return { step: { step: "backup-db", status: "error", output: `Backup failed: ${errorMessage(e)}` }, fatal: true };
    }
}

// ---- Compose file + version helpers ----

const DEFAULT_IMAGE = "ghcr.io/emperorclaw/emperorclaw:latest";

function readComposeImage(dir: string, runningReference: string): string | null {
    const repository = parseImageRef(runningReference)?.repository ?? "";
    for (const name of ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]) {
        const file = path.join(dir, name);
        try {
            if (!fs.existsSync(file)) continue;
            const image = parseComposeImage(fs.readFileSync(file, "utf8"), repository);
            if (image) return image;
        } catch {
            // An unreadable or malformed file simply is not a source.
        }
    }
    return null;
}

function versionFromImage(image: JsonObject): string | null {
    const config = asObject(image.Config);
    const env = Array.isArray(config.Env) ? config.Env : [];
    for (const entry of env) {
        if (typeof entry === "string" && entry.startsWith("APP_VERSION=")) {
            const version = normalizeVersion(entry.slice("APP_VERSION=".length));
            if (version) return version;
        }
    }
    return null;
}

/** Resolve the update target for the app container, shared with the scheduler. */
export function resolveOwnUpdateTarget(
    runningImage: string,
    env: Record<string, string | undefined> = process.env,
): UpdateTarget {
    const composeDir = (env.EMPEROR_UPDATE_DIR ?? "").trim();
    const composeFileImage = composeDir ? readComposeImage(composeDir, runningImage) : null;
    return resolveUpdateTarget({
        envImage: env.EMPEROR_UPDATE_IMAGE,
        composeFileImage,
        composeImage: runningImage,
        runningImage,
        defaultImage: DEFAULT_IMAGE,
    });
}

// ---- Updater container discovery / cleanup ----

/** This installation's helper, which its result file names. Another EmperorClaw on the machine has its own. */
export async function listUpdaterContainers(dockerCallFn: DockerCall, updateId: string | undefined): Promise<JsonObject[]> {
    if (!updateId) return [];
    const { code, data } = await dockerCallFn("GET", "/containers/json?all=1");
    if (code !== 200 || !Array.isArray(data)) throw new Error(`list containers HTTP ${code}`);
    return data.map((item) => asObject(item)).filter((container) => {
        const labels = asObject(container.Labels);
        return labels["org.emperorclaw.role"] === "updater" && labels["org.emperorclaw.update.id"] === updateId;
    });
}

/** Longer than any update takes, health wait included. */
const STALE_UPDATE_MS = 60 * 60 * 1000;

export async function cleanupFinishedUpdaters(overrides: {
    now?: number;
    dockerCall?: DockerCall;
    isDockerAvailable?: () => boolean;
    readLastUpdate?: () => UpdateResult | null;
    env?: Record<string, string | undefined>;
} = {}): Promise<number> {
    const call = overrides.dockerCall ?? dockerCall;
    const available = overrides.isDockerAvailable ?? isDocker;
    if (!available()) return 0;

    const last = overrides.readLastUpdate
        ? overrides.readLastUpdate()
        : readLastUpdate(overrides.env ?? process.env);
    let updaters: JsonObject[];
    try {
        updaters = await listUpdaterContainers(call, last?.id);
    } catch {
        return 0;
    }

    const now = overrides.now ?? Date.now();
    let removed = 0;
    // A helper that is restarting, or that Docker has not started again yet, still has work to do.
    const unfinished = last?.status === "running" && now - Date.parse(last.startedAt) < STALE_UPDATE_MS;
    for (const container of unfinished ? [] : updaters) {
        const id = stringField(container, "Id");
        if (!id) continue;
        const result = await call("DELETE", `/containers/${encodeURIComponent(id)}?force=true`)
            .catch(() => ({ code: -1, data: null }));
        if (result.code === 204 || result.code === 200 || result.code === 404) removed++;
    }
    // The replaced image, unless something still uses it or it has a tag. Docker refuses the first case.
    if (last?.status === "succeeded" && last.fromImageId) {
        const image = await call("GET", `/images/${encodeURIComponent(last.fromImageId)}/json`).catch(() => null);
        const tags = asObject(image?.data).RepoTags;
        if (image?.code === 200 && (!Array.isArray(tags) || tags.length === 0)) {
            await call("DELETE", `/images/${encodeURIComponent(last.fromImageId)}`).catch(() => null);
        }
    }
    return removed;
}

/** Whether the storage folder outlives the container. */
export function storageIsMounted(info: JsonObject, storageDir: string): boolean {
    const workingDir = stringField(asObject(info.Config), "WorkingDir") || "/app";
    const folder = path.posix.resolve(workingDir, storageDir);
    const mounts = Array.isArray(info.Mounts) ? info.Mounts.map(asObject) : [];
    return mounts.some((mount) => {
        const target = stringField(mount, "Destination").replace(/\/+$/, "");
        return target !== "" && mount.Type !== "tmpfs" && (folder === target || folder.startsWith(`${target}/`));
    });
}

// ---- Start Docker self-update ----

let updateInFlight = false;

export async function startDockerUpdate(options: {
    automatic?: boolean;
    /** Runs right before the helper is created; when it fails, nothing is started. */
    beforeLaunch?: () => Promise<void>;
    deps?: Partial<StartUpdateDeps>;
} = {}): Promise<StartUpdateResult> {
    const automatic = options.automatic ?? false;
    const deps: StartUpdateDeps = {
        isDockerAvailable: isDocker,
        getOwnContainerId,
        dockerCall,
        dockerPull: (image, platform) => dockerPull(image, platform),
        appVersion: currentAppVersion,
        now: () => Date.now(),
        env: process.env,
        ...options.deps,
    };

    if (updateInFlight) {
        return {
            started: false,
            refused: true,
            steps: [{ step: "check-updater", status: "error", output: "An update is already in progress." }],
        };
    }
    updateInFlight = true;
    try {
        return await runStartDockerUpdate(automatic, deps, options.beforeLaunch);
    } finally {
        updateInFlight = false;
    }
}

async function runStartDockerUpdate(
    automatic: boolean,
    deps: StartUpdateDeps,
    beforeLaunch?: () => Promise<void>,
): Promise<StartUpdateResult> {
    const steps: UpdateStep[] = [];
    const done = (
        result: Partial<StartUpdateResult> = {},
    ): StartUpdateResult => ({
        started: false,
        refused: false,
        steps,
        ...result,
    });

    try {
        await cleanupFinishedUpdaters({ dockerCall: deps.dockerCall, isDockerAvailable: () => true, env: deps.env, now: deps.now() });
        const updaters = await listUpdaterContainers(deps.dockerCall, readLastUpdate(deps.env)?.id);
        if (updaters.length > 0) {
            steps.push({ step: "check-updater", status: "error", output: "An update helper container already exists." });
            return done({ refused: true });
        }
        steps.push({ step: "check-updater", status: "ok", output: "No update helper running" });
    } catch (e) {
        steps.push({ step: "check-updater", status: "error", output: errorMessage(e) });
        return done();
    }

    let cid: string;
    try {
        cid = await deps.getOwnContainerId();
        steps.push({ step: "find-container", status: "ok", output: cid.slice(0, 12) });
    } catch (e) {
        steps.push({ step: "find-container", status: "error", output: errorMessage(e) });
        return done();
    }

    let info: JsonObject;
    try {
        const inspected = await deps.dockerCall("GET", `/containers/${encodeURIComponent(cid)}/json`);
        if (inspected.code !== 200) throw new Error(`inspect container HTTP ${inspected.code}`);
        info = asObject(inspected.data);
        // Often the hostname, which is only the start of the id.
        cid = stringField(info, "Id") || cid;
        steps.push({ step: "inspect-container", status: "ok", output: "Config captured" });
    } catch (e) {
        steps.push({ step: "inspect-container", status: "error", output: errorMessage(e) });
        return done();
    }

    const containerCfg = asObject(info.Config);
    const runningImage = typeof info.Image === "string" ? info.Image : "";
    const composedImage = typeof containerCfg.Image === "string" ? containerCfg.Image : "";
    const target = resolveOwnUpdateTarget(composedImage, deps.env);
    steps.push({
        step: "resolve-image",
        status: target.ok ? "ok" : "error",
        output: target.ok
            ? `${target.ref} (from ${target.source}${target.floating ? ", floating — not gated" : ", pinned"})`
            : target.message,
    });
    if (!target.ok) return done({ refused: true });
    steps.push({
        step: "digest-before",
        status: "ok",
        output: `${describeImageRef(composedImage)} · local ${runningImage.slice(0, 19)}`,
    });

    try {
        const msg = await deps.dockerPull(target.ref, "linux/amd64");
        steps.push({ step: "pull-image", status: "ok", output: `${target.ref}: ${msg}` });
    } catch (e) {
        steps.push({ step: "pull-image", status: "error", output: errorMessage(e) });
        return done();
    }

    let newImage: JsonObject;
    try {
        const inspected = await deps.dockerCall("GET", `/images/${encodeURIComponent(target.ref)}/json`);
        if (inspected.code !== 200) throw new Error(`image inspect HTTP ${inspected.code}`);
        newImage = asObject(inspected.data);
        const digests = Array.isArray(newImage.RepoDigests)
            ? newImage.RepoDigests.filter((item): item is string => typeof item === "string")
            : [];
        steps.push({
            step: "digest-after",
            status: "ok",
            output: digests.length > 0 ? digests.join(", ") : describeImageRef(target.ref),
        });
    } catch (e) {
        steps.push({ step: "digest-after", status: "error", output: errorMessage(e) });
        return done();
    }

    const newImageId = stringField(newImage, "Id");
    if (!newImageId || !runningImage) {
        steps.push({ step: "digest-after", status: "error", output: "Missing image id after pull" });
        return done();
    }
    if (newImageId === runningImage) {
        steps.push({ step: "already-up-to-date", status: "ok", output: "Already running the pulled image." });
        return done({ alreadyUpToDate: true });
    }

    const runningVersion = normalizeVersion(deps.appVersion());
    const newVersion = versionFromImage(newImage);
    if (newVersion && runningVersion && newVersion !== runningVersion && isVersionNewer(runningVersion, newVersion)) {
        steps.push({
            step: "version-guard",
            status: "error",
            output: `Refusing to downgrade from ${runningVersion} to ${newVersion}`,
        });
        return done({ refused: true });
    }
    steps.push({
        step: "version-guard",
        status: "ok",
        output: newVersion ? `${runningVersion} -> ${newVersion}` : `${runningVersion} -> ${target.ref}`,
    });

    // Docker would delete the old container on stop, leaving nothing to go back to.
    if (asObject(info.HostConfig).AutoRemove === true) {
        steps.push({ step: "inspect-container", status: "error", output: "This container was started with --rm, so it cannot be updated safely." });
        return done({ refused: true });
    }

    // With remote storage too: the backup and the result of the update are written there.
    if (!storageIsMounted(info, storageDirFromEnv(deps.env))) {
        steps.push({ step: "inspect-container", status: "error", output: "Files are stored inside this container, so replacing it would delete them. Mount a volume at the storage folder first." });
        return done({ refused: true });
    }

    // Last, so an update that has nothing to install does not leave a backup.
    const backup = await backupDatabaseViaDocker(deps.env, deps.dockerCall, info);
    steps.push(backup.step);
    if (backup.fatal) return done();

    const updateId = randomUUID();
    const oldName = stringField(info, "Name").replace(/^\/+/, "");
    const storageDir = storageDirFromEnv(deps.env);
    const startedAt = new Date(deps.now()).toISOString();
    const initial: UpdateResult = {
        id: updateId,
        status: "running",
        fromVersion: runningVersion,
        toVersion: newVersion ?? runningVersion,
        step: "starting",
        message: "Update helper starting",
        startedAt,
        finishedAt: null,
        automatic,
        fromImageId: runningImage,
    };
    const failResult = (message: string): void => {
        try {
            writeLastUpdateFile(deps.env, {
                ...initial,
                status: "failed",
                step: "failed",
                message,
                finishedAt: new Date(deps.now()).toISOString(),
            });
        } catch { /* ignore */ }
    };
    try {
        writeLastUpdateFile(deps.env, initial);
    } catch (e) {
        steps.push({ step: "launch-helper", status: "error", output: `Could not write update result: ${errorMessage(e)}` });
        return done();
    }

    // Whatever lets the app use the socket (SELinux, user namespaces) the helper needs too.
    const appHost = asObject(info.HostConfig);
    const helperBody = {
        Image: runningImage,
        Cmd: ["node", "/app/emperor-updater.js"],
        User: "0",
        WorkingDir: "/app",
        Env: [
            `EMPEROR_UPDATE_ID=${updateId}`,
            `EMPEROR_UPDATE_OLD_CONTAINER_ID=${cid}`,
            `EMPEROR_UPDATE_OLD_NAME=${oldName}`,
            `EMPEROR_UPDATE_TARGET_REF=${target.ref}`,
            `EMPEROR_UPDATE_TARGET_IMAGE_ID=${newImageId}`,
            `EMPEROR_UPDATE_FROM_VERSION=${runningVersion}`,
            `EMPEROR_UPDATE_TO_VERSION=${newVersion ?? runningVersion}`,
            `EMPEROR_UPDATE_AUTOMATIC=${automatic ? "1" : "0"}`,
            `STORAGE_LOCAL_DIR=${storageDir}`,
        ],
        Labels: {
            "org.emperorclaw.role": "updater",
            "org.emperorclaw.update.id": updateId,
            "com.centurylinklabs.watchtower.enable": "false",
        },
        HostConfig: {
            VolumesFrom: [cid],
            NetworkMode: "none",
            ...(Array.isArray(appHost.SecurityOpt) ? { SecurityOpt: appHost.SecurityOpt } : {}),
            ...(Array.isArray(appHost.GroupAdd) ? { GroupAdd: appHost.GroupAdd } : {}),
            ...(stringField(appHost, "UsernsMode") ? { UsernsMode: appHost.UsernsMode } : {}),
            RestartPolicy: { Name: "unless-stopped" },
        },
    };

    let helperId: string;
    try {
        await beforeLaunch?.();
        const created = await deps.dockerCall("POST", "/containers/create", helperBody);
        if (created.code !== 201) throw new Error(`create helper HTTP ${created.code}`);
        helperId = stringField(asObject(created.data), "Id");
        if (!helperId) throw new Error("create helper returned no id");
    } catch (e) {
        const message = errorMessage(e);
        failResult(message);
        steps.push({ step: "launch-helper", status: "error", output: message });
        return done();
    }

    try {
        const started = await deps.dockerCall("POST", `/containers/${encodeURIComponent(helperId)}/start`);
        if (started.code !== 204 && started.code !== 304 && started.code !== 200) {
            throw new Error(`start helper HTTP ${started.code}`);
        }
    } catch (e) {
        const message = errorMessage(e);
        await deps.dockerCall("DELETE", `/containers/${encodeURIComponent(helperId)}?force=true`)
            .catch(() => ({ code: -1, data: null }));
        failResult(message);
        steps.push({ step: "launch-helper", status: "error", output: message });
        return done();
    }

    steps.push({ step: "launch-helper", status: "ok", output: `Helper ${helperId.slice(0, 12)} started` });
    return { started: true, refused: false, id: updateId, steps };
}
