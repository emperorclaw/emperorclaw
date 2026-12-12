/**
 * The assistant a person's MCP connection belongs to, as shown next to their
 * name on messages it sends ("Jose via Claude"). An OAuth connection's token is
 * named `oauth:<client name>` (lib/oauth.ts); a pasted token has whatever name
 * its creator gave it, so only well-known clients are named and anything else
 * reads as a generic assistant.
 */
const KNOWN_ASSISTANTS: [RegExp, string][] = [
    [/claude/i, "Claude"],
    [/chatgpt|openai/i, "ChatGPT"],
    [/codex/i, "Codex"],
    [/cursor/i, "Cursor"],
    [/gemini/i, "Gemini"],
];

export const GENERIC_ASSISTANT_LABEL = "AI assistant";

export function assistantLabelFromTokenName(name: string | null | undefined): string {
    const clean = (name || "").replace(/^oauth:/i, "").trim();
    for (const [pattern, label] of KNOWN_ASSISTANTS) if (pattern.test(clean)) return label;
    return GENERIC_ASSISTANT_LABEL;
}
