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
    scopeType?: string | null;
    scopeId?: string | null;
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

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** Splits a note into its YAML front matter (flat keys and simple lists) and the readable body. */
export function splitFrontmatter(text: string): { properties: Record<string, string | string[]>; body: string; raw: string } {
    const match = FRONTMATTER.exec(text);
    if (!match) return { properties: {}, body: text, raw: "" };
    const properties: Record<string, string | string[]> = {};
    let listKey: string | null = null;
    for (const line of match[1].split(/\r?\n/)) {
        const item = /^\s+-\s*(.*)$/.exec(line);
        if (item && listKey) {
            const current = properties[listKey];
            const value = item[1].trim().replace(/^["']|["']$/g, "");
            if (value) properties[listKey] = Array.isArray(current) ? [...current, value] : [value];
            continue;
        }
        const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
        if (!pair) { listKey = null; continue; }
        const [, key, rest] = pair;
        const value = rest.trim();
        if (!value) { listKey = key; properties[key] = []; continue; }
        listKey = null;
        properties[key] = value.startsWith("[") && value.endsWith("]")
            ? value.slice(1, -1).split(",").map((v) => v.trim().replace(/^["']|["']$/g, "")).filter(Boolean)
            : value.replace(/^["']|["']$/g, "");
    }
    return { properties, body: text.slice(match[0].length).replace(/^\s*\n/, ""), raw: match[0] };
}

/** Saves an edited body without losing the note's front matter. */
export function mergeNoteBody(existing: string, editedBody: string): string {
    const { raw } = splitFrontmatter(existing);
    return raw ? `${raw.endsWith("\n") ? raw : `${raw}\n`}\n${editedBody.replace(/^\s+/, "")}` : editedBody;
}

export function slugifyNoteName(title: string): string {
    const slug = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
    return slug || "note";
}

/** Shown properties: the ones that say what a note is (not every key the vault keeps). */
function noteProperties(properties: Record<string, string | string[]>) {
    const pick = (key: string) => { const v = properties[key]; return typeof v === "string" ? v : null; };
    const tags = properties.tags;
    return { kind: pick("type"), status: pick("status"), tags: Array.isArray(tags) ? tags.slice(0, 6) : typeof tags === "string" ? [tags] : [] };
}

export function mobileNoteSummary(resource: LibraryResource) {
    const raw = resource.configText ?? "";
    const { properties, body } = splitFrontmatter(raw);
    return {
        id: resource.id,
        title: resource.displayName?.trim() || resource.name,
        name: resource.name,
        type: resource.resourceType,
        scopeType: resource.scopeType ?? "company",
        scopeId: resource.scopeId ?? null,
        path: resource.path ?? "",
        properties: noteProperties(properties),
        summary: resource.summary?.trim() || plainPreview(body),
        inject: resource.inject ?? "on_request",
        words: body.trim() ? body.trim().split(/\s+/).length : 0,
        updatedAt: iso(resource.updatedAt) ?? iso(resource.createdAt),
    };
}

export function mobileNoteDetail(resource: LibraryResource) {
    return { ...mobileNoteSummary(resource), body: splitFrontmatter(resource.configText ?? "").body };
}

/** The library for the phone: visible notes, newest first, and the scopes they live in. */
export function mobileKnowledge(resources: LibraryResource[], labels: Record<string, string> = {}) {
    const notes = resources.filter(mobileVisibleResource).map(mobileNoteSummary)
        .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
    const scopes = new Map<string, { scopeType: string; scopeId: string | null; label: string; count: number }>();
    for (const note of notes) {
        const key = `${note.scopeType}:${note.scopeId ?? ""}`;
        const existing = scopes.get(key);
        if (existing) existing.count += 1;
        else scopes.set(key, { scopeType: note.scopeType, scopeId: note.scopeId, label: note.scopeType === "company" ? "Company" : labels[note.scopeId ?? ""] ?? note.scopeType.replace(/^\w/, (c) => c.toUpperCase()), count: 1 });
    }
    const order = ["company", "customer", "project", "agent"];
    return { notes, scopes: [...scopes.values()].sort((a, b) => order.indexOf(a.scopeType) - order.indexOf(b.scopeType) || a.label.localeCompare(b.label)) };
}
