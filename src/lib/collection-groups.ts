/**
 * How collections are grouped in the menu and on the Collections page. Each
 * one sits in a group: the one chosen for it, else its pack's, else Other
 * (lib/packs.ts collectionGroup). The built-in groups have translated names
 * (messages collections.groups); anything else is the company's own word.
 */
export const COLLECTION_GROUPS = ["sales", "product", "marketing", "finance", "people", "operations"] as const;
export const OTHER_GROUP = "other";
export const GROUP_MAX_CHARS = 40;

/** Up to this many collections the menu is a plain list; more, and it gets group headings. */
export const MENU_FLAT_MAX = 4;

export type CollectionLink = { key: string; name: string; group: string };

export function isBuiltInGroup(group: string): group is (typeof COLLECTION_GROUPS)[number] | "other" {
    return group === OTHER_GROUP || (COLLECTION_GROUPS as readonly string[]).includes(group);
}

/** What someone chose or typed: a built-in key in any case, their own word, or null for the default. */
export function parseCollectionCategory(raw: unknown): string | null {
    if (typeof raw !== "string") return null;
    const text = raw.replace(/\s+/g, " ").trim().slice(0, GROUP_MAX_CHARS).trim();
    if (!text) return null;
    return isBuiltInGroup(text.toLowerCase()) ? text.toLowerCase() : text;
}

/** In groups: built-in order, then the company's own by name, then Other. Items keep their order. */
export function groupCollections<T extends { group: string }>(items: readonly T[]): { group: string; items: T[] }[] {
    const byGroup = new Map<string, T[]>();
    for (const item of items) byGroup.set(item.group, [...(byGroup.get(item.group) ?? []), item]);
    const rank = (group: string) => {
        if (group === OTHER_GROUP) return COLLECTION_GROUPS.length + 1;
        const i = (COLLECTION_GROUPS as readonly string[]).indexOf(group);
        return i < 0 ? COLLECTION_GROUPS.length : i;
    };
    return [...byGroup].map(([group, list]) => ({ group, items: list })).sort((a, b) => rank(a.group) - rank(b.group) || a.group.localeCompare(b.group));
}
