/**
 * An agent's role is often a whole job description ("Growth lead — owns the
 * funnel, writes..."). Lists, badges and org charts show only its title; the
 * full text lives on the agent's own page.
 */
export function shortRole(role: string | null | undefined, max = 48): string {
    const text = (role ?? "").replace(/[*_`#]+/g, "").trim();
    if (!text) return "";
    const firstLine = text.split(/\r?\n/, 1)[0].trim();
    // The title ends at a dash, a colon, a bracket or the first full stop.
    const title = (firstLine.split(/\s+[—–-]\s+|:\s|\s\(|(?<=\w{4}|\))[.;](?:\s|$)|[。；：]/, 1)[0] ?? "").trim() || firstLine;
    const chars = [...title];
    if (chars.length <= max) return title;
    const cut = chars.slice(0, max - 1).join("");
    const space = cut.lastIndexOf(" ");
    return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,\s]+$/, "")}…`;
}

/** True when the role says more than its short title, so the full text is worth showing. */
export function hasLongRole(role: string | null | undefined): role is string {
    return shortRole(role) !== (role ?? "").trim();
}
