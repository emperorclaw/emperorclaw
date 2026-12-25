"use client";

import { type CSSProperties, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { IconAlertTriangle, IconCheck } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { CharacterAvatar } from "@/components/character/character-avatar";
import { cn } from "@/lib/utils";

/** Where one agent is on its first morning. "slow" is an agent that should have been up by now. */
export type WakeState = "waiting" | "waking" | "awake" | "slow" | "failed";
export type WakingAgent = { key: string; agentId: string; name: string; role: string; state: WakeState };

const TIPS = ["approve", "own", "remember", "mention", "phone"] as const;
const TIP_MS = 7000;
const HELLOS = ["hello1", "hello2", "hello3", "hello4"] as const;

/**
 * The launch, as a small morning: the team sleeps under a night sky, and every
 * agent that comes online wakes up and brings more light. Nothing here is made
 * up: an agent wakes when its runtime has checked in, and the sun follows the
 * share of the team that has.
 */
export function SetupLaunchStage({ agents, busy, onRetry, retrying }: { agents: readonly WakingAgent[]; busy: boolean; onRetry: (agentId: string) => void; retrying: string | null }) {
    const t = useTranslations("onboarding.wizard.launch");
    const awake = agents.filter((a) => a.state === "awake").length;
    const share = agents.length ? awake / agents.length : 0;
    const allAwake = agents.length > 0 && awake === agents.length;
    // A second look at how the product works, while there is nothing to do but wait.
    const [tip, setTip] = useState(0);
    useEffect(() => {
        if (allAwake) return;
        const id = window.setInterval(() => setTip((n) => (n + 1) % TIPS.length), TIP_MS);
        return () => window.clearInterval(id);
    }, [allAwake]);

    return (
        <div>
            <div className="ec-dawn force-dark relative isolate overflow-hidden rounded-3xl border border-white/10" style={{ "--ec-light": share } as CSSProperties}>
                <div className="ec-dawn-stars" aria-hidden />
                <div className="ec-dawn-glow" aria-hidden />
                <div className="ec-dawn-sun" aria-hidden />
                <ul className={cn("relative mx-auto flex max-w-xl flex-wrap items-start justify-center gap-x-2 gap-y-10 px-3 pb-10 pt-16 sm:gap-x-8", agents.length > 4 && "sm:gap-x-5")} aria-live="polite">
                    {agents.map((agent, i) => <Sleeper key={agent.key} agent={agent} index={i} onRetry={onRetry} retrying={retrying} />)}
                </ul>
                <div className="relative flex items-center gap-3 border-t border-white/10 bg-black/25 px-5 py-3 backdrop-blur-sm" role="progressbar" aria-label={t("progressLabel")} aria-valuemin={0} aria-valuemax={agents.length} aria-valuenow={awake}>
                    <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-white/10">
                        <span className={cn("block h-full origin-left rounded-full bg-amber-300 transition-transform duration-(--duration-spring) ease-(--ease-spring)", busy && !allAwake && "ec-dawn-bar")} style={{ transform: `scaleX(${allAwake ? 1 : Math.max(share, 0.04)})` }} />
                    </span>
                    <span className="shrink-0 text-xs font-medium tabular-nums text-white/85">{t("awakeCount", { awake, total: agents.length })}</span>
                </div>
            </div>
            {!allAwake && (
                <p key={tip} className="ec-appear mx-auto mt-4 min-h-12 max-w-md text-balance text-center text-sm leading-6 text-muted-foreground">
                    {t(`tips.${TIPS[tip]}`)}
                </p>
            )}
        </div>
    );
}

function Sleeper({ agent, index, onRetry, retrying }: { agent: WakingAgent; index: number; onRetry: (agentId: string) => void; retrying: string | null }) {
    const t = useTranslations("onboarding.wizard.launch");
    const up = agent.state === "awake";
    return (
        <li className="ec-crew flex w-24 flex-col items-center text-center sm:w-28" style={{ "--ec-crew": index } as CSSProperties}>
            <span className="relative">
                {up && <span className="ec-hello absolute -top-9 left-1/2 z-10 whitespace-nowrap rounded-2xl rounded-bl-sm bg-white px-2.5 py-1 text-xs font-semibold text-slate-900 shadow-lg" aria-hidden>{t(HELLOS[index % HELLOS.length])}</span>}
                {(agent.state === "waiting" || agent.state === "waking") && (
                    <span className="ec-zzz absolute -right-3 -top-5 font-semibold text-sky-100/80" style={{ "--ec-crew": index } as CSSProperties} aria-hidden><i>z</i><i>z</i><i>z</i></span>
                )}
                {agent.state === "waking" && <span className="ec-orbit absolute -inset-1.5 rounded-[32%]" aria-hidden />}
                <span key={up ? "awake" : "asleep"} className={cn("relative inline-flex", up ? "ec-wake" : "ec-breathe", !up && "brightness-[0.72] saturate-[0.8]")} style={{ "--ec-crew": index } as CSSProperties}>
                    <CharacterAvatar agentId={agent.agentId} name="" decorative status={up ? "idle" : "offline"} size={76} />
                </span>
            </span>
            <span className="mt-3 w-full truncate text-sm font-semibold text-white">{agent.name}</span>
            <span className="mt-0.5 line-clamp-2 w-full text-balance text-xs leading-4 text-white/75" title={agent.role}>{agent.role}</span>
            <span className="mt-1.5 flex min-h-6 items-center justify-center text-xs">
                {up ? <span className="ec-appear inline-flex items-center gap-1 font-medium text-emerald-300"><IconCheck className="h-3.5 w-3.5" aria-hidden />{t("online")}</span>
                    : agent.state === "failed" ? <span className="inline-flex items-center gap-1 font-medium text-rose-300"><IconAlertTriangle className="h-3.5 w-3.5" aria-hidden />{t("failed")}</span>
                        : agent.state === "slow" ? <Button type="button" size="sm" variant="outline" className="min-h-9 max-sm:min-h-11" onClick={() => onRetry(agent.agentId)} disabled={retrying === agent.agentId}>{retrying === agent.agentId ? t("wakingAgain") : t("retry")}</Button>
                            : <span className="text-white/70">{agent.state === "waking" ? t("startingLabel") : t("next")}</span>}
            </span>
        </li>
    );
}
