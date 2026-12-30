/**
 * Voice calls with a Hermes agent (prototype).
 *
 * The phone talks to OpenAI's live voice model directly over WebRTC; nothing
 * here carries audio. Two small things cross Emperor:
 *
 * - Opening the call: the phone's SDP offer goes to the agent's bridge, which
 *   opens the live session with the agent's own OpenAI key (Hermes' GPT-Live
 *   mode) and answers with OpenAI's SDP. The bridge only ever connects out
 *   (agents behind home NAT), so it long-polls for these requests.
 * - Real work during the call: each delegation is an ordinary chat message
 *   marked `voiceLive` (see chat POST), answered through the normal pipeline.
 *
 * Requests live in memory: a call that is being set up when the server
 * restarts simply fails and the person taps call again.
 */

export type VoiceSessionRequest = {
    id: string;
    companyId: string;
    agentId: string;
    agentName: string;
    sdp: string;
    history: unknown[];
    language?: string;
    createdAt: number;
};
export type VoiceSessionAnswer = { ok: true; sdp: string; sessionId: string | null } | { ok: false; error: string };

type Pending = { request: VoiceSessionRequest; resolve: (answer: VoiceSessionAnswer) => void; claimed: boolean };
type Store = { pending: Map<string, Pending>; waiters: Map<string, Set<() => void>> };

const globalStore = globalThis as unknown as { __emperorVoiceCalls?: Store };
const store: Store = globalStore.__emperorVoiceCalls ??= { pending: new Map(), waiters: new Map() };

const agentKey = (companyId: string, agentId: string) => `${companyId}:${agentId}`;

export const VOICE_SDP_LIMIT = 64 * 1024;

/** Sends the offer to the agent's bridge and waits for OpenAI's answer (or a timeout). */
export async function requestVoiceSession(input: Omit<VoiceSessionRequest, "id" | "createdAt">, timeoutMs = 30_000): Promise<VoiceSessionAnswer> {
    try {
        const { assertAgentTakesWork } = await import("@/lib/agent-lifecycle");
        await assertAgentTakesWork(input.companyId, input.agentId, { status: 409 });
    } catch (error) {
        // Only a deactivated agent is refused here (defence in depth: the call
        // route enforces the same guard after authenticating).
        if (error instanceof Error && (error as { code?: string }).code === "agent_deactivated") throw error;
    }
    const request: VoiceSessionRequest = { ...input, id: crypto.randomUUID(), createdAt: Date.now() };
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            if (!store.pending.delete(request.id)) return;
            resolve({ ok: false, error: "The agent did not answer the call. Its bridge may be offline or too old for calls." });
        }, timeoutMs);
        store.pending.set(request.id, {
            request, claimed: false,
            resolve: (answer) => { clearTimeout(timer); store.pending.delete(request.id); resolve(answer); },
        });
        const key = agentKey(input.companyId, input.agentId);
        for (const wake of store.waiters.get(key) ?? []) wake();
    });
}

function unclaimed(companyId: string, agentId: string): VoiceSessionRequest[] {
    const out: VoiceSessionRequest[] = [];
    for (const entry of store.pending.values()) {
        if (entry.claimed || entry.request.companyId !== companyId || entry.request.agentId !== agentId) continue;
        entry.claimed = true;
        out.push(entry.request);
    }
    return out;
}

/** The bridge's long poll: returns new call requests for this agent, or [] after `waitMs`. */
export async function nextVoiceRequests(companyId: string, agentId: string, waitMs = 25_000, signal?: AbortSignal): Promise<VoiceSessionRequest[]> {
    const ready = unclaimed(companyId, agentId);
    if (ready.length || waitMs <= 0) return ready;
    const key = agentKey(companyId, agentId);
    await new Promise<void>((resolve) => {
        const waiters = store.waiters.get(key) ?? new Set();
        store.waiters.set(key, waiters);
        const done = () => { clearTimeout(timer); waiters.delete(done); if (!waiters.size) store.waiters.delete(key); signal?.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, waitMs);
        waiters.add(done);
        signal?.addEventListener("abort", done);
    });
    return unclaimed(companyId, agentId);
}

/** The bridge's answer for one request; false when the request is unknown (expired) or another agent's. */
export function answerVoiceRequest(companyId: string, agentId: string, id: string, answer: VoiceSessionAnswer): boolean {
    const entry = store.pending.get(id);
    if (!entry || entry.request.companyId !== companyId || entry.request.agentId !== agentId) return false;
    entry.resolve(answer);
    return true;
}

/** `voiceLive` metadata a delegation message may carry, validated. */
export function parseVoiceDelegation(value: unknown): { callId: string; delegationId: string; context: string } | null {
    if (!value || typeof value !== "object") return null;
    const { callId, delegationId, context } = value as Record<string, unknown>;
    if (typeof callId !== "string" || !/^[0-9a-f-]{36}$/i.test(callId)) return null;
    if (typeof delegationId !== "string" || !delegationId || delegationId.length > 120) return null;
    return { callId, delegationId, context: typeof context === "string" ? context.slice(0, 6000) : "" };
}

/** For tests. */
export function resetVoiceCalls() { store.pending.clear(); store.waiters.clear(); }
