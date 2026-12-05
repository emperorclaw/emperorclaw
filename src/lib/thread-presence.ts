/**
 * Who is looking at a conversation right now, so a reply there does not also
 * buzz their phone. The web chat reports itself every ~20 s while its tab is
 * visible (POST /api/chat/status { viewing: true }); a report counts for 45 s.
 * In memory: after a restart the next heartbeat restores it, and the worst
 * case is one extra notification.
 */
const VIEWING_TTL_MS = 45_000;
const globalStore = globalThis as unknown as { __emperorThreadPresence?: Map<string, number> };
const seen: Map<string, number> = globalStore.__emperorThreadPresence ??= new Map();
const key = (companyId: string, threadId: string, userId: string) => `${companyId}:${threadId}:${userId}`;

export function markViewing(companyId: string, threadId: string, userId: string, now = Date.now()) {
    seen.set(key(companyId, threadId, userId), now);
    if (seen.size > 5000) for (const [k, at] of seen) if (now - at > VIEWING_TTL_MS) seen.delete(k);
}

export function stopViewing(companyId: string, threadId: string, userId: string) {
    seen.delete(key(companyId, threadId, userId));
}

export function isViewing(companyId: string, threadId: string, userId: string, now = Date.now()) {
    const at = seen.get(key(companyId, threadId, userId));
    return at !== undefined && now - at <= VIEWING_TTL_MS;
}
