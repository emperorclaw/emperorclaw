import { NextResponse } from "next/server";
import { exec } from "child_process";
import { promisify } from "util";
import { requirePlatformAdminSession } from "@/lib/platform-admin";
import fs from "fs";
import { DOCKER_SOCKET, isDocker } from "@/lib/docker";
import { appVersion } from "@/lib/app-version";
import { latestRelease } from "@/lib/latest-release";
import { isVersionNewer } from "@/lib/semver";
import { updateHttpStatus } from "@/lib/update-image";
import { startDockerUpdate, readLastUpdate } from "@/lib/self-update/start";

export const dynamic = "force-dynamic";
const execAsync = promisify(exec);

// Bare-metal self-update runs git/npm/pm2 here. Default to the directory the
// app is actually running from (the repo root, wherever it was cloned — the
// installer uses $HOME/emperorclaw); override with EMPEROR_UPDATE_DIR if needed.
const PROJECT_DIR = process.env.EMPEROR_UPDATE_DIR || process.cwd();

type UpdateStep = {
    step: string;
    status: "running" | "ok" | "error";
    output: string;
};

// ===================================================================

export async function POST() {
    // Self-update runs shell commands / pulls arbitrary images / talks to the
    // Docker socket (root on host). Restrict to configured platform admins only,
    // matching the /ops UI that renders the Update button.
    const admin = await requirePlatformAdminSession();
    if (!admin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    // ---- Docker with socket: start a short-lived updater helper ----
    if (isDocker() && fs.existsSync(DOCKER_SOCKET)) {
        const result = await startDockerUpdate({ automatic: false });
        if (result.started) {
            return NextResponse.json(
                { success: true, started: true, mode: "docker", steps: result.steps },
                { status: 202 },
            );
        }
        // 409 Conflict, not 500: refusing to promote a floating reference over a
        // pinned container is a policy decision, not a broken server.
        const status = updateHttpStatus(result);
        const ok = status === 200;
        return NextResponse.json({
            success: ok,
            started: false,
            mode: "docker",
            refused: result.refused,
            alreadyUpToDate: result.alreadyUpToDate ?? false,
            steps: result.steps,
        }, { status });
    }

    // ---- Docker without socket: tell user to mount it ----
    if (isDocker()) {
        return NextResponse.json({
            success: false, mode: "docker",
            steps: [{ step: "docker-socket", status: "error",
                output: "Docker socket not mounted. Add to app service: volumes: [/var/run/docker.sock:/var/run/docker.sock]" }],
        }, { status: 500 });
    }

    // ---- Bare-metal: git pull + build + restart ----
    const steps: UpdateStep[] = [];
    const run = async (step: string, cmd: string): Promise<UpdateStep> => {
        const entry: UpdateStep = { step, status: "running", output: "" };
        steps.push(entry);
        try {
            const { stdout, stderr } = await execAsync(cmd, { cwd: PROJECT_DIR, timeout: 180_000, env: { ...process.env, NODE_ENV: "production" } });
            entry.output = (stdout + stderr).trim();
            entry.status = "ok";
        } catch (err: unknown) {
            const e = err as { stdout?: string; stderr?: string; message?: string };
            entry.output = ((e.stdout || "") + (e.stderr || "") + (e.message || "")).trim();
            entry.status = "error";
            throw err;
        }
        return entry;
    };
    try {
        await run("git-fetch", "git fetch origin main && git reset --hard origin/main");
        await run("npm-install", "npm install");
        await run("db-migrate", "npx drizzle-kit migrate");
        await run("npm-build", "npm run build");
        await run("copy-static", "cp -r .next/static .next/standalone/.next/static && cp -r public .next/standalone/public");
        await run("pm2-restart", "pm2 restart emperorclaw --update-env");
        return NextResponse.json({ success: true, steps });
    } catch {
        return NextResponse.json({ success: false, steps }, { status: 500 });
    }
}

export async function GET() {
    const admin = await requirePlatformAdminSession();
    if (!admin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    if (isDocker()) {
        const lastUpdate = readLastUpdate();
        try {
            const current = appVersion();
            // Cached: the panel polls this route while an update runs.
            const release = await latestRelease();
            return NextResponse.json({ current, latest: release.version, updateAvailable: isVersionNewer(release.version, current), mode: "docker", changelog: release.changelog || null, lastUpdate });
        } catch (err: unknown) {
            return NextResponse.json({ current: appVersion(), latest: "unknown", updateAvailable: false, mode: "docker", error: (err as Error).message, lastUpdate });
        }
    }

    // Bare-metal
    try {
        const { stdout: currentVersion } = await execAsync("node -e \"console.log(require('./package.json').version)\"", { cwd: PROJECT_DIR, timeout: 5000 });
        await execAsync("git fetch origin --tags 2>&1 || true", { cwd: PROJECT_DIR, timeout: 15000 });
        const { stdout: tagsOut } = await execAsync("git tag --sort=-creatordate | grep -E '^v[0-9]' | head -1", { cwd: PROJECT_DIR, timeout: 5000 });
        const latestTag = tagsOut.trim();
        const current = currentVersion.trim();
        const latest = latestTag.replace(/^v/, "");
        let changelog = "";
        if (latest && current !== latest) {
            try { const { stdout: log } = await execAsync(`git log v${current}..${latestTag} --oneline --no-merges 2>&1 || echo ""`, { cwd: PROJECT_DIR, timeout: 5000 }); changelog = log.trim(); } catch { /* ok */ }
        }
        return NextResponse.json({ current, latest, updateAvailable: latest && current !== latest, changelog: changelog || null });
    } catch (err: unknown) {
        return NextResponse.json({ current: "unknown", latest: "unknown", updateAvailable: false, error: (err as Error).message });
    }
}
