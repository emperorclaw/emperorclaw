/** The newest published EmperorClaw release, shared by the update banner and automatic updates. */
export type LatestRelease = {
    version: string;
    changelog: string;
    publishedAt: string;
    downloadUrl: string;
};

const RELEASES_API = "https://api.github.com/repos/emperorclaw/emperorclaw/releases/latest";
const CACHE_TTL_MS = 15 * 60 * 1000;
let cached: { release: LatestRelease; fetchedAt: number } | null = null;

/** Throws when GitHub cannot be reached or refuses. */
export async function latestRelease(): Promise<LatestRelease> {
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.release;
    const res = await fetch(RELEASES_API, {
        headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "emperorclaw-update-check/1.0",
            "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`GitHub API returned ${res.status}`);
    const body = await res.json() as { tag_name: string; body?: string; published_at: string; html_url: string };
    const release = {
        version: body.tag_name.replace(/^v/, ""),
        changelog: body.body || "",
        publishedAt: body.published_at,
        downloadUrl: body.html_url,
    };
    cached = { release, fetchedAt: Date.now() };
    return release;
}
