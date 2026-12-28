/**
 * The app's information architecture (docs/roadmap/product-decisions.md,
 * section 3), shared by the desktop sidebar, the phone menu, the bottom tabs
 * and the command palette. One shell, no feature flags: an item exists only
 * when its page exists (tests/unit/navigation.test.ts checks every href), and
 * only while its module is on (lib/modules.ts, Settings → Modules).
 *
 * `name`, `title` and `keywords` are the English source copy. The UI shows
 * the translated label from messages (`nav.<id>`, `navSections.<id>`) and the
 * command palette matches the English keywords plus the translated
 * `navKeywords.<id>`; tests/unit/i18n-parity.test.ts keeps en.json in sync.
 */

import { areaPageHref, type AreaNavType } from "@/lib/area-links";
import { groupCollections, type CollectionLink } from "@/lib/collection-groups";
import { pathEnabled, type ModuleState } from "@/lib/modules";

export type NavBadgeKey = "live" | "inbox" | "messages";

export type NavId =
    | "home" | "inbox" | "messages" | "projects" | "timeline" | "views" | "automations" | "files"
    | "customers" | "products" | "collections" | "knowledge" | "agents" | "org" | "people" | "costs" | "activity" | "ops" | "settings";

/** Sections with a visible title (the attention cluster and Settings row have none). */
export type NavSectionTitleId = "work" | "clients" | "team" | "admin";

export interface NavItem {
    /** "area:<type>" is a type the company added; it has no translation, only its own label. */
    id: NavId | `area:${string}` | `collection:${string}`;
    /** The company's own word for it, shown instead of the translated name. */
    label?: string;
    name: string;
    href: string;
    /** Other routes that light this item up. */
    activeFor?: string[];
    badge?: NavBadgeKey;
    /** Extra words the command palette matches. */
    keywords?: string;
    /** A submenu under the item, in groups (the company's collections). */
    children?: { group: string; items: NavItem[] }[];
}

export interface NavSection {
    /** Empty for the unlabeled attention cluster and the Settings row. */
    title: string;
    id: NavSectionTitleId | "attention" | "system";
    items: NavItem[];
    collapsible?: boolean;
    /** Collapsed until the person opens it. */
    defaultCollapsed?: boolean;
}

export interface NavAccess {
    isCompanyAdmin: boolean;
    isPlatformAdmin: boolean;
    /** The company's modules; omitted = everything on. */
    modules?: ModuleState | null;
    /** What the company organizes its work by; omitted = Clients and Products as they are. */
    areaTypes?: readonly AreaNavType[];
    /** The collections this person can open, for the Collections submenu. */
    collections?: readonly CollectionLink[];
}

/** What an item is called on screen: the company's word, else the translation. */
export function navLabel(item: NavItem, translate: (id: NavId) => string): string {
    return item.label ?? translate(item.id as NavId);
}

/** Where collapsed sections are remembered (per browser). */
export const NAV_SECTIONS_STORAGE_KEY = "emperor-sidebar-sections";

export function navSections({ isCompanyAdmin, isPlatformAdmin, modules, areaTypes = [], collections = [] }: NavAccess): NavSection[] {
    const ownWord = (key: string) => { const type = areaTypes.find((t) => t.key === key && t.named); return type ? { label: type.pluralName } : {}; };
    const admin: NavItem[] = [
        ...(isCompanyAdmin ? [
            { id: "costs", name: "Costs", href: "/costs", activeFor: ["/budgets"], keywords: "budgets spend money tokens clients models" },
            { id: "activity", name: "Audit log", href: "/activity", keywords: "activity audit log history who changed" },
        ] satisfies NavItem[] : []),
        ...(isPlatformAdmin ? [{ id: "ops", name: "Operations", href: "/ops", keywords: "platform runtimes companies users storage errors" }] satisfies NavItem[] : []),
    ];
    const sections: NavSection[] = [
        {
            title: "", id: "attention", items: [
                { id: "home", name: "Home", href: "/", badge: "live", keywords: "dashboard office team" },
                { id: "inbox", name: "Inbox", href: "/inbox", badge: "inbox", activeFor: ["/approvals"], keywords: "needs me approvals decisions blocked" },
                { id: "messages", name: "Messages", href: "/messages", badge: "messages", keywords: "chat threads" },
            ],
        },
        {
            title: "Work", id: "work", collapsible: true, items: [
                { id: "projects", name: "Tasks", href: "/projects", keywords: "tasks board projects kanban" },
                { id: "automations", name: "Automations", href: "/pipelines", keywords: "pipelines schedules recurring" },
                { id: "timeline", name: "Timeline", href: "/timeline", keywords: "gantt chart work history handoffs" },
                { id: "files", name: "Files", href: "/artifacts", keywords: "artifacts documents storage" },
            ],
        },
        {
            title: "Business", id: "clients", collapsible: true, items: [
                { id: "customers", name: "Clients", href: "/customers", keywords: "customers clients accounts", ...ownWord("client") },
                { id: "products", name: "Products", href: "/products", keywords: "products saas apps software", ...ownWord("product") },
                ...areaTypes.filter((type) => type.key !== "client" && type.key !== "product").map((type) => ({ id: `area:${type.key}` as const, name: type.pluralName, label: type.pluralName, href: areaPageHref(type.key), keywords: type.name })),
                { id: "collections", name: "Collections", href: "/collections", keywords: "crm deals contacts invoices records lists tables pipeline", ...(collections.length ? { children: collectionMenu(collections) } : {}) },
                { id: "views", name: "Views", href: "/views", keywords: "dashboards panels reports charts metrics" },
                { id: "knowledge", name: "Knowledge base", href: "/resources", keywords: "brain doctrine notes resources" },
            ],
        },
        {
            title: "Team", id: "team", collapsible: true, items: [
                // Costs is an Admin row for admins; everyone else reaches it from Agents.
                { id: "agents", name: "Agents", href: "/agents", activeFor: isCompanyAdmin ? [] : ["/budgets", "/costs"], keywords: "hire workers bots" },
                { id: "org", name: "Org chart", href: "/agents/organization", keywords: "organization structure reports" },
                ...(isCompanyAdmin ? [{ id: "people", name: "People", href: "/people", activeFor: ["/settings/members"], keywords: "members invite users roles" }] satisfies NavItem[] : []),
            ],
        },
        ...(admin.length ? [{ title: "Admin", id: "admin", collapsible: true, defaultCollapsed: true, items: admin }] satisfies NavSection[] : []),
        {
            title: "", id: "system", items: [
                { id: "settings", name: "Settings", href: "/settings", keywords: "workspace preferences tokens notifications" },
            ],
        },
    ];
    return sections
        .map((section) => ({ ...section, items: withoutDisabledModules(section.items, modules) }))
        .filter((section) => section.items.length > 0);
}

function collectionMenu(collections: readonly CollectionLink[]): NonNullable<NavItem["children"]> {
    return groupCollections(collections).map(({ group, items }) => ({
        group,
        items: items.map((c) => ({ id: `collection:${c.key}` as const, name: c.name, label: c.name, href: `/collections/${encodeURIComponent(c.key)}` })),
    }));
}

/** Drop items (and activeFor aliases) whose page belongs to a module that is off. */
function withoutDisabledModules(items: NavItem[], modules: ModuleState | null | undefined): NavItem[] {
    if (!modules) return items;
    return items
        .filter((item) => pathEnabled(item.href, modules))
        .map((item) => (item.activeFor ? { ...item, activeFor: item.activeFor.filter((href) => pathEnabled(href, modules)) } : item));
}

/** Phone bottom tabs: five, fixed order, never flag-dependent. */
export const MOBILE_TABS: NavItem[] = [
    { id: "home", name: "Home", href: "/", badge: "live" },
    { id: "inbox", name: "Inbox", href: "/inbox", badge: "inbox", activeFor: ["/approvals"] },
    { id: "messages", name: "Messages", href: "/messages", badge: "messages" },
    { id: "projects", name: "Tasks", href: "/projects" },
    { id: "agents", name: "Agents", href: "/agents", activeFor: ["/budgets", "/costs"] },
];

/** The bottom tabs for a company: always the same five; only aliases of modules that are off drop out. */
export function mobileTabs(modules?: ModuleState | null): NavItem[] {
    return withoutDisabledModules(MOBILE_TABS, modules);
}

export function pathMatches(pathname: string, href: string): boolean {
    return pathname === href || (href !== "/" && pathname.startsWith(`${href}/`));
}

/** One active item: the most specific href that matches (Org chart over Agents, People over Settings). */
export function activeNavHref(pathname: string, items: readonly NavItem[]): string | null {
    let best: { href: string; score: number } | null = null;
    for (const item of items) {
        const own = pathMatches(pathname, item.href) ? item.href.length : -1;
        const alias = Math.max(-1, ...(item.activeFor ?? []).filter((href) => pathMatches(pathname, href)).map((href) => href.length));
        const score = Math.max(own, alias);
        if (score >= 0 && (!best || score > best.score)) best = { href: item.href, score };
    }
    return best?.href ?? null;
}

/** Parse the stored collapsed-sections map, tolerating anything malformed. */
export function readCollapsedSections(raw: string | null): Record<string, boolean> {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        return Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === "boolean")) as Record<string, boolean>;
    } catch {
        return {};
    }
}
