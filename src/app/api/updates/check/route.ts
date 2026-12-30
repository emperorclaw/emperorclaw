import { NextResponse } from "next/server";
import { appVersion } from "@/lib/app-version";
import { latestRelease } from "@/lib/latest-release";
import { isVersionNewer as isNewer } from "@/lib/semver";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
    const currentVersion = appVersion();
    try {
        const release = await latestRelease();
        return NextResponse.json({
            currentVersion,
            latestVersion: release.version,
            isUpdateAvailable: isNewer(release.version, currentVersion),
            changelog: release.changelog,
            publishedAt: release.publishedAt,
            downloadUrl: release.downloadUrl,
        });
    } catch (error) {
        // Network error or timeout — don't bother the user
        const message = error instanceof Error && error.message.startsWith("GitHub API") ? error.message : "Could not reach GitHub API";
        return NextResponse.json({ currentVersion, latestVersion: currentVersion, isUpdateAvailable: false, error: message });
    }
}
