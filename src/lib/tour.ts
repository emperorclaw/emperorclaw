import { pathEnabled, type ModuleState } from "@/lib/modules";
import type { NavId } from "@/lib/navigation";

/**
 * The guided tour (components/interactive-tour.tsx): which stops it makes and
 * how pages talk to it. A page marks what a stop points at with
 * `data-tour="<target>"`; the menus mark their links with `data-tour="nav-<id>"`.
 */

export const TOUR_DONE_KEY = "emperor:interactive-tour:v3";
/** Finishing or closing the earlier tour counts: nobody is shown it twice unasked. */
export const TOUR_SEEN_KEYS = [TOUR_DONE_KEY, "emperor:interactive-tour:v2"] as const;

/** Ask for the tour from anywhere ("Take the tour" in the account menu). */
export const TOUR_START_EVENT = "emperor:start-tour";
/** A chat message was sent by the person (agent-direct-chat.tsx). */
export const CHAT_SENT_EVENT = "emperor:chat-sent";
/** Put words in the open chat's box, never sending them: detail { agentId, text }. */
export const CHAT_DRAFT_EVENT = "emperor:chat-draft";
/** Open a `/messages?…` address in the Messages page that is already on screen: detail { href }. */
export const OPEN_CHAT_EVENT = "emperor:open-chat";

export type TourStopId = "hello" | "team" | "tasks" | "inbox" | "knowledge";
export type TourStop = { id: TourStopId; nav: NavId; href: string; target: string };

const STOPS: readonly TourStop[] = [
    { id: "hello", nav: "messages", href: "/messages", target: "composer" },
    { id: "team", nav: "home", href: "/", target: "team" },
    { id: "tasks", nav: "projects", href: "/projects", target: "new-task" },
    { id: "inbox", nav: "inbox", href: "/inbox", target: "inbox" },
    { id: "knowledge", nav: "knowledge", href: "/resources", target: "knowledge" },
];

/** The stops for this company and person: no module that is off, no "say hello" without someone to greet or the right to write. */
export function tourStops({ modules, leadId, canAct }: { modules?: ModuleState | null; leadId: string | null; canAct: boolean }): TourStop[] {
    return STOPS.filter((stop) => pathEnabled(stop.href, modules) && (stop.id !== "hello" || (canAct && leadId !== null)))
        .map((stop) => (stop.id === "hello" ? { ...stop, href: `/messages?agent=${leadId}` } : stop));
}

export type Rect = { x: number; y: number; width: number; height: number };

/**
 * Where the card goes: beside what it talks about, where there is room, else
 * over its lower part; always fully on screen. Phones get the half of the
 * screen the target is not in.
 */
export function placeTourCard(target: Rect | null, card: { width: number; height: number }, view: { width: number; height: number }, gap = 16): { x: number; y: number } {
    const margin = view.width < 640 ? 12 : 20;
    const clampX = (x: number) => Math.max(margin, Math.min(x, view.width - card.width - margin));
    const clampY = (y: number) => Math.max(margin, Math.min(y, view.height - card.height - margin));
    if (!target) return { x: clampX((view.width - card.width) / 2), y: clampY((view.height - card.height) / 2) };
    const right = view.width - (target.x + target.width);
    const below = view.height - (target.y + target.height);
    const midX = clampX(target.x + target.width / 2 - card.width / 2);
    const midY = clampY(target.y + target.height / 2 - card.height / 2);
    if (right >= card.width + gap + margin) return { x: target.x + target.width + gap, y: midY };
    if (below >= card.height + gap + margin) return { x: midX, y: target.y + target.height + gap };
    if (target.y >= card.height + gap + margin) return { x: midX, y: target.y - card.height - gap };
    if (target.x >= card.width + gap + margin) return { x: target.x - card.width - gap, y: midY };
    return { x: midX, y: clampY(target.y + target.height - card.height - gap) };
}
