import fs from "fs";
import { appVersion } from "@/lib/app-version";
import {
    autoUpdateBlocker, AUTO_UPDATE_DEFAULTS, decideAutoUpdate, isSupersededRuntimeImage, parseAutoUpdateSettings, usesDefaultDbPassword, watchtowerManagesApp,
    type AutoUpdateBlocker, type AutoUpdateSettings, type AutoUpdateState,
} from "@/lib/auto-update-policy";
import { DOCKER_SOCKET, dockerCall, getOwnContainerId, isDocker } from "@/lib/docker";
import { HERMES_IMAGE_REPOSITORY, hermesImageForVersion } from "@/lib/hermes-provisioning";
import { getInstanceSettings, setInstanceSetting } from "@/lib/instance";
import { latestRelease } from "@/lib/latest-release";
import { readLastUpdate, resolveOwnUpdateTarget, startDockerUpdate } from "@/lib/self-update/start";

const SETTINGS_KEY = "auto_update";
const STATE_KEY = "auto_update_state";
const CHECK_INTERVAL_MS = 10 * 60 * 1000;

export async function getAutoUpdateSettings(): Promise<AutoUpdateSettings> {
    return parseAutoUpdateSettings((await getInstanceSettings())[SETTINGS_KEY]) ?? AUTO_UPDATE_DEFAULTS;
}

export async function saveAutoUpdateSettings(settings: AutoUpdateSettings): Promise<void> {
    await setInstanceSetting(SETTINGS_KEY, settings);
}

/** Why this installation cannot update itself, or null when it can. */
export async function currentAutoUpdateBlocker(): Promise<AutoUpdateBlocker | null> {
    const docker = isDocker();
    if (!docker) return "no-docker";
    if (!fs.existsSync(DOCKER_SOCKET)) return "no-socket";
    try {
        const own = await dockerCall("GET", `/containers/${encodeURIComponent(await getOwnContainerId())}/json`);
        if (own.code !== 200) return "no-socket";
        const info = own.data as { Name?: string; Config?: { Image?: string; Labels?: Record<string, string> } };
        const runningImage = info.Config?.Image ?? "";
        const target = resolveOwnUpdateTarget(runningImage, process.env);
        const list = await dockerCall("GET", "/containers/json");
        const towers = (Array.isArray(list.data) ? list.data as { Id: string; Image?: string; Command?: string; Labels?: Record<string, string> }[] : [])
            .filter((container) => /watchtower/i.test(container.Image ?? ""));
        const containers = await Promise.all(towers.map(async (container) => {
            const detail = await dockerCall("GET", `/containers/${container.Id}/json`);
            const config = (detail.data as { Config?: { Env?: string[] } } | null)?.Config;
            return { image: container.Image ?? "", command: container.Command ?? "", env: config?.Env ?? [], labels: container.Labels ?? {} };
        }));
        return autoUpdateBlocker({
            docker, socket: true, runningImage, targetImage: target.ok ? target.ref : null,
            watchtower: watchtowerManagesApp(containers, { name: info.Name ?? "", labels: info.Config?.Labels ?? {} }),
        });
    } catch {
        return "no-socket";
    }
}

export async function autoUpdateStatus() {
    const [settings, reason] = await Promise.all([getAutoUpdateSettings(), currentAutoUpdateBlocker()]);
    return {
        ...settings,
        available: reason === null,
        reason,
        lastUpdate: readLastUpdate(),
        defaultDbPassword: isDocker() && usesDefaultDbPassword(process.env.POSTGRES_CONNECTION_STRING || process.env.DATABASE_URL),
    };
}

/** Managed agents move to the release's runtime image after the update, so it must exist first. */
async function runtimeImagePublished(version: string): Promise<boolean> {
    if (process.env.EMPEROR_CLAW_HERMES_IMAGE?.trim()) return true;
    const { code } = await dockerCall("GET", `/distribution/${hermesImageForVersion(version)}/json`);
    return code === 200;
}

/** Room for the app image, the agent runtime image and the backup, which exist next to the old ones. */
const MIN_FREE_BYTES = 5 * 1024 ** 3;

/** Free space where Docker keeps images: the container's own root is on that disk. */
function hasRoomForUpdate(): boolean {
    try {
        const disk = fs.statfsSync("/");
        return disk.bavail * disk.bsize >= MIN_FREE_BYTES;
    } catch {
        return true;
    }
}

let runtimeImagesChecked = false;

/**
 * Each release brings a runtime image of several GB. With unattended updates
 * nobody removes the old ones. Docker refuses to delete one a container uses.
 */
async function removeOldRuntimeImages(currentVersion: string): Promise<void> {
    if (runtimeImagesChecked || process.env.EMPEROR_CLAW_HERMES_IMAGE?.trim()) return;
    runtimeImagesChecked = true;
    const { code, data } = await dockerCall("GET", "/images/json");
    if (code !== 200 || !Array.isArray(data)) return;
    for (const tag of (data as { RepoTags?: string[] | null }[]).flatMap((image) => image.RepoTags ?? [])) {
        if (!isSupersededRuntimeImage(tag, HERMES_IMAGE_REPOSITORY, currentVersion)) continue;
        const removed = await dockerCall("DELETE", `/images/${encodeURIComponent(tag)}`);
        if (removed.code === 200) console.log(`[auto-update] removed old runtime image ${tag}`);
    }
}

export async function checkAutoUpdate(now = new Date()): Promise<void> {
    const settings = await getAutoUpdateSettings();
    if (!settings.enabled) return;
    const latestVersion = (await latestRelease()).version;
    const saved = (await getInstanceSettings())[STATE_KEY];
    let state: AutoUpdateState = saved && typeof saved === "object" ? saved as AutoUpdateState : {};
    const currentVersion = appVersion();
    const decide = () => decideAutoUpdate({ settings, state, currentVersion, latestVersion, lastUpdate: readLastUpdate(), now });

    const decision = decide();
    if (!decision.run && decision.reason === "current") {
        await removeOldRuntimeImages(currentVersion);
        return;
    }
    if (state.version !== latestVersion) {
        state = { version: latestVersion, seenAt: now.toISOString() };
        await setInstanceSetting(STATE_KEY, state);
    }
    if (!decide().run) return;
    if (await currentAutoUpdateBlocker()) return;
    if (!await runtimeImagePublished(latestVersion)) {
        console.log(`[auto-update] ${latestVersion}: agent runtime image is not published yet, waiting`);
        return;
    }

    if (!hasRoomForUpdate()) {
        console.warn(`[auto-update] ${latestVersion}: less than 5 GB free, waiting`);
        return;
    }

    console.log(`[auto-update] updating ${currentVersion} -> ${latestVersion}`);
    const unstarted: AutoUpdateState = { ...state, startedVersion: undefined };
    const result = await startDockerUpdate({
        automatic: true,
        // Once the helper runs, this process may stop at any moment.
        beforeLaunch: () => setInstanceSetting(STATE_KEY, { ...unstarted, startedVersion: latestVersion }),
    });
    if (result.started) return;
    const reason = result.steps.findLast((step) => step.status === "error")?.output ?? "the new image is not published yet";
    console.warn(`[auto-update] not started: ${reason}`);
    await setInstanceSetting(STATE_KEY, { ...unstarted, failedStartAt: now.toISOString(), failedStartReason: reason.slice(0, 300) });
}

let started = false;

/** One light check every 10 minutes; it does nothing until an admin turns automatic updates on. */
export function startAutoUpdateScheduler(): void {
    if (started || !isDocker()) return;
    started = true;
    let running = false;
    const timer = setInterval(() => {
        if (running) return;
        running = true;
        void checkAutoUpdate()
            .catch((error) => console.warn(`[auto-update] check failed: ${error instanceof Error ? error.message : String(error)}`))
            .finally(() => { running = false; });
    }, CHECK_INTERVAL_MS);
    timer.unref?.();
}
