/** An error a machine reported, as one short line: an HTML error page becomes its title, never its markup. */
export function plainErrorLine(raw: string | null | undefined, max = 160): string {
    const text = raw ?? "";
    const title = /<title[^>]*>([^<]*)/i.exec(text)?.[1] ?? /<h1[^>]*>([^<]*)/i.exec(text)?.[1];
    const lead = text.split(/<(?:!doctype|html|head|body)/i, 1)[0].trim();
    const joined = title ? [lead, lead.includes(title.trim()) ? "" : title.trim()].filter(Boolean).join(" ") : text;
    const line = joined.replace(/<[^>]*>?/g, " ").replace(/\s+/g, " ").trim();
    return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}
