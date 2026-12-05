/**
 * Voice call engine for the iPhone app (prototype), modelled on Hermes' GPT-Live client
 * (apps/desktop/src/lib/voice-live.ts): one WebRTC connection to OpenAI's live voice
 * model, which listens and speaks in real time and delegates real work to the agent.
 *
 * This page owns the media only. Native owns everything with credentials: it trades
 * our SDP offer for OpenAI's answer through Emperor and the agent's bridge, sends each
 * delegation to the agent as a chat message, and feeds the agent's reply back here to
 * be spoken (`speak`) or noted as progress (`think`).
 */

type Fragment = { speaker: 'assistant' | 'user'; text: string; startMs: number; endMs: number };
type NativeEvent =
    | { type: 'offer'; sdp: string }
    | { type: 'state'; state: 'connecting' | 'live' | 'ended'; reason?: string }
    | { type: 'speaking'; speaking: boolean }
    | { type: 'delegation'; id: string; prompt: string; context: string }
    | { type: 'error'; message: string };

declare global {
    interface Window { call: CallApi }
}
type CallApi = {
    start(options: { history?: unknown[] }): Promise<void>;
    answer(sdp: string): Promise<void>;
    fail(message: string): void;
    speak(delegationId: string | null, text: string): void;
    think(delegationId: string | null, text: string): void;
    mute(muted: boolean): void;
    end(): void;
};

const APPEND_CHAR_LIMIT = 1400; // vendor cap: 500 tokens per append
const CONTEXT_WINDOW_MS = 5 * 60_000;
const CLOSE_TIMEOUT_MS = 8000;
const ICE_GATHER_TIMEOUT_MS = 6000;

function post(message: NativeEvent) {
    (window as unknown as { webkit?: { messageHandlers: { call?: { postMessage(message: unknown): void } } } }).webkit?.messageHandlers.call?.postMessage(message);
}

export function chunkForCommentary(text: string, limit = APPEND_CHAR_LIMIT): string[] {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    if (clean.length <= limit) return [clean];
    const chunks: string[] = [];
    let current = '';
    for (const sentence of clean.split(/(?<=[.!?])\s+/)) {
        if (sentence.length > limit) {
            if (current) { chunks.push(current); current = ''; }
            for (let i = 0; i < sentence.length; i += limit) chunks.push(sentence.slice(i, i + limit));
            continue;
        }
        const candidate = current ? `${current} ${sentence}` : sentence;
        if (candidate.length > limit) { chunks.push(current); current = sentence; } else current = candidate;
    }
    if (current) chunks.push(current);
    return chunks;
}

/** What the person asked (their last words) plus the recent spoken exchange it refers to. */
export function delegationPrompt(context: Fragment[]): { prompt: string; context: string } {
    const turns: { speaker: Fragment['speaker']; text: string }[] = [];
    for (const fragment of context) {
        const last = turns.at(-1);
        if (last && last.speaker === fragment.speaker) last.text += fragment.text;
        else turns.push({ speaker: fragment.speaker, text: fragment.text });
    }
    const lastUser = [...turns].reverse().find(turn => turn.speaker === 'user');
    const prompt = (lastUser?.text ?? '').replace(/\s+/g, ' ').trim();
    const transcript = turns
        .map(turn => `${turn.speaker === 'user' ? 'User' : 'Voice assistant'}: ${turn.text.replace(/\s+/g, ' ').trim()}`)
        .filter(line => !line.endsWith(': '))
        .join('\n');
    return { prompt: prompt || transcript.slice(-400), context: transcript };
}

class CallSession {
    private peer: RTCPeerConnection | null = null;
    private events: RTCDataChannel | null = null;
    private microphone: MediaStream | null = null;
    private audio = new Audio();
    private transcript: Fragment[] = [];
    private counter = 0;
    private finalized = false;
    private closeTimer = 0;
    private probe = 0;
    private context: AudioContext | null = null;

    constructor() { this.audio.autoplay = true; this.audio.setAttribute('playsinline', ''); }

    async start(): Promise<string> {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('The microphone is not available here');
        const peer = new RTCPeerConnection();
        this.peer = peer;
        peer.addEventListener('track', event => {
            const stream = new MediaStream([event.track]);
            this.audio.srcObject = stream;
            void this.audio.play().catch(() => undefined);
            this.armSpeakingProbe(stream);
        });
        peer.addEventListener('connectionstatechange', () => {
            if (peer.connectionState === 'failed' || peer.connectionState === 'disconnected') this.finish('connection_lost');
        });
        this.microphone = await navigator.mediaDevices.getUserMedia({ audio: { autoGainControl: true, echoCancellation: true, noiseSuppression: true } });
        for (const track of this.microphone.getAudioTracks()) peer.addTrack(track, this.microphone);
        // The data channel goes into the offer, so it is negotiated with the audio.
        const events = peer.createDataChannel('oai-events');
        this.events = events;
        events.addEventListener('message', ({ data }) => this.handle(String(data)));
        events.addEventListener('open', () => post({ type: 'state', state: 'live' }));
        events.addEventListener('close', () => { if (!this.finalized) this.finish('connection_lost'); });
        await peer.setLocalDescription(await peer.createOffer());
        await new Promise<void>(resolve => {
            if (peer.iceGatheringState === 'complete') return resolve();
            const timer = setTimeout(resolve, ICE_GATHER_TIMEOUT_MS); // the vendor answers with what it has
            peer.addEventListener('icegatheringstatechange', () => { if (peer.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); } });
        });
        const sdp = peer.localDescription?.sdp;
        if (!sdp) throw new Error('Missing local SDP offer');
        return sdp;
    }

    async answer(sdp: string) { await this.peer?.setRemoteDescription({ type: 'answer', sdp }); }

    private send(event: Record<string, unknown>) {
        if (this.events?.readyState !== 'open') return false;
        this.events.send(JSON.stringify(event));
        return true;
    }
    private id(prefix: string) { this.counter += 1; return `${prefix}_${this.counter}`; }

    private contextWindow() {
        const last = this.transcript.at(-1);
        if (!last) return [];
        return this.transcript.filter(fragment => fragment.endMs >= last.endMs - CONTEXT_WINDOW_MS).slice(-80);
    }

    private handle(raw: string) {
        let event: { type: string; delta?: string; start_ms?: number; end_ms?: number; delegation?: { id: string }; error?: { code?: string | null; message?: string }; reason?: string };
        try { event = JSON.parse(raw); } catch { return; }
        switch (event.type) {
            case 'session.input_transcript.delta':
            case 'session.output_transcript.delta':
                this.transcript.push({ speaker: event.type.startsWith('session.input') ? 'user' : 'assistant', text: event.delta ?? '', startMs: event.start_ms ?? 0, endMs: event.end_ms ?? 0 });
                if (this.transcript.length > 2000) this.transcript.splice(0, 500);
                return;
            case 'session.delegation.created': {
                const id = event.delegation?.id;
                if (!id) return;
                const { prompt, context } = delegationPrompt(this.contextWindow());
                post({ type: 'delegation', id, prompt, context });
                return;
            }
            case 'error':
                if (event.error?.code === 'context_injection_incomplete') return; // late appends after close
                post({ type: 'error', message: event.error?.message ?? 'Voice error' });
                return;
            case 'session.closed':
                this.finish(event.reason ?? 'closed');
                return;
        }
    }

    private armSpeakingProbe(stream: MediaStream) {
        try {
            const context = new AudioContext();
            const analyser = context.createAnalyser();
            analyser.fftSize = 512;
            context.createMediaStreamSource(stream).connect(analyser);
            this.context = context;
            const buffer = new Uint8Array(analyser.frequencyBinCount);
            let quiet = 0, last = false;
            this.probe = window.setInterval(() => {
                analyser.getByteTimeDomainData(buffer);
                let peak = 0;
                for (const sample of buffer) peak = Math.max(peak, Math.abs(sample - 128));
                quiet = peak > 6 ? 0 : quiet + 1;
                const speaking = peak > 6 || quiet < 4;
                if (speaking !== last) { last = speaking; post({ type: 'speaking', speaking }); }
            }, 100);
        } catch { /* no level meter: the call still works */ }
    }

    speak(delegationId: string | null, text: string) {
        for (const content of chunkForCommentary(text)) this.send({ type: 'session.commentary.append', delegation_id: delegationId, event_id: this.id('say'), content });
    }
    think(delegationId: string | null, text: string) {
        const content = text.replace(/\s+/g, ' ').trim().slice(0, APPEND_CHAR_LIMIT);
        if (content) this.send({ type: 'session.thinking.append', delegation_id: delegationId, event_id: this.id('think'), content });
    }
    mute(muted: boolean) {
        for (const track of this.microphone?.getAudioTracks() ?? []) track.enabled = !muted;
        this.send({ type: muted ? 'session.input_audio.mute' : 'session.input_audio.unmute', event_id: this.id(muted ? 'mute' : 'unmute') });
    }
    close() {
        if (this.finalized) return;
        if (!this.send({ type: 'session.close' })) { this.finish('close_requested'); return; }
        this.closeTimer = window.setTimeout(() => this.finish('close_requested'), CLOSE_TIMEOUT_MS);
    }
    finish(reason: string) {
        if (this.finalized) return;
        this.finalized = true;
        clearTimeout(this.closeTimer); clearInterval(this.probe);
        void this.context?.close().catch(() => undefined);
        this.microphone?.getTracks().forEach(track => track.stop());
        this.events?.close(); this.peer?.close();
        this.audio.srcObject = null;
        post({ type: 'state', state: 'ended', reason });
    }
}

let session: CallSession | null = null;
window.call = {
    async start() {
        session?.finish('replaced');
        const current = new CallSession();
        session = current;
        post({ type: 'state', state: 'connecting' });
        try { post({ type: 'offer', sdp: await current.start() }); }
        catch (error) { post({ type: 'error', message: error instanceof Error ? error.message : String(error) }); current.finish('failed'); }
    },
    async answer(sdp) {
        try { await session?.answer(sdp); }
        catch (error) { post({ type: 'error', message: error instanceof Error ? error.message : String(error) }); session?.finish('failed'); }
    },
    fail(message) { post({ type: 'error', message }); session?.finish('failed'); },
    speak(delegationId, text) { session?.speak(delegationId, text); },
    think(delegationId, text) { session?.think(delegationId, text); },
    mute(muted) { session?.mute(muted); },
    end() { session?.close(); },
};
