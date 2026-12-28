"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useSession } from "next-auth/react";
import { useTranslations } from "next-intl";
import { createPortal } from "react-dom";
import { LayoutGroup, motion } from "framer-motion";
import { Collapse, PopPresence } from "@/components/ui/motion";
import {
    IconBook, IconBox, IconBuildingStore, IconChevronDown, IconDatabase, IconCoin, IconDeviceSdCard, IconFileText, IconFolder, IconGitBranch, IconHierarchy2, IconHistory, IconHome, IconInbox, IconKey,
    IconLayoutDashboard, IconLayoutSidebarLeftCollapse, IconLayoutSidebarLeftExpand, IconLogout, IconMap2, IconMenu2, IconMessage, IconPlus, IconRobot, IconSearch, IconServerCog, IconTimeline, IconUser, IconUsers, IconStack2,
} from "@tabler/icons-react";
import { ThemeToggle } from "./theme-toggle";
import { NotificationBell } from "./notification-bell";
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { CustomLogo } from "./custom-logo";
import { useNavBadges } from "./use-nav-badges";
import { openCommandPalette } from "./command-palette";
import { signOut } from "next-auth/react";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogTrigger, DialogClose } from "@/components/ui/dialog";
import type { ModuleState } from "@/lib/modules";
import { TOUR_START_EVENT } from "@/lib/tour";
import type { AreaNavType } from "@/lib/area-links";
import { MENU_FLAT_MAX, type CollectionLink } from "@/lib/collection-groups";
import { useGroupLabel } from "@/components/collections/use-group-label";
import { activeNavHref, pathMatches, NAV_SECTIONS_STORAGE_KEY, navLabel, navSections, readCollapsedSections, type NavBadgeKey, type NavId, type NavItem, type NavSection } from "@/lib/navigation";

function cn(...inputs: ClassValue[]) {
    return twMerge(clsx(inputs));
}

/** Once the menu has closed and given focus back. */
const startTour = () => { window.setTimeout(() => window.dispatchEvent(new Event(TOUR_START_EVENT)), 120); };

const SIDEBAR_COLLAPSE_KEY = "emperor-sidebar-collapsed";

const UTILITY_BUTTON = "flex h-6 w-6 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The neutral fill behind the active nav item: one shared surface that glides between items. */
const GLIDE_FILL = "bg-black/[0.06] dark:bg-white/[0.11]";

/** The same pill while it rests on a hovered (not active) item: a lighter touch than the active fill. */
const GLIDE_HOVER_FILL = "bg-black/[0.04] dark:bg-white/[0.07]";

const NAV_ICONS: Record<NavId, typeof IconFolder> = {
    home: IconHome,
    inbox: IconInbox,
    messages: IconMessage,
    projects: IconFolder,
    timeline: IconTimeline,
    views: IconLayoutDashboard,
    automations: IconGitBranch,
    files: IconDeviceSdCard,
    customers: IconBuildingStore,
    products: IconBox,
    collections: IconDatabase,
    knowledge: IconFileText,
    agents: IconRobot,
    org: IconHierarchy2,
    people: IconUsers,
    costs: IconCoin,
    activity: IconHistory,
    ops: IconServerCog,
    settings: IconKey,
};

type Badges = ReturnType<typeof useNavBadges>;
type SidebarT = ReturnType<typeof useTranslations<"shell.sidebar">>;

/** The badge one nav item shows: live work in cyan, inbox amber (red when something failed), unread messages. */
function badgeFor(key: NavBadgeKey | undefined, badges: Badges, t: SidebarT): { text: string; tone: "live" | "warn" | "fail" | "unread"; label: string } | null {
    const cap = (n: number) => (n > 99 ? "99+" : String(n));
    if (key === "live" && badges.workingNow > 0) return { text: t("badgeWorking", { count: badges.workingNow }), tone: "live", label: t("badgeWorkingLabel", { count: badges.workingNow }) };
    if (key === "inbox" && badges.inbox > 0) return { text: cap(badges.inbox), tone: badges.inboxHasFailures ? "fail" : "warn", label: t("badgeInboxLabel", { count: badges.inbox, failed: badges.inboxHasFailures ? "yes" : "no" }) };
    if (key === "messages" && badges.unreadMessages > 0) return { text: cap(badges.unreadMessages), tone: "unread", label: t("badgeMessagesLabel", { count: badges.unreadMessages }) };
    return null;
}

const BADGE_TONE = {
    live: "bg-cyan-400/10 text-cyan-700 ring-1 ring-inset ring-cyan-400/30 dark:text-cyan-200",
    warn: "bg-amber-400/15 text-amber-700 ring-1 ring-inset ring-amber-400/35 dark:text-amber-200",
    fail: "bg-rose-500 text-white",
    unread: "bg-primary/15 text-primary ring-1 ring-inset ring-primary/30",
} as const;

const DOT_TONE = { live: "bg-cyan-400", warn: "bg-amber-400", fail: "bg-rose-500", unread: "bg-primary" } as const;

function NavBadge({ badge }: { badge: NonNullable<ReturnType<typeof badgeFor>> }) {
    return (
        <span aria-label={badge.label} className={cn("inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none tabular-nums", BADGE_TONE[badge.tone])}>
            {badge.tone === "live" && (
                <span aria-hidden className="relative flex h-1.5 w-1.5">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-cyan-400 opacity-60 motion-reduce:animate-none" />
                    <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-cyan-400" />
                </span>
            )}
            {badge.text}
        </span>
    );
}

export function AppSidebar({ isPlatformAdmin = false, isCompanyAdmin = false, canAct = true, appVersion, modules, areaTypes, collections }: { isPlatformAdmin?: boolean; isCompanyAdmin?: boolean; canAct?: boolean; appVersion?: string; modules?: ModuleState | null; areaTypes?: readonly AreaNavType[]; collections?: readonly CollectionLink[] }) {
    const t = useTranslations("shell.sidebar");
    const tAccount = useTranslations("account");
    const tNav = useTranslations("nav");
    const tSections = useTranslations("navSections");
    const groupLabel = useGroupLabel();
    const pathname = usePathname();
    const { data: session, update: updateSession } = useSession();
    useEffect(() => {
        const refresh = () => { void updateSession(); };
        window.addEventListener("account-profile-updated", refresh);
        return () => window.removeEventListener("account-profile-updated", refresh);
    }, [updateSession]);
    const [collapsed, setCollapsed] = useState(false);
    const [folded, setFolded] = useState<Record<string, boolean>>({});
    const [modKey, setModKey] = useState("Ctrl");
    const badges = useNavBadges();
    const [hoveredNav, setHoveredNav] = useState<string | null>(null);
    const [tooltipPos, setTooltipPos] = useState<{ top: number; left: number } | null>(null);
    // The nav item under the pointer (or keyboard focus); the glide pill follows it and settles back on the active item.
    const [glideId, setGlideId] = useState<NavItem["id"] | null>(null);

    useEffect(() => {
        // Deliberately deferred to an effect: localStorage isn't available
        // during SSR, so reading it in the initial render would mismatch
        // between server and client hydration output.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        if (localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === "1") setCollapsed(true);
        setFolded(readCollapsedSections(localStorage.getItem(NAV_SECTIONS_STORAGE_KEY)));
        if (/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)) setModKey("⌘");
    }, []);

    // On a short window the current page's link can sit below the fold: bring it into view.
    const navRef = useRef<HTMLElement>(null);
    useEffect(() => {
        navRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
    }, [pathname, collapsed, folded]);

    function toggleCollapsed() {
        setCollapsed((current) => {
            const next = !current;
            localStorage.setItem(SIDEBAR_COLLAPSE_KEY, next ? "1" : "0");
            return next;
        });
    }

    // Persist last known user identity across SPA navigations to prevent
    // the sidebar flashing "U User" while the session rehydrates.
    // (Previous-value-in-state pattern: updated during render, no ref reads.)
    const [lastUser, setLastUser] = useState<{ email: string; name: string }>({ email: "", name: "" });
    if (session?.user?.email && (session.user.email !== lastUser.email || (session.user.name || "") !== lastUser.name)) {
        setLastUser({ email: session.user.email, name: session.user.name || "" });
    }
    const userEmail = session?.user?.email || lastUser.email || "";
    const userName = session?.user?.name || lastUser.name || userEmail.split("@")[0] || "User";
    const userInitial = (userName[0] || "U").toUpperCase();

    // docs/roadmap/product-decisions.md section 3: the attention cluster
    // first, then Work, Clients & knowledge, Team, a collapsed Admin, Settings.
    const sections = navSections({ isCompanyAdmin, isPlatformAdmin, modules, areaTypes, collections });
    const topItems = sections.flatMap((section) => section.items);
    // A submenu is open on its own pages until folded, and anywhere once opened with its arrow.
    const submenuOpen = (item: NavItem) => Boolean(item.children?.length) && !(folded[`menu:${item.id}`] ?? !pathMatches(pathname, item.href));
    // The open submenu's rows can be the active one; closed (or on the icon rail), its parent is.
    const allItems = topItems.flatMap((item) => [item, ...(!collapsed && submenuOpen(item) ? item.children!.flatMap((g) => g.items) : [])]);
    const activeHref = activeNavHref(pathname, allItems);
    const glideTarget = glideId ?? allItems.find((item) => item.href === activeHref)?.id ?? null;
    const isFolded = (id: string, defaultCollapsed = false) => {
        // The section holding the current page always shows it.
        const section = sections.find((s) => s.id === id);
        if (section?.items.some((item) => item.href === activeHref || item.children?.some((g) => g.items.some((c) => c.href === activeHref)))) return false;
        return folded[id] ?? defaultCollapsed;
    };
    const setSubmenu = (item: NavItem, open: boolean | null) => {
        setFolded((current) => {
            const next = { ...current };
            if (open === null) delete next[`menu:${item.id}`]; else next[`menu:${item.id}`] = !open;
            try { localStorage.setItem(NAV_SECTIONS_STORAGE_KEY, JSON.stringify(next)); } catch { /* private mode: session only */ }
            return next;
        });
    };
    const toggleSection = (id: string, defaultCollapsed = false) => {
        setFolded((current) => {
            const next = { ...current, [id]: !(current[id] ?? defaultCollapsed) };
            try { localStorage.setItem(NAV_SECTIONS_STORAGE_KEY, JSON.stringify(next)); } catch { /* private mode: session only */ }
            return next;
        });
    };

    /** A short submenu is a plain list; a longer one gets a heading per group. */
    const submenuGroups = (item: NavItem) => {
        const groups = item.children ?? [];
        const flat = groups.length < 2 || groups.reduce((n, g) => n + g.items.length, 0) <= MENU_FLAT_MAX;
        return groups.map((g) => ({ ...g, heading: flat ? null : groupLabel(g.group) }));
    };

    const sectionTitle = (id: NavSection["id"]) => (id === "attention" || id === "system" ? "" : tSections(id));

    const renderLink = (link: NavItem, sub = false) => {
        const hasMenu = !collapsed && Boolean(link.children?.length);
        const Icon = NAV_ICONS[link.id as NavId] ?? IconStack2;
        const isActive = activeHref === link.href;
        const badge = badgeFor(link.badge, badges, t);
        const name = navLabel(link, tNav);
        return (
            <Link
                key={link.id}
                href={link.href}
                data-tour={`nav-${link.id}`}
                aria-current={isActive ? "page" : undefined}
                onClick={hasMenu && folded[`menu:${link.id}`] ? () => setSubmenu(link, null) : undefined}
                onMouseEnter={(e) => {
                    setGlideId(link.id);
                    if (!collapsed) return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    setTooltipPos({ top: rect.top + rect.height / 2, left: rect.right + 12 });
                    setHoveredNav(badge ? t("tooltipWithBadge", { name, badge: badge.text }) : name);
                }}
                onMouseLeave={() => { setHoveredNav(null); setTooltipPos(null); }}
                onFocus={() => setGlideId(link.id)}
                onBlur={() => setGlideId(null)}
                className={cn(
                    "relative isolate flex items-center rounded-lg px-2.5 py-1.5 text-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    collapsed ? "justify-center gap-0" : "gap-3",
                    hasMenu && "pr-9",
                    sub && "py-1 text-[13px]",
                    isActive ? "font-semibold text-foreground" : "font-medium text-muted-foreground hover:text-foreground"
                )}
            >
                {glideTarget === link.id && (
                    <motion.span layoutId="sidebar-glide" aria-hidden className={cn("absolute inset-0 -z-10", isActive ? GLIDE_FILL : GLIDE_HOVER_FILL)} style={{ borderRadius: 8 }} />
                )}
                {!sub && <span className="relative shrink-0">
                    <Icon className={cn("h-4 w-4", isActive ? "text-primary" : "text-muted-foreground")} />
                    <PopPresence show={!!badge && collapsed} className={cn("absolute -right-1.5 -top-1.5 h-2 w-2 rounded-full ring-2 ring-sidebar", badge && DOT_TONE[badge.tone])}>{null}</PopPresence>
                </span>}
                <span className={cn("hidden min-w-0 flex-1 truncate", collapsed ? "" : "md:inline")}>{name}</span>
                <PopPresence show={!!badge && !collapsed} className="hidden md:inline-flex">{badge && <NavBadge badge={badge} />}</PopPresence>
                {badge && collapsed && <span className="sr-only">{badge.label}</span>}
            </Link>
        );
    };

    const renderItem = (link: NavItem) => {
        if (collapsed || !link.children?.length) return renderLink(link);
        const open = submenuOpen(link);
        const name = navLabel(link, tNav);
        const menuId = `nav-menu-${link.id}`;
        return (
            <div key={link.id}>
                <div className="relative">
                    {renderLink(link)}
                    <button type="button" onClick={() => setSubmenu(link, !open)} aria-expanded={open} aria-controls={menuId} aria-label={open ? t("closeSubmenu", { name }) : t("openSubmenu", { name })}
                        className="absolute inset-y-0 right-1 my-auto flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                        <IconChevronDown className={cn("size-3.5 transition-transform motion-reduce:transition-none", !open && "-rotate-90")} aria-hidden />
                    </button>
                </div>
                <Collapse open={open} snappy>
                    <div id={menuId} className="mb-1 ml-[1.1rem] mt-0.5 border-l border-border pl-2">
                        {submenuGroups(link).map(({ group, items, heading }) => (
                            <div key={group} role="group" aria-label={heading ?? name} className="pb-1 last:pb-0">
                                {heading && <p aria-hidden className="truncate px-2.5 pb-0.5 pt-1 text-[11px] text-muted-foreground/80">{heading}</p>}
                                {items.map((item) => renderLink(item, true))}
                            </div>
                        ))}
                    </div>
                </Collapse>
            </div>
        );
    };

    return (
        <>
        <header className="ec-material relative z-30 flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2 md:hidden" style={{ paddingTop: "max(0.5rem, env(safe-area-inset-top))" }}>
            <Link href="/" lang="en" className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-sm font-semibold"><CustomLogo className="h-7 w-7 shrink-0" /><span className="truncate">EmperorClaw</span></Link>
            <div className="flex shrink-0 items-center gap-2">
                <button type="button" onClick={openCommandPalette} aria-label={t("searchAndJump")} className="flex min-h-11 min-w-11 items-center justify-center rounded-xl border border-border text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><IconSearch className="h-5 w-5" /></button>
                <DropdownMenu>
                    <DropdownMenuTrigger asChild><button aria-label={tAccount("accountMenu")} className="grid min-h-11 min-w-11 place-items-center rounded-full border border-border bg-muted font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{userInitial}</button></DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                        <DropdownMenuItem asChild className="min-h-11"><Link href="/settings?tab=profile"><IconUser aria-hidden />{tAccount("profileSettings")}</Link></DropdownMenuItem>
                        <DropdownMenuItem onSelect={startTour} className="min-h-11"><IconMap2 aria-hidden />{t("takeTour")}</DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onSelect={() => void signOut({ callbackUrl: "/login" })} className="min-h-11"><IconLogout aria-hidden />{t("logout")}</DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
                <Dialog>
                    <DialogTrigger asChild>
                        <button aria-label={t("openNavigation")} className="flex min-h-11 min-w-11 items-center justify-center rounded-xl border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><IconMenu2 className="h-5 w-5" /></button>
                    </DialogTrigger>
                    <DialogContent className="ec-corner top-[calc(max(0.5rem,env(safe-area-inset-top))+3.25rem)] right-3 left-auto w-[min(22rem,calc(100%-1.5rem))] max-h-[calc(100dvh-5rem)] origin-top-right translate-x-0 translate-y-0 overflow-y-auto border-border bg-popover text-foreground dark:bg-zinc-950/95">
                        <DialogTitle className="text-foreground">{t("navigation")}</DialogTitle>
                        <DialogDescription className="sr-only">{t("navigationDescription")}</DialogDescription>
                        <nav aria-label={t("mobileNavigation")} className="space-y-3">
                            {sections.map((section) => <div key={section.id}>
                                {section.title && <p className="mb-1 px-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground">{sectionTitle(section.id)}</p>}
                                {section.items.map((link) => {
                                    const Icon = NAV_ICONS[link.id as NavId] ?? IconStack2;
                                    const badge = badgeFor(link.badge, badges, t);
                                    const isActive = activeHref === link.href;
                                    const name = navLabel(link, tNav);
                                    const open = submenuOpen(link);
                                    const row = (
                                        <DialogClose asChild key={link.id}>
                                            <Link href={link.href} aria-current={isActive ? "page" : undefined} className={cn("flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-lg px-3 text-sm text-foreground", isActive && cn(GLIDE_FILL, "font-semibold"))}>
                                                <Icon className={cn("h-5 w-5 shrink-0", isActive ? "text-primary" : "text-muted-foreground")} /><span className="flex-1">{name}</span>
                                                {badge && <NavBadge badge={badge} />}
                                            </Link>
                                        </DialogClose>
                                    );
                                    if (!link.children?.length) return row;
                                    return (
                                        <div key={link.id}>
                                            <div className="flex items-center gap-1">
                                                {row}
                                                <button type="button" onClick={() => setSubmenu(link, !open)} aria-expanded={open} aria-label={open ? t("closeSubmenu", { name }) : t("openSubmenu", { name })}
                                                    className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                                    <IconChevronDown className={cn("size-4 transition-transform motion-reduce:transition-none", !open && "-rotate-90")} aria-hidden />
                                                </button>
                                            </div>
                                            {open && (
                                                <div className="mb-1 ml-[1.35rem] border-l border-border pl-2">
                                                    {submenuGroups(link).map(({ group, items, heading }) => (
                                                        <div key={group} role="group" aria-label={heading ?? name}>
                                                            {heading && <p aria-hidden className="px-3 pb-0.5 pt-2 text-xs text-muted-foreground">{heading}</p>}
                                                            {items.map((item) => (
                                                                <DialogClose asChild key={item.id}>
                                                                    <Link href={item.href} aria-current={pathname === item.href ? "page" : undefined}
                                                                        className={cn("flex min-h-11 items-center rounded-lg px-3 text-sm text-foreground", pathname === item.href && cn(GLIDE_FILL, "font-semibold"))}><span className="truncate">{item.name}</span></Link>
                                                                </DialogClose>
                                                            ))}
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>)}
                        </nav>
                        <div className="flex items-center justify-between border-t border-border pt-3"><ThemeToggle /><button onClick={() => signOut()} className="min-h-11 px-3 text-sm">{t("signOut")}</button></div>
                    </DialogContent>
                </Dialog>
            </div>
        </header>
        <aside className={cn("hidden md:flex h-full w-16 shrink-0 flex-col overflow-hidden border-r border-border bg-sidebar transition-[width] duration-(--duration-spring) ease-(--ease-spring) motion-reduce:transition-none sm:w-20", collapsed ? "md:w-20" : "md:w-64")}>
            <div className={cn("flex h-14 shrink-0 items-center border-b border-border", collapsed ? "justify-center px-2" : "px-3 sm:px-5")}>
                {collapsed ? (
                    <CustomLogo className="h-7 w-7" />
                ) : (
                    <>
                        <CustomLogo className="h-7 w-7 md:hidden" />
                        <Link href="/" lang="en" className="hidden min-w-0 truncate text-[13px] tracking-[0.14em] text-foreground md:block" style={{ fontFamily: "var(--font-silkscreen)" }}>
                            EMPEROR<span className="text-primary">CLAW</span>
                        </Link>
                    </>
                )}
            </div>

            {/* Search opens the command palette; New task is the one primary action. */}
            <div className={cn("flex shrink-0 gap-1.5 px-1.5 pt-3 sm:px-3", collapsed ? "flex-col items-center" : "items-center")}>
                <button
                    type="button"
                    onClick={openCommandPalette}
                    aria-label={t("searchAndJump")}
                    aria-keyshortcuts="Control+K Meta+K"
                    title={collapsed ? t("searchTitle", { key: modKey }) : undefined}
                    className={cn(
                        "group flex h-9 items-center rounded-lg border border-border bg-muted/40 text-sm text-muted-foreground transition-colors hover:border-primary/30 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-white/[0.03]",
                        collapsed ? "w-9 justify-center" : "min-w-0 flex-1 gap-2 px-2.5",
                    )}
                >
                    <IconSearch className="h-4 w-4 shrink-0" />
                    {!collapsed && <span className="flex-1 truncate text-left">{t("search")}</span>}
                    {!collapsed && <kbd className="rounded-md border border-border bg-background/60 px-1.5 font-mono text-[10px] leading-5 text-muted-foreground">{modKey} K</kbd>}
                </button>
                {canAct && (
                    <Link
                        href="/projects?new=task"
                        aria-label={t("newTask")}
                        title={t("newTask")}
                        className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
                    >
                        <IconPlus className="h-4 w-4" stroke={2.4} />
                    </Link>
                )}
            </div>

            <LayoutGroup id="sidebar-nav">
            <motion.nav ref={navRef} layoutScroll aria-label={t("mainNavigation")} onPointerLeave={() => setGlideId(null)} className="fade-y flex-1 scroll-py-8 overflow-y-auto overflow-x-visible px-1.5 py-2 sm:px-3">
                {sections.map((section) => {
                    const sectionFolded = !collapsed && section.collapsible ? isFolded(section.id, section.defaultCollapsed) : false;
                    const listId = `nav-section-${section.id}`;
                    return (
                        <div key={section.id} className={cn(section.id === "attention" ? "pb-2" : "pb-1.5", section.id === "system" && "mt-1 border-t border-border/60 pt-2")}>
                            {section.title && !collapsed && (
                                <button
                                    type="button"
                                    onClick={() => toggleSection(section.id, section.defaultCollapsed)}
                                    aria-expanded={!sectionFolded}
                                    aria-controls={listId}
                                    className="group hidden w-full items-center gap-1 rounded-md px-2.5 pb-1 pt-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-muted-foreground/85 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:flex"
                                >
                                    <span className="flex-1 text-left">{sectionTitle(section.id)}</span>
                                    <IconChevronDown className={cn("h-3 w-3 opacity-0 transition-[transform,opacity] group-hover:opacity-100 group-focus-visible:opacity-100", sectionFolded && "-rotate-90 opacity-100")} />
                                </button>
                            )}
                            {collapsed && section.title && <div className="mx-auto my-1.5 h-px w-6 bg-border" aria-hidden />}
                            <Collapse open={!sectionFolded} snappy><div id={listId} className="space-y-0.5">{section.items.map(renderItem)}</div></Collapse>
                        </div>
                    );
                })}
            </motion.nav>
            </LayoutGroup>

            <div className={cn("space-y-1.5 border-t border-border", collapsed ? "p-1.5" : "p-2 sm:p-3")}>
                    <NotificationBell collapsed={collapsed} />
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <button aria-label={tAccount("accountMenu")} className={cn(
                                "min-h-11 group relative flex w-full cursor-pointer items-center rounded-lg border border-border bg-muted/40 text-left transition-colors hover:border-border hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                collapsed ? "justify-center px-1.5 py-1.5" : "justify-center gap-2.5 px-1.5 py-1.5 md:justify-start md:px-2"
                            )}
                                title={collapsed ? `${userName}\n${userEmail}` : undefined}
                            >
                                <div className="grid h-7 w-7 shrink-0 place-items-center rounded-full border border-border bg-muted text-xs font-bold text-foreground">
                                    {userInitial}
                                </div>
                                <div className={cn("min-w-0 flex-1 flex-col transition-opacity duration-200", collapsed ? "hidden" : "hidden md:flex")}>
                                    <span className="truncate text-sm font-medium text-foreground">{userName}</span>
                                    {userEmail !== userName && <span className="truncate text-[11px] text-muted-foreground">{userEmail}</span>}
                                </div>
                            </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="w-56 border-border bg-popover text-foreground">
                            <DropdownMenuItem asChild className="min-h-11 gap-2 text-foreground focus:bg-accent">
                                <Link href="/settings?tab=profile">
                                    <IconUser className="h-4 w-4 text-muted-foreground" aria-hidden />
                                    <span>{tAccount("profileSettings")}</span>
                                </Link>
                            </DropdownMenuItem>
                            <DropdownMenuItem asChild className="min-h-11 gap-2 text-foreground focus:bg-accent">
                                <Link href="/settings">
                                    <IconUser className="h-4 w-4 text-muted-foreground" />
                                    <span>{t("workspaceSettings")}</span>
                                </Link>
                            </DropdownMenuItem>
                            <DropdownMenuItem className="min-h-11 gap-2 text-foreground focus:bg-accent" onSelect={startTour}>
                                <IconMap2 className="h-4 w-4 text-muted-foreground" aria-hidden />
                                <span>{t("takeTour")}</span>
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                                className="min-h-11 gap-2 text-foreground focus:bg-accent"
                                onClick={() => signOut({ callbackUrl: "/login" })}
                            >
                                <IconLogout className="h-4 w-4 text-muted-foreground" />
                                <span>{t("logout")}</span>
                            </DropdownMenuItem>
                        </DropdownMenuContent>
                    </DropdownMenu>
                    {/* Small utilities on one line: docs, theme, collapse. */}
                    <div className={cn("flex items-center gap-1 text-muted-foreground", collapsed ? "flex-col" : "flex-col md:flex-row md:justify-between md:pl-1.5")}>
                        {!collapsed && (
                            <a href="https://emperorclaw.com" target="_blank" rel="noreferrer" className="hidden truncate text-[10px] hover:text-foreground md:block" title="emperorclaw.com">
                                v{appVersion || "0.8.7"}
                            </a>
                        )}
                        <div className={cn("flex items-center gap-0.5", collapsed ? "flex-col" : "flex-col md:flex-row")}>
                            <Link
                                href="/docs"
                                aria-label={t("documentation")}
                                title={t("documentation")}
                                className={cn(UTILITY_BUTTON, pathname?.startsWith("/docs") && "bg-primary/10 text-primary")}
                            >
                                <IconBook className="h-3.5 w-3.5" />
                            </Link>
                            <ThemeToggle collapsed={collapsed} mini={true} />
                            <button
                                type="button"
                                onClick={toggleCollapsed}
                                aria-label={collapsed ? t("expandSidebar") : t("collapseSidebar")}
                                title={collapsed ? t("expandSidebar") : t("collapseSidebar")}
                                className={cn(UTILITY_BUTTON, "hidden md:flex")}
                            >
                                {collapsed ? <IconLayoutSidebarLeftExpand className="h-3.5 w-3.5" /> : <IconLayoutSidebarLeftCollapse className="h-3.5 w-3.5" />}
                            </button>
                        </div>
                    </div>
                </div>
        </aside>
        {hoveredNav && tooltipPos && typeof document !== "undefined" && createPortal(
            <div
                className="pointer-events-none fixed whitespace-nowrap rounded-lg bg-popover px-3 py-1.5 text-xs font-medium text-foreground shadow-lg ring-1 ring-border z-[9999]"
                style={{
                    top: tooltipPos.top,
                    left: tooltipPos.left,
                    transform: "translateY(-50%)",
                }}
            >
                {hoveredNav}
            </div>,
            document.body
        )}
    </>
    );
}
