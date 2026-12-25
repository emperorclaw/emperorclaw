"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { useTranslations } from "next-intl";
import { motion } from "framer-motion";
import { IconArrowLeft, IconArrowRight, IconCheck, IconDatabase, IconPlus, IconUserPlus, IconX } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { CharacterAvatar } from "@/components/character/character-avatar";
import { pathEnabled, type ModuleState } from "@/lib/modules";
import { CHAT_DRAFT_EVENT, CHAT_SENT_EVENT, OPEN_CHAT_EVENT, placeTourCard, TOUR_DONE_KEY, TOUR_SEEN_KEYS, TOUR_START_EVENT, tourStops, type Rect } from "@/lib/tour";
import { cn } from "@/lib/utils";

/**
 * The guided tour. The lead agent shows the person around their own company:
 * each stop first points at the menu entry (the person opens it, or lets the
 * lead do it), then at the thing itself, and the person does something real or
 * practises it: says hello, decides a practice request. It starts once setup
 * is closed, on Home or in a chat, wherever setup left the person; the account
 * menu starts it again.
 */

type Guide = { id: string; name: string; avatarUrl: string | null; avatarAppearance: unknown };
type AgentRow = { id: string; name: string; role?: string | null; avatarUrl?: string | null; avatarAppearance?: unknown; createdAt?: string; use?: string };
type Phase = "welcome" | "stop" | "finish";

const RING_PAD = 8;
/** A page that takes longer than this to show the target gets the card without a spotlight. */
const TARGET_WAIT_MS = 2500;

function visibleTarget(name: string): HTMLElement | null {
    for (const el of document.querySelectorAll<HTMLElement>(`[data-tour="${name}"]`)) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight) return el;
    }
    return null;
}

/** Follow an element on screen; null while it is missing. */
function useTargetRect(name: string | null): Rect | null {
    const [rect, setRect] = useState<Rect | null>(null);
    useEffect(() => {
        if (!name) return;
        let frame = 0;
        let last = "";
        let scrolled = false;
        const started = performance.now();
        const follow = () => {
            const el = visibleTarget(name) ?? document.querySelector<HTMLElement>(`[data-tour="${name}"]`);
            const r = el?.getBoundingClientRect();
            if (el && r && r.width > 0) {
                if (!scrolled) { scrolled = true; el.scrollIntoView({ block: "nearest" }); }
                // Tall targets are ringed only as far as the screen shows them.
                const top = Math.max(r.top - RING_PAD, 6);
                const left = Math.max(r.left - RING_PAD, 6);
                const next = { x: left, y: top, width: Math.min(r.right + RING_PAD, window.innerWidth - 6) - left, height: Math.min(r.bottom + RING_PAD, window.innerHeight - 6) - top };
                const key = `${Math.round(next.x)},${Math.round(next.y)},${Math.round(next.width)},${Math.round(next.height)}`;
                if (key !== last) { last = key; setRect(next); }
            } else if (last !== "none" && performance.now() - started > TARGET_WAIT_MS) {
                last = "none";
                setRect(null);
            }
            frame = requestAnimationFrame(follow);
        };
        frame = requestAnimationFrame(follow);
        return () => cancelAnimationFrame(frame);
    }, [name]);
    return name ? rect : null;
}

export function InteractiveTour({ modules, canAct = true, isCompanyAdmin = false }: { modules?: ModuleState | null; canAct?: boolean; isCompanyAdmin?: boolean }) {
    const pathname = usePathname();
    const [open, setOpen] = useState(false);
    const [team, setTeam] = useState<Guide[] | null>(null);

    const loadTeam = useCallback(async () => {
        const data = await fetch("/api/agents", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).catch(() => null) as { agents?: AgentRow[] } | null;
        // The lead is the one setup hired first.
        const rows = (data?.agents ?? []).filter((a) => a.use !== "metadata").sort((a, b) => Number(/^boss\b/i.test(b.role ?? "")) - Number(/^boss\b/i.test(a.role ?? "")) || (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
        return rows.map((a) => ({ id: a.id, name: a.name, avatarUrl: a.avatarUrl ?? null, avatarAppearance: a.avatarAppearance }));
    }, []);

    // First time: where setup leaves people, Home or a chat, and never over setup itself.
    const startsHere = pathname === "/" || pathname === "/messages";
    useEffect(() => {
        if (!startsHere || open) return;
        if (TOUR_SEEN_KEYS.some((key) => window.localStorage.getItem(key) === "done")) return;
        let stopped = false;
        const id = window.setInterval(() => {
            if (document.querySelector("[data-setup-wizard]") || document.querySelector("[role=dialog][data-state=open]")) return;
            window.clearInterval(id);
            void loadTeam().then((rows) => {
                // Without agents there is nobody to show you around yet; setup comes first.
                if (stopped || rows.length === 0) return;
                setTeam(rows);
                setOpen(true);
            });
        }, 700);
        return () => { stopped = true; window.clearInterval(id); };
    }, [startsHere, open, loadTeam]);

    useEffect(() => {
        const start = () => { void loadTeam().then((rows) => { setTeam(rows); setOpen(true); }); };
        window.addEventListener(TOUR_START_EVENT, start);
        return () => window.removeEventListener(TOUR_START_EVENT, start);
    }, [loadTeam]);

    const close = useCallback(() => {
        try { window.localStorage.setItem(TOUR_DONE_KEY, "done"); } catch { /* private mode */ }
        setOpen(false);
    }, []);

    if (!open || !team) return null;
    return createPortal(<Tour team={team} modules={modules} canAct={canAct} isCompanyAdmin={isCompanyAdmin} pathname={pathname} onClose={close} />, document.body);
}

function Tour({ team, modules, canAct, isCompanyAdmin, pathname, onClose }: { team: Guide[]; modules?: ModuleState | null; canAct: boolean; isCompanyAdmin: boolean; pathname: string; onClose: () => void }) {
    const t = useTranslations("onboarding.interactiveTour");
    const tNav = useTranslations("nav");
    const router = useRouter();
    const { data: session } = useSession();
    const lead = team[0] ?? null;
    const leadName = lead?.name ?? t("fallbackGuide");
    const firstName = (session?.user?.name ?? "").trim().split(/\s+/)[0] ?? "";
    const stops = useMemo(() => tourStops({ modules, leadId: lead?.id ?? null, canAct }), [modules, lead?.id, canAct]);
    const [phase, setPhase] = useState<Phase>("welcome");
    const [index, setIndex] = useState(0);
    const [said, setSaid] = useState(false);
    const [practice, setPractice] = useState<"approved" | "declined" | null>(null);
    const stop = phase === "stop" ? stops[index] : null;
    const there = stop ? pathname === stop.href.split("?")[0] : false;

    const target = !stop ? null : !there ? `nav-${stop.nav}` : stop.id === "hello" && said ? "conversation" : stop.target;
    const rect = useTargetRect(target);

    const openStop = useCallback((href: string) => {
        // Messages keeps its open chat when only the address changes, so ask it directly too.
        if (href.startsWith("/messages")) window.dispatchEvent(new CustomEvent(OPEN_CHAT_EVENT, { detail: { href } }));
        router.push(href);
    }, [router]);

    // Opening the highlighted menu entry goes to the stop (the lead's chat, not just Messages).
    useEffect(() => {
        if (!stop || there) return;
        const onClick = (event: MouseEvent) => {
            if (!(event.target as Element | null)?.closest?.(`[data-tour="nav-${stop.nav}"]`)) return;
            event.preventDefault();
            event.stopPropagation();
            openStop(stop.href);
        };
        document.addEventListener("click", onClick, true);
        return () => document.removeEventListener("click", onClick, true);
    }, [stop, there, openStop]);

    // The first stop is a chat with the lead: when Messages shows another one, switch to it.
    const helloHere = stop?.id === "hello" && there;
    useEffect(() => {
        if (helloHere && stop) window.dispatchEvent(new CustomEvent(OPEN_CHAT_EVENT, { detail: { href: stop.href } }));
    }, [helloHere, stop]);
    useEffect(() => {
        if (!helloHere) return;
        const sent = () => setSaid(true);
        window.addEventListener(CHAT_SENT_EVENT, sent);
        return () => window.removeEventListener(CHAT_SENT_EVENT, sent);
    }, [helloHere]);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) onClose(); };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [onClose]);

    const next = () => {
        if (phase === "welcome") { if (stops.length) { setIndex(0); setPhase("stop"); } else setPhase("finish"); return; }
        if (stop && !there) { openStop(stop.href); return; }
        if (index < stops.length - 1) setIndex(index + 1);
        else setPhase("finish");
    };
    const back = () => {
        if (phase === "finish") { setPhase("stop"); return; }
        if (index === 0) setPhase("welcome");
        else { openStop(stops[index - 1].href); setIndex(index - 1); }
    };

    if (phase !== "stop" || !stop) {
        return (
            <Center label={phase === "welcome" ? t("welcome.title", { name: firstName || "none", lead: leadName }) : t("finish.title")} onClose={onClose}>
                {phase === "welcome"
                    ? <Welcome team={team} leadName={leadName} firstName={firstName} hasLead={lead !== null} onStart={next} onLater={onClose} />
                    : <Finish team={team} canAct={canAct} isCompanyAdmin={isCompanyAdmin} modules={modules} onClose={onClose} />}
            </Center>
        );
    }

    const nav = tNav(stop.nav);
    return (
        <>
            <Spotlight rect={rect} />
            <Card rect={rect} stepKey={`${stop.id}-${there}-${said}-${practice}`} label={there ? t(`stops.${stop.id}.title`) : t("goTo", { place: nav })}>
                <div className="flex items-start gap-3 px-5 pt-5">
                    {lead ? <CharacterAvatar agentId={lead.id} avatarUrl={lead.avatarUrl} avatarAppearance={lead.avatarAppearance} name="" decorative status="idle" size={44} /> : null}
                    <div className="min-w-0 flex-1">
                        <p className="text-xs text-muted-foreground">{leadName}</p>
                        <h2 className="text-base font-semibold leading-6 text-foreground">{there ? (stop.id === "hello" && said ? t("stops.hello.sentTitle") : t(`stops.${stop.id}.title`)) : t("goTo", { place: nav })}</h2>
                    </div>
                    <button type="button" onClick={onClose} aria-label={t("close")} className="-mr-2 -mt-2 grid h-11 w-11 shrink-0 place-items-center rounded-xl text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"><IconX className="h-4 w-4" aria-hidden /></button>
                </div>
                <div className="px-5 pb-4 pt-3 text-sm leading-6 text-muted-foreground">
                    <p>{there ? (stop.id === "hello" && said ? t("stops.hello.sentBody") : t(`stops.${stop.id}.body`)) : t(`stops.${stop.id}.go`)}</p>
                    {there && stop.id === "hello" && !said && lead && (
                        <div className="mt-3 flex flex-wrap gap-2">
                            {(["opener1", "opener2"] as const).map((key) => (
                                <button key={key} type="button" onClick={() => window.dispatchEvent(new CustomEvent(CHAT_DRAFT_EVENT, { detail: { agentId: lead.id, text: t(`stops.hello.${key}`) } }))}
                                    className="min-h-11 rounded-2xl border border-cyan-400/40 bg-cyan-400/[0.08] px-3.5 py-2 text-left text-sm leading-5 text-foreground transition-[background-color,scale] duration-100 hover:bg-cyan-400/[0.14] active:scale-[0.97]">{t(`stops.hello.${key}`)}</button>
                            ))}
                        </div>
                    )}
                    {there && stop.id === "inbox" && <PracticeApproval value={practice} onDecide={setPractice} />}
                </div>
                <footer className="flex items-center gap-2 border-t border-border px-5 py-3">
                    <Dots count={stops.length} index={index} label={t("progress", { step: index + 1, total: stops.length })} />
                    <Button type="button" variant="ghost" size="icon" className="ml-auto h-11 w-11" onClick={back} aria-label={t("back")}><IconArrowLeft className="h-4 w-4" aria-hidden /></Button>
                    <Button type="button" className="min-h-11" onClick={next} variant={there && ((stop.id === "hello" && !said) || (stop.id === "inbox" && !practice)) ? "outline" : "default"}>
                        {!there ? t("takeMe") : (stop.id === "hello" && !said) || (stop.id === "inbox" && !practice) ? t("skipStep") : t("next")}<IconArrowRight className="h-4 w-4" aria-hidden />
                    </Button>
                </footer>
            </Card>
        </>
    );
}

function Dots({ count, index, label }: { count: number; index: number; label: string }) {
    return (
        <span className="flex items-center gap-1.5" role="img" aria-label={label}>
            {Array.from({ length: count }, (_, i) => <span key={i} className={cn("h-1.5 rounded-full transition-[width,background-color] duration-(--duration-spring-snappy) ease-(--ease-spring-snappy)", i === index ? "w-5 bg-primary" : i < index ? "w-1.5 bg-primary/50" : "w-1.5 bg-muted-foreground/30")} />)}
        </span>
    );
}

/** The dimmed page with a window on what the tour talks about. What is inside the window stays usable; the rest waits. */
function Spotlight({ rect }: { rect: Rect | null }) {
    if (!rect) return <div aria-hidden className="ec-tour-scrim fixed inset-0 z-[120]" />;
    const right = rect.x + rect.width;
    const bottom = rect.y + rect.height;
    return (
        <>
            <div aria-hidden className="fixed inset-x-0 top-0 z-[120]" style={{ height: rect.y }} />
            <div aria-hidden className="fixed inset-x-0 bottom-0 z-[120]" style={{ top: bottom }} />
            <div aria-hidden className="fixed left-0 z-[120]" style={{ top: rect.y, height: rect.height, width: rect.x }} />
            <div aria-hidden className="fixed right-0 z-[120]" style={{ top: rect.y, height: rect.height, left: right }} />
            <motion.div aria-hidden data-tour-spotlight className="ec-tour-ring pointer-events-none fixed left-0 top-0 z-[120] rounded-2xl"
                initial={false} animate={{ x: rect.x, y: rect.y, width: rect.width, height: rect.height }} transition={{ type: "spring", stiffness: 260, damping: 32 }} />
        </>
    );
}

/** The lead's note, next to the window. It glides from stop to stop. */
function Card({ rect, stepKey, label, children }: { rect: Rect | null; stepKey: string; label: string; children: ReactNode }) {
    const ref = useRef<HTMLDivElement>(null);
    const [at, setAt] = useState<{ x: number; y: number } | null>(null);
    useLayoutEffect(() => {
        const place = () => {
            const el = ref.current;
            if (el) setAt(placeTourCard(rect, { width: el.offsetWidth, height: el.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }));
        };
        place();
        window.addEventListener("resize", place);
        return () => window.removeEventListener("resize", place);
    }, [rect, stepKey]);
    useEffect(() => { ref.current?.focus({ preventScroll: true }); }, [stepKey]);
    return (
        <motion.div ref={ref} role="dialog" aria-label={label} tabIndex={-1} data-tour-card
            className="fixed left-0 top-0 z-[121] w-[min(23.5rem,calc(100vw-1.5rem))] rounded-2xl border border-border bg-popover text-popover-foreground shadow-(--shadow-pop) outline-none"
            initial={false} animate={at ? { x: at.x, y: at.y, opacity: 1 } : { opacity: 0 }} transition={{ type: "spring", stiffness: 260, damping: 32, opacity: { duration: 0.16 } }}>
            <div key={stepKey} className="ec-appear">{children}</div>
        </motion.div>
    );
}

function Center({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => { ref.current?.focus({ preventScroll: true }); }, []);
    return (
        <div className="ec-tour-scrim ec-skeleton-in fixed inset-0 z-[120] flex items-center justify-center overflow-y-auto p-4" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
            <div ref={ref} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} data-tour-card className="ec-materialize relative my-auto w-full max-w-lg overflow-hidden rounded-3xl border border-border bg-popover text-popover-foreground shadow-(--shadow-pop) outline-none">
                {children}
            </div>
        </div>
    );
}

function TeamPortrait({ team, happy = false }: { team: Guide[]; happy?: boolean }) {
    const shown = team.slice(0, 5);
    // The lead stands in the middle, larger.
    const order = shown.length > 2 ? [...shown.slice(1, Math.ceil(shown.length / 2)), shown[0], ...shown.slice(Math.ceil(shown.length / 2))] : shown;
    return (
        <div className="ec-dawn force-dark relative isolate overflow-hidden px-6 pb-7 pt-10" style={{ "--ec-light": 1 } as React.CSSProperties} aria-hidden>
            <div className="ec-dawn-glow" />
            <div className="ec-dawn-sun" />
            <div className="relative flex items-end justify-center -space-x-2">
                {order.map((agent, i) => (
                    <span key={agent.id} className={cn("ec-crew", agent.id === shown[0].id && "z-10")} style={{ "--ec-crew": i } as React.CSSProperties}>
                        <span className={cn("inline-flex", happy && "ec-breathe")}><CharacterAvatar agentId={agent.id} avatarUrl={agent.avatarUrl} avatarAppearance={agent.avatarAppearance} name="" decorative status="idle" size={agent.id === shown[0].id ? 104 : 72} /></span>
                    </span>
                ))}
            </div>
        </div>
    );
}

function Welcome({ team, leadName, firstName, hasLead, onStart, onLater }: { team: Guide[]; leadName: string; firstName: string; hasLead: boolean; onStart: () => void; onLater: () => void }) {
    const t = useTranslations("onboarding.interactiveTour");
    return (
        <>
            {hasLead && <TeamPortrait team={team} />}
            <div className="px-6 pb-6 pt-6 text-center sm:px-10 sm:pb-8">
                <h2 className="text-balance text-2xl font-semibold tracking-tight text-foreground">{t("welcome.title", { name: firstName || "none", lead: leadName })}</h2>
                <p className="mx-auto mt-3 max-w-sm text-pretty text-[15px] leading-7 text-muted-foreground">{t("welcome.body")}</p>
                <div className="mt-6 flex flex-col items-center gap-1">
                    <Button type="button" size="lg" className="min-h-12 w-full max-w-xs text-[15px]" onClick={onStart}>{t("welcome.start")}<IconArrowRight className="h-4 w-4" aria-hidden /></Button>
                    <Button type="button" variant="ghost" className="min-h-11 text-muted-foreground" onClick={onLater}>{t("welcome.later")}</Button>
                </div>
                <p className="mt-2 text-xs leading-5 text-muted-foreground">{t("welcome.again")}</p>
            </div>
        </>
    );
}

function Finish({ team, canAct, isCompanyAdmin, modules, onClose }: { team: Guide[]; canAct: boolean; isCompanyAdmin: boolean; modules?: ModuleState | null; onClose: () => void }) {
    const t = useTranslations("onboarding.interactiveTour.finish");
    const ideas = [
        ...(canAct ? [{ id: "task" as const, href: "/projects?new=task", icon: IconPlus }] : []),
        ...(pathEnabled("/collections", modules) ? [{ id: "collections" as const, href: "/collections", icon: IconDatabase }] : []),
        ...(isCompanyAdmin ? [{ id: "people" as const, href: "/people", icon: IconUserPlus }] : []),
    ];
    return (
        <>
            {team.length > 0 && <TeamPortrait team={team} happy />}
            <div className="px-6 pb-6 pt-6 sm:px-10 sm:pb-8">
                <h2 className="text-balance text-center text-2xl font-semibold tracking-tight text-foreground">{t("title")}</h2>
                <p className="mx-auto mt-3 max-w-sm text-pretty text-center text-[15px] leading-7 text-muted-foreground">{t("body")}</p>
                <ul className="mt-5 divide-y divide-border overflow-hidden rounded-2xl border border-border">
                    {ideas.map(({ id, href, icon: Icon }) => (
                        <li key={id}>
                            <Link href={href} onClick={onClose} className="group flex min-h-14 items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-muted/50">
                                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary"><Icon className="h-4 w-4" aria-hidden /></span>
                                <span className="min-w-0 flex-1"><span className="block text-sm font-medium text-foreground">{t(`${id}.title`)}</span><span className="block text-xs leading-5 text-muted-foreground">{t(`${id}.body`)}</span></span>
                                <IconArrowRight className="h-4 w-4 shrink-0 text-muted-foreground group-hover:text-foreground" aria-hidden />
                            </Link>
                        </li>
                    ))}
                </ul>
                <Button type="button" size="lg" className="mt-5 min-h-12 w-full" onClick={onClose}>{t("done")}</Button>
            </div>
        </>
    );
}

/** A request like the ones agents send, to try the decision once. Nothing is stored or sent. */
function PracticeApproval({ value, onDecide }: { value: "approved" | "declined" | null; onDecide: (value: "approved" | "declined") => void }) {
    const t = useTranslations("onboarding.interactiveTour.practice");
    return (
        <div className="mt-3 rounded-xl border border-border bg-muted/40 p-3.5">
            <p className="text-[11px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-300">{t("label")}</p>
            <p className="mt-1 text-sm font-medium leading-5 text-foreground">{t("request")}</p>
            {value ? (
                <p role="status" className="ec-appear mt-3 flex items-start gap-2 text-sm leading-5 text-foreground"><IconCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />{t(value)}</p>
            ) : (
                <div className="mt-3 flex gap-2">
                    <Button type="button" className="min-h-11 flex-1" onClick={() => onDecide("approved")}>{t("approve")}</Button>
                    <Button type="button" variant="outline" className="min-h-11 flex-1" onClick={() => onDecide("declined")}>{t("decline")}</Button>
                </div>
            )}
        </div>
    );
}
