"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { IconMicrophone, IconMicrophoneOff, IconPhoneOff } from "@tabler/icons-react";
import { CallSession, followDelegation, type CallEvent, type Delegation } from "@/lib/voice-call-engine";
import { cn } from "@/lib/utils";

type Phase = "idle" | "connecting" | "live" | "ended";
type FollowSource = {
    messages: { senderType?: string | null; text?: string | null; createdAt?: string | Date | null; clientMessageId?: string | null }[];
    streaming: string | null;
    running: { summary: string | null } | null;
};

/**
 * A voice call with a Hermes agent in the browser: the shared engine speaks with
 * OpenAI's live voice over WebRTC, this hook trades the offer through Emperor (the
 * agent's bridge opens the session with the agent's own key), sends each request the
 * voice delegates as a chat message, and speaks the agent's reply as it arrives.
 */
export function useVoiceCall(options: { agentId: string; directThreadId: string | null; history: () => unknown[]; onSent: () => void }) {
    const [phase, setPhase] = useState<Phase>("idle");
    const [error, setError] = useState<string | null>(null);
    const [speaking, setSpeaking] = useState(false);
    const [muted, setMuted] = useState(false);
    const [working, setWorking] = useState<string | null>(null);
    const session = useRef<CallSession | null>(null);
    const delegation = useRef<Delegation | null>(null);
    const callId = useRef("");
    const optionsRef = useRef(options);
    optionsRef.current = options;

    const reset = useCallback(() => { delegation.current = null; setWorking(null); setSpeaking(false); }, []);

    const delegate = useCallback(async (id: string, prompt: string, context: string) => {
        const { agentId, directThreadId, onSent } = optionsRef.current;
        const messageId = crypto.randomUUID().toLowerCase();
        delegation.current = { id, messageId, startedAt: Date.now(), spoken: 0, lastThought: "" };
        setWorking("…");
        try {
            const res = await fetch("/api/chat", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    text: prompt.slice(0, 4000), clientMessageId: messageId, targetAgentId: agentId, directThreadId,
                    voice: { callId: callId.current, delegationId: id, context: context.slice(-6000) },
                }),
            });
            if (!res.ok) throw new Error(String(res.status));
            const data = await res.json().catch(() => ({})) as { message?: { createdAt?: string } };
            // Server time, so replies are compared on the same clock.
            const asked = data.message?.createdAt ? new Date(data.message.createdAt).getTime() : NaN;
            if (delegation.current?.id === id && Number.isFinite(asked)) delegation.current = { ...delegation.current, startedAt: asked };
            onSent();
        } catch {
            session.current?.speak(id, "Sorry, I couldn't reach the agent for that.");
            if (delegation.current?.id === id) { delegation.current = null; setWorking(null); }
        }
    }, []);

    const handle = useCallback((current: CallSession, event: CallEvent) => {
        if (session.current !== current) return;
        switch (event.type) {
            case "offer": {
                const { agentId, history } = optionsRef.current;
                void fetch("/api/chat/call", {
                    method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ agentId, sdp: event.sdp, history: history(), language: navigator.language?.split("-")[0] ?? "en" }),
                }).then(async res => {
                    const data = await res.json().catch(() => ({})) as { sdp?: string; error?: string };
                    if (!res.ok || !data.sdp) throw new Error(data.error || "The call could not start.");
                    await current.answer(data.sdp);
                }).catch((reason: unknown) => {
                    setError(reason instanceof Error ? reason.message : String(reason));
                    current.finish("failed");
                });
                return;
            }
            case "state":
                if (event.state === "live") setPhase(p => p === "connecting" ? "live" : p);
                if (event.state === "ended") {
                    session.current = null; reset();
                    const clean = ["close_requested", "closed", "replaced"].includes(event.reason ?? "");
                    if (!clean) setError(e => e ?? "The call dropped.");
                    setPhase(clean ? "idle" : "ended");
                }
                return;
            case "speaking": setSpeaking(event.speaking); return;
            case "delegation": void delegate(event.id, event.prompt, event.context); return;
            case "error": setError(e => e ?? event.message); return;
        }
    }, [delegate, reset]);

    const start = useCallback(async () => {
        if (session.current) return;
        setError(null); setMuted(false); reset();
        callId.current = crypto.randomUUID();
        let current: CallSession | null = null;
        current = new CallSession(event => { if (current) handle(current, event); });
        session.current = current;
        setPhase("connecting");
        try { handle(current, { type: "offer", sdp: await current.start() }); }
        catch (reason) {
            const message = reason instanceof Error ? reason.message : String(reason);
            setError(/denied|NotAllowed/i.test(message) ? "Allow the microphone for this site to call." : message);
            current.finish("failed");
        }
    }, [handle, reset]);

    const end = useCallback(() => {
        const current = session.current;
        if (!current) { setPhase("idle"); setError(null); return; }
        current.close();
        // The voice says goodbye with session.closed; don't wait forever for it.
        window.setTimeout(() => { if (session.current === current) current.finish("close_requested"); }, 4000);
    }, []);

    const toggleMute = useCallback(() => setMuted(m => { session.current?.mute(!m); return !m; }), []);
    const dismiss = useCallback(() => { if (!session.current) { setPhase("idle"); setError(null); } }, []);

    /** Feed the chat's latest state; speaks the agent's answer to the request in flight. */
    const observe = useCallback((source: FollowSource) => {
        const current = delegation.current;
        if (!current || !session.current) return;
        const step = followDelegation(current, { ...source, now: Date.now() });
        if (step.think) { session.current.think(current.id, step.think); setWorking(step.delegation.lastThought); }
        if (step.speak) session.current.speak(current.id, step.speak);
        if (step.done) { delegation.current = null; setWorking(null); }
        else delegation.current = step.delegation;
    }, []);

    useEffect(() => () => { session.current?.finish("close_requested"); session.current = null; }, []);

    return { phase, error, speaking, muted, working, active: phase === "connecting" || phase === "live", start, end, toggleMute, dismiss, observe };
}

export function VoiceCallOverlay({ call, agentName }: { call: ReturnType<typeof useVoiceCall>; agentName: string }) {
    const t = useTranslations("voiceCall");
    if (call.phase === "idle") return null;
    const status = call.phase === "ended" ? (call.error ?? t("ended"))
        : call.phase === "connecting" ? t("connecting")
        : call.working ? (call.working === "…" ? t("checking") : call.working)
        : call.muted ? t("muted")
        : call.speaking ? t("speaking", { name: agentName }) : t("listening");
    const initials = agentName.trim().split(/\s+/).slice(0, 2).map(part => part[0]?.toUpperCase() ?? "").join("") || "?";
    return (
        <div role="dialog" aria-modal="true" aria-label={t("title", { name: agentName })}
            className="absolute inset-0 z-30 flex flex-col items-center justify-between bg-background/95 px-6 py-10 backdrop-blur-md">
            <div className="flex flex-1 flex-col items-center justify-center gap-6">
                <div className="relative flex h-32 w-32 items-center justify-center">
                    <span className={cn("absolute inset-0 rounded-full bg-primary/15 transition-transform duration-500", call.speaking ? "scale-125 animate-pulse" : "scale-100")} />
                    <span className={cn("absolute inset-3 rounded-full bg-primary/20 transition-transform duration-500", call.working && call.phase === "live" ? "animate-pulse" : "")} />
                    <span className="relative flex h-24 w-24 items-center justify-center rounded-full bg-primary text-3xl font-semibold text-primary-foreground">{initials}</span>
                </div>
                <div className="text-center">
                    <p className="text-xl font-semibold text-foreground">{agentName}</p>
                    <p aria-live="polite" className={cn("mt-1 max-w-xs text-sm", call.phase === "ended" && call.error ? "text-red-400" : "text-muted-foreground")}>{status}</p>
                </div>
            </div>
            {call.phase === "ended" ? (
                <button type="button" onClick={call.dismiss} autoFocus
                    className="min-h-11 rounded-full bg-muted px-6 text-sm font-medium text-foreground hover:bg-muted/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    {t("close")}
                </button>
            ) : (
                <div className="flex items-center gap-8">
                    <button type="button" onClick={call.toggleMute} disabled={call.phase !== "live"} aria-pressed={call.muted}
                        aria-label={call.muted ? t("unmute") : t("mute")} title={call.muted ? t("unmute") : t("mute")}
                        className={cn("flex h-14 w-14 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40",
                            call.muted ? "bg-foreground text-background" : "bg-muted text-foreground hover:bg-muted/80")}>
                        {call.muted ? <IconMicrophoneOff className="h-6 w-6" /> : <IconMicrophone className="h-6 w-6" />}
                    </button>
                    <button type="button" onClick={call.end} aria-label={t("end")} title={t("end")} autoFocus
                        className="flex h-14 w-14 items-center justify-center rounded-full bg-red-500 text-white transition-colors hover:bg-red-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                        <IconPhoneOff className="h-6 w-6" />
                    </button>
                </div>
            )}
        </div>
    );
}
