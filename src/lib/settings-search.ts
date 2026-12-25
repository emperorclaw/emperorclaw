import { settingsItemKey, settingsSections, type SettingsAccess, type SettingsItemKey } from "@/lib/settings-navigation";

/**
 * What people look for in Settings, by the words they would use. Each entry
 * opens a tab at a card (its element id), or a page elsewhere when that is
 * where the thing lives. Labels and words: `settings.search.entries.<id>`.
 */
export const SETTINGS_SEARCH_ENTRIES = [
    { id: "name", tab: "profile", at: "your-profile" },
    { id: "password", tab: "profile", at: "password" },
    { id: "twoStep", tab: "profile", at: "two-step" },
    { id: "devices", tab: "profile", at: "devices" },
    { id: "history", tab: "profile", at: "sign-ins" },
    { id: "language", tab: "profile", at: "language" },
    { id: "phone", tab: "profile", at: "mobile-app" },
    { id: "company", tab: "general", at: "company" },
    { id: "companyInfo", tab: "general", at: "company-info" },
    { id: "emailAlerts", tab: "notifications", at: "email-alerts" },
    { id: "teamChannel", tab: "notifications", at: "team-channel", admin: true },
    { id: "emailSetup", tab: "notifications", at: "email-setup", instanceAdmin: true },
    { id: "clientsProducts", tab: "modules", at: "work-areas" },
    { id: "whoApproves", tab: "approvals", at: "approvals" },
    { id: "privateChats", tab: "direct-chats", at: "agent-chats" },
    { id: "dailyReview", tab: "routines", at: "daily-review" },
    { id: "stalled", tab: "routines", at: "stalled-tasks" },
    { id: "claude", tab: "apps" },
    { id: "token", tab: "tokens" },
    { id: "display", tab: "displays" },
    { id: "updates", tab: "updates" },
    { id: "prices", tab: "pricing" },
    { id: "signups", tab: "instance" },
    { id: "computers", href: "/agents/computers", admin: true },
    { id: "invite", href: "/people", admin: true },
    { id: "budgets", href: "/costs?tab=budgets", module: "costs" },
] as const;

export type SettingsSearchEntry = typeof SETTINGS_SEARCH_ENTRIES[number];
export type SettingsSearchId = SettingsSearchEntry["id"];
export type SettingsDestination = { key: string; href: string } & ({ kind: "entry"; id: SettingsSearchId; tab: SettingsItemKey | null } | { kind: "tab"; tab: SettingsItemKey });

/** Everything this person can open: each tab, then what is inside them. */
export function settingsDestinations(access: SettingsAccess): SettingsDestination[] {
    const tabs = settingsSections(access).flatMap((section) => section.items.map((item) => item.id));
    const entries = SETTINGS_SEARCH_ENTRIES.filter((entry) => ("tab" in entry ? tabs.includes(entry.tab) : true)
        && (!("admin" in entry) || access.isAdmin) && (!("instanceAdmin" in entry) || access.instanceAdmin)
        && (!("module" in entry) || !access.modules || access.modules[entry.module]));
    return [
        ...tabs.map((tab) => ({ kind: "tab" as const, key: `tab:${tab}`, tab: settingsItemKey(tab), href: `/settings?tab=${tab}` })),
        ...entries.map((entry) => ({
            kind: "entry" as const, key: `entry:${entry.id}`, id: entry.id,
            tab: "tab" in entry ? settingsItemKey(entry.tab) : null,
            href: "tab" in entry ? `/settings?tab=${entry.tab}${"at" in entry ? `#${entry.at}` : ""}` : entry.href,
        })),
    ];
}

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Every typed word must start a word of the label or its keywords (or appear anywhere, for Chinese); label hits come first. */
export function matchSettings<T extends { label: string; words: string }>(query: string, items: readonly T[]): T[] {
    const terms = plain(query).split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const has = (text: string, term: string) => (/[^\u0000-\u024f]/.test(term) ? text.includes(term) : text.split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(term)));
    return items
        .map((item) => {
            const label = plain(item.label);
            if (!terms.every((term) => has(`${label} ${plain(item.words)}`, term))) return null;
            return { item, rank: terms.every((term) => has(label, term)) ? 0 : 1 };
        })
        .filter((hit) => hit !== null)
        .sort((a, b) => a.rank - b.rank)
        .map((hit) => hit.item);
}
