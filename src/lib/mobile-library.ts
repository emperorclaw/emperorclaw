/**
 * Knowledge for the phone (mobile-work: GET knowledge, GET knowledge/<id>).
 *
 * The web's resource list is reused for access checks; this only shapes it for
 * a small screen: the list carries a short preview instead of every body, and
 * credential-like entries never leave the server through the mobile API (the
 * web already blanks their secret, but their config can still describe an
 * account, which nobody needs on a phone).
 */

const HIDDEN_TYPES = new Set(["credential", "credentials", "external_account", "secret", "api_key"]);

export type LibraryResource = {
    id: string;
    name: string;
    displayName?: string | null;
    resourceType: string;
    path?: string | null;
    summary?: string | null;
    inject?: string | null;
    configText?: string | null;
    updatedAt?: string | Date | null;
    createdAt?: string | Date | null;
};

export function mobileVisibleResource(resource: Pick<LibraryResource, "resourceType">): boolean {
    return !HIDDEN_TYPES.has(String(resource.resourceType || "").toLowerCase());
}

/** First readable line of Markdown: no headings markers, links or emphasis noise. */
export function plainPreview(markdown: string, max = 220): string {
    const text = markdown
        .replace(/^---[\s\S]*?\n---\s*/, "")
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/[*_`>|]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function iso(value: string | Date | null | undefined): string | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function mobileNoteSummary(resource: LibraryResource) {
    const body = resource.configText ?? "";
    return {
        id: resource.id,
        title: resource.displayName?.trim() || resource.name,
        name: resource.name,
        type: resource.resourceType,
        path: resource.path ?? "",
        summary: resource.summary?.trim() || plainPreview(body),
        inject: resource.inject ?? "on_request",
        words: body.trim() ? body.trim().split(/\s+/).length : 0,
        updatedAt: iso(resource.updatedAt) ?? iso(resource.createdAt),
    };
}

export function mobileNoteDetail(resource: LibraryResource) {
    return { ...mobileNoteSummary(resource), body: resource.configText ?? "" };
}

/** The library for the phone: visible notes, newest first, and their top-level folders with counts. */
export function mobileKnowledge(resources: LibraryResource[]) {
    const notes = resources.filter(mobileVisibleResource).map(mobileNoteSummary)
        .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    const counts = new Map<string, number>();
    for (const note of notes) {
        const top = note.path.split("/").filter(Boolean)[0];
        if (top) counts.set(top, (counts.get(top) ?? 0) + 1);
    }
    const folders = [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    return { notes, folders };
}
