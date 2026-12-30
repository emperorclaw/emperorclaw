import fs from "node:fs";
import path from "node:path";
import { dockerCall, getOwnContainerId } from "@/lib/docker";
import { DockerUnavailableError, runUpdater, type UpdateResult, type UpdaterConfig } from "./helper";

function storageDir(): string {
    return (process.env.STORAGE_LOCAL_DIR || "./.data/storage").replace(/\\/g, "/");
}

function resultFile(): string {
    return path.join(storageDir(), "updates", "last-update.json");
}

function writeResult(result: UpdateResult): void {
    const file = resultFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(result, null, 2), { encoding: "utf8", mode: 0o644 });
    try { fs.chmodSync(tmp, 0o644); } catch { /* ignore */ }
    fs.renameSync(tmp, file);
}

function readResult(): UpdateResult | null {
    try {
        return JSON.parse(fs.readFileSync(resultFile(), "utf8")) as UpdateResult;
    } catch {
        return null;
    }
}

async function removeSelf(): Promise<void> {
    try {
        const selfId = await getOwnContainerId();
        await dockerCall("DELETE", `/containers/${encodeURIComponent(selfId)}?force=true`);
    } catch { /* container is likely gone as the request kills us */ }
}

function updaterConfig(): UpdaterConfig {
    return {
        id: (process.env.EMPEROR_UPDATE_ID ?? "").trim(),
        oldContainerId: (process.env.EMPEROR_UPDATE_OLD_CONTAINER_ID ?? "").trim(),
        oldContainerName: (process.env.EMPEROR_UPDATE_OLD_NAME ?? "").trim() || undefined,
        targetRef: (process.env.EMPEROR_UPDATE_TARGET_REF ?? "").trim(),
        targetImageId: (process.env.EMPEROR_UPDATE_TARGET_IMAGE_ID ?? "").trim(),
        automatic: /^(1|true|yes)$/i.test(process.env.EMPEROR_UPDATE_AUTOMATIC ?? ""),
        fromVersion: (process.env.EMPEROR_UPDATE_FROM_VERSION ?? "").trim() || undefined,
        toVersion: (process.env.EMPEROR_UPDATE_TO_VERSION ?? "").trim() || undefined,
    };
}

async function main(): Promise<void> {
    const config = updaterConfig();
    if (!config.id || !config.oldContainerId || !config.targetRef || !config.targetImageId) {
        throw new Error("Missing updater environment");
    }
    await runUpdater(config, {
        dockerCall,
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        writeResult,
        readResult,
        removeSelf,
    });
}

main().catch(async (error: unknown) => {
    if (error instanceof DockerUnavailableError) {
        // The swap may be half done: exit and let the restart policy resume it.
        process.exitCode = 1;
        return;
    }
    const config = updaterConfig();
    if (config.id) {
        const now = new Date().toISOString();
        try {
            writeResult({
                id: config.id,
                status: "failed",
                fromVersion: config.fromVersion ?? "unknown",
                toVersion: config.toVersion ?? "unknown",
                step: "failed",
                message: error instanceof Error ? error.message : "Update helper failed",
                startedAt: now,
                finishedAt: now,
                automatic: config.automatic ?? false,
            });
        } catch { /* ignore */ }
    }
    // The restart policy would otherwise run a hopeless helper forever.
    await removeSelf();
    process.exitCode = 1;
});
