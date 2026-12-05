/**
 * The iPhone app's call page: the shared voice call engine behind `window.call`,
 * reporting to native through the `call` message handler. Native holds every credential.
 */
import { CallSession, type CallEvent } from '../../../src/lib/voice-call-engine';

type CallApi = {
    start(options: { history?: unknown[] }): Promise<void>;
    answer(sdp: string): Promise<void>;
    fail(message: string): void;
    speak(delegationId: string | null, text: string): void;
    think(delegationId: string | null, text: string): void;
    mute(muted: boolean): void;
    end(): void;
};

function post(message: CallEvent) {
    (window as unknown as { webkit?: { messageHandlers: { call?: { postMessage(message: unknown): void } } } }).webkit?.messageHandlers.call?.postMessage(message);
}

let session: CallSession | null = null;
(window as unknown as { call: CallApi }).call = {
    async start() {
        session?.finish('replaced');
        const current = new CallSession(post);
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
