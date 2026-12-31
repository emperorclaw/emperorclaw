import { isVersionNewer } from "./semver";
import { isFloatingImageRef, isPinnedReference } from "./update-image";

/** When an automatic update may run. Pure: no Docker, database or clock access. */

export type AutoUpdateSettings = { enabled: boolean; hourUtc: number };
export const AUTO_UPDATE_DEFAULTS: AutoUpdateSettings = { enabled: false, hourUtc: 3 };

/** What the scheduler remembers between checks. */
export type AutoUpdateState = {
    /** The release waiting to be installed and when it was first seen. */
    version?: string;
    seenAt?: string;
    /** The release an update was started for. The image may report another version, or none. */
    startedVersion?: string;
    /** The last start that failed before anything was replaced. */
    failedStartAt?: string;
    failedStartReason?: string;
};

export type AutoUpdateBlocker = "no-docker" | "no-socket" | "pinned" | "watchtower";

export function parseAutoUpdateSettings(value: unknown): AutoUpdateSettings | null {
    if (!value || typeof value !== "object") return null;
    const { enabled, hourUtc } = value as Record<string, unknown>;
    if (typeof enabled !== "boolean") return null;
    if (typeof hourUtc !== "number" || !Number.isInteger(hourUtc) || hourUtc < 0 || hourUtc > 23) return null;
    return { enabled, hourUtc };
}

export function autoUpdateBlocker(input: {
    docker: boolean;
    socket: boolean;
    runningImage: string;
    /** The reference an update would pull, or null when it is refused. */
    targetImage: string | null;
    watchtower: boolean;
}): AutoUpdateBlocker | null {
    if (!input.docker) return "no-docker";
    if (!input.socket) return "no-socket";
    // A pin means the operator chooses each release.
    if (isPinnedReference(input.runningImage) || !input.targetImage || !isFloatingImageRef(input.targetImage)) return "pinned";
    if (input.watchtower) return "watchtower";
    return null;
}

/** Whether a running Watchtower updates the app, following its label rules. */
export function watchtowerManagesApp(containers: { image: string; command: string; env?: string[]; labels: Record<string, string> }[], app: { name: string; labels: Record<string, string> }): boolean {
    const label = app.labels["com.centurylinklabs.watchtower.enable"];
    return containers.some((container) => {
        if (!/(^|\/)watchtower(:|@|$)/i.test(container.image)) return false;
        if (label === "false") return false;
        if (/(^|\s)--monitor-only(\s|$)/.test(container.command)) return false;
        const labelOnly = /(^|\s)--label-enable(\s|$)/.test(container.command) || (container.env ?? []).some((entry) => /^WATCHTOWER_LABEL_ENABLE=(true|1)$/i.test(entry));
        return !labelOnly || label === "true";
    });
}

/** A machine that is asleep at the chosen hour still updates, a bit over a day later. */
const OVERDUE_MS = 26 * 60 * 60 * 1000;
const RETRY_START_MS = 6 * 60 * 60 * 1000;

export type AutoUpdateDecision =
    | { run: true }
    | { run: false; reason: "disabled" | "current" | "failed-before" | "retry-later" | "outside-window" };

export function decideAutoUpdate(input: {
    settings: AutoUpdateSettings;
    state: AutoUpdateState;
    currentVersion: string;
    latestVersion: string;
    lastUpdate: { status: string; toVersion?: string | null } | null;
    now: Date;
}): AutoUpdateDecision {
    const { settings, state, lastUpdate, latestVersion, now } = input;
    if (!settings.enabled) return { run: false, reason: "disabled" };
    if (!isVersionNewer(latestVersion, input.currentVersion)) return { run: false, reason: "current" };
    if (lastUpdate?.status === "rolled-back" && lastUpdate.toVersion === latestVersion) {
        return { run: false, reason: "failed-before" };
    }
    // Started and still not running it: it did not work, whatever the reason.
    if (state.startedVersion === latestVersion) return { run: false, reason: "failed-before" };
    const since = (iso?: string) => (iso ? now.getTime() - Date.parse(iso) : Number.NaN);
    if (state.version === latestVersion && since(state.failedStartAt) < RETRY_START_MS) return { run: false, reason: "retry-later" };
    const overdue = state.version === latestVersion && since(state.seenAt) > OVERDUE_MS;
    if (now.getUTCHours() !== settings.hourUtc && !overdue) return { run: false, reason: "outside-window" };
    return { run: true };
}

/** A versioned runtime image older than the running release. */
export function isSupersededRuntimeImage(tag: string, repository: string, currentVersion: string): boolean {
    if (!tag.startsWith(`${repository}:`)) return false;
    const version = tag.slice(repository.length + 1).replace(/^v/, "");
    return /^\d+\.\d+\.\d+$/.test(version) && isVersionNewer(currentVersion, version);
}

/** The installer's fallback for installs older than generated passwords. */
export function usesDefaultDbPassword(connectionString: string | undefined): boolean {
    try { return new URL(connectionString ?? "").password === "emperor"; } catch { return false; }
}
