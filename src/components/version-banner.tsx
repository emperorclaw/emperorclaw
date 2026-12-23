"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { IconArrowUpCircle, IconExternalLink } from "@tabler/icons-react";

interface VersionInfo {
    version: string;
    name: string;
    repo: string;
}

interface GitHubRelease {
    tag_name: string;
    html_url: string;
}

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours
const LS_KEY = "emperorclaw_version_last_check";

function getLatestCheck(): number {
    try {
        return parseInt(localStorage.getItem(LS_KEY) || "0", 10);
    } catch {
        return 0;
    }
}

function setLatestCheck(ts: number) {
    try {
        localStorage.setItem(LS_KEY, String(ts));
    } catch {
        // localStorage unavailable
    }
}

/** True when `latest` (x.y.z) is strictly newer than `current`. Unparseable versions never are. */
export function isNewerVersion(latest: string, current: string): boolean {
    const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim())?.slice(1).map(Number);
    const a = parse(latest);
    const b = parse(current);
    if (!a || !b) return false;
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] > b[i];
    }
    return false;
}

export function VersionBanner() {
    const t = useTranslations("versionBanner");
    const [banner, setBanner] = useState<{
        current: string;
        latest: string;
        url: string;
    } | null>(null);

    useEffect(() => {
        const checkForUpdate = async () => {
            try {
                // 1. Get current version from our API
                const res = await fetch("/api/version");
                if (!res.ok) return;
                const current: VersionInfo = await res.json();
                if (!current.version) return;

                // 2. Check GitHub for the latest release (client-side, no token needed)
                const ghRes = await fetch(
                    `https://api.github.com/repos/${current.repo}/releases/latest`,
                    { headers: { Accept: "application/vnd.github+json" } },
                );
                if (!ghRes.ok) return;
                const latest: GitHubRelease = await ghRes.json();
                if (!latest.tag_name) return;

                // Normalize: strip leading 'v' if present
                const latestVer = latest.tag_name.replace(/^v/, "");
                const currentVer = current.version;

                // Only a newer release is an update: a build ahead of the last
                // published release (pre-release, local build) must not be told
                // to "update" to an older version.
                if (isNewerVersion(latestVer, currentVer)) {
                    setBanner({
                        current: currentVer,
                        latest: latestVer,
                        url: latest.html_url,
                    });
                }
            } catch {
                // Silently ignore — version check is best-effort
            }
        };
        const lastCheck = getLatestCheck();
        if (Date.now() - lastCheck > CHECK_INTERVAL_MS) {
            setLatestCheck(Date.now());
            void checkForUpdate();
        }
    }, []);

    useEffect(() => {
        if (!banner) return;

        // Show a persistent toast with a link to the release
        toast(
            <div className="flex flex-col gap-1">
                <span className="font-semibold text-sm">
                    {t("title", { version: banner.latest })}
                </span>
                <span className="text-xs text-muted-foreground">
                    {t("body", { version: banner.current })}
                </span>
            </div>,
            {
                duration: Infinity,
                dismissible: true,
                // A persistent toast needs a visible way out: it sits over the
                // setup wizard's primary button in the bottom-right corner.
                closeButton: true,
                icon: <IconArrowUpCircle className="h-4 w-4 text-emerald-500" />,
                action: {
                    label: (
                        <span className="flex items-center gap-1">
                            {t("releaseNotes")} <IconExternalLink className="h-3 w-3" />
                        </span>
                    ),
                    onClick: () => window.open(banner.url, "_blank"),
                },
            },
        );
    }, [banner, t]);

    // This component renders nothing in the DOM — it only shows toasts
    return null;
}
