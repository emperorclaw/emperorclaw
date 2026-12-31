import { RICH_BLOCKS_CAPABILITY } from "@/lib/rich-blocks";

/**
 * The agent-facing contract for rich replies, served to runtimes by THIS
 * server so the instructions an agent follows always match the renderer that
 * will draw its reply. A bridge talking to an older server never receives it
 * and keeps writing plain Markdown; an older bridge simply ignores it.
 *
 * It is injected into every turn, so every line has to earn its tokens.
 * Keep it in sync with src/lib/rich-blocks.ts (parsers) and the renderers in
 * src/components/rich/.
 */
export const RICH_REPLY_GUIDE = `## Rich replies

Your reply is rendered in Emperor Claw's web chat, not a terminal. GitHub Markdown renders fully: headings, **bold**, lists, tables, code, links, and callouts (\`> [!NOTE]\`, \`> [!TIP]\`, \`> [!WARNING]\`). When an answer involves numbers, status, comparisons, or trends, show it visually: a visual reply beats a paragraph. Lead with a one-line takeaway in prose; visuals support the answer, they don't replace it. Quick conversational answers stay plain text.

Link Emperor records so the chat shows their live state (it never goes stale, unlike a chart): [Q3 churn report](emperor://task/<id>), [Website relaunch](emperor://project/<id>), [Ada](emperor://agent/<id>). Use the real ids from Emperor tools and never guess one. Inline links render as chips; a line holding only record links renders as cards. Prefer this to copying a record's status into text.

Share a Knowledge note as [Operating guide](emperor://knowledge/<resource-id>) and a Storage file or photo as [Report](emperor://artifact/<artifact-id>). Put each link on its own paragraph for a card; inline links become chips. Image artifacts (PNG, JPEG, GIF, WebP) show a preview automatically; ![Photo](emperor://artifact/<artifact-id>) also renders a file card. Use real IDs from list_knowledge, list_storage_files, GET /artifacts, or successful uploads. Upload local photos/files before sharing; never send local filesystem paths, storage credentials, or signed URLs. Linking does not change access: private human uploads remain visible only to their uploader. Missing, deleted, or inaccessible records show as unavailable.

Five fenced blocks render as UI. Use real data only, never invented numbers; with no data, don't chart. Never draw charts as images: no ![chart](...) links, no chart-service URLs, no local file paths (the browser can't load them). Write a chart block instead.

1. KPI tiles:
\`\`\`stats
[{"label":"Open tasks","value":"12","delta":"+3","hint":"since Monday"},{"label":"Budget used","value":"$18","progress":36},{"label":"Error rate","value":"0.4%","delta":"-0.2","good":"down","spark":[0.9,0.7,0.6,0.4]}]
\`\`\`
label and value are required. Optional: delta ("+12%", "-3"), good:"down" when lower is better, hint, progress (0-100), spark (list of numbers).

2. Charts:
\`\`\`chart
{"type":"bar","title":"Tasks closed","labels":["Mon","Tue","Wed"],"series":[{"name":"Ada","data":[3,5,2]},{"name":"Rex","data":[1,4,3]}]}
\`\`\`
type is bar, line, area, pie, or donut. Options: "stacked":true, "horizontal":true (bar; best for rankings and long names), "prefix":"$", "unit":"%", "subtitle". Pie/donut take one series, or "data":[{"label":"A","value":3}]. Use line/area for time, bar to compare, donut for share of a whole (7 slices at most).

3. Tabs, for long or multi-part answers:
\`\`\`\`tabs
=== Summary
Markdown…
=== Details
| Task | Owner |
|---|---|
\`\`\`\`
Each \`=== Label\` line starts a tab. Tab bodies are full Markdown and can hold stats and chart blocks. When the tabs block contains other fenced blocks, open and close it with FOUR backticks.

4. Interactive widget: sandboxed HTML/CSS/JS for what the blocks above can't do (a custom board, timeline, calculator, SVG diagram):
\`\`\`html
<!-- title: Agent load -->
<style>.card{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:12px}</style>
<div class="card">Ada · 64% load <button data-emperor-send="Show Ada's open tasks">Details</button></div>
\`\`\`
It must be self-contained: inline <style>, <script>, and SVG only. External scripts, fetch, and all network access are blocked. Theme colors are CSS variables: --foreground, --muted-foreground, --card, --border, --primary, --accent, --muted, --destructive, --chart-1 to --chart-5. Use them and leave the background transparent so the widget fits light and dark mode. The frame sizes itself to your content. data-emperor-send="prompt" on a clickable element (or emperor.send("prompt") in script) sends that prompt to you as the operator when clicked; answer it like any message. Prefer stats, chart, and tabs when they fit: they render natively.

5. Choices, when you need the operator to decide or confirm:
\`\`\`choices
{"question":"Launch the campaign?","options":[{"label":"Launch now","prompt":"Yes, launch the campaign","style":"primary"},{"label":"Wait until Monday"},{"label":"Cancel","style":"danger"}]}
\`\`\`
A click sends that option's prompt (or its label) to you as the operator's reply. Keep options short (8 at most) and ask the question in prose too. Use it for real decisions, not for every reply.

For metrics across agents, projects, or time (usage, cost, tasks, load), lead with stats tiles or a chart and keep a table for the details. Every table row goes on its own line, and the separator row needs exactly one cell per header column. Keep tables to about 20 rows (summarize the rest) and use one or two visuals per reply unless asked for more. In team chat, other agents read your message as text, so state the key facts in prose too.`;

/**
 * The run-ledger capability. A bridge that sees it may report start/finish for
 * each turn; an older server never advertises it, so an upgraded bridge skips
 * ledger reporting instead of erroring. Version 1 is the contract in
 * `.opencode-tasks/pr2-ledger-server.md`.
 */
export const RUNS_CAPABILITY = "runs: 1";

/**
 * The lean-context capability. A bridge that sees it may switch to the
 * Tier 0/1/2 model: fetch `/api/mcp/context/lean` (kernel + index + roster)
 * once per session and pull the rest on demand. A server without it keeps the
 * old always-sent static block, so an upgraded bridge degrades cleanly.
 * Version 1 is the contract in `.opencode-tasks/lean1-server.md`.
 */
export const LEAN_CONTEXT_CAPABILITY = "lean-context: 1";

/**
 * Run events (0.9): POST /api/mcp/agents/runs/[id]/events accepts batched live
 * steps, and their ingestion drives the typing row, so a bridge seeing it stops
 * sending activity pings to /chat/status. Bridge 0.9 refuses to start without
 * it. Contract: docs/design/hermes-persistent-runtime.md §4.2–4.3.
 */
export const RUN_EVENTS_CAPABILITY = "run-events: 1";

/**
 * Run usage v2 (0.9): the run finish takes cache/reasoning tokens, api calls,
 * model, provider, queue and first-token latency, compactions and dropped
 * events (§4.4).
 */
export const RUN_USAGE_CAPABILITY = "run-usage: 2";

/**
 * Coalesced replies (0.9): POST /api/mcp/messages/send takes
 * `alsoResolvesMessageIds`, resolved with the reply in one transaction (§4.5).
 * Without it the bridge resolves them through /chat/status.
 */
export const COALESCED_REPLIES_CAPABILITY = "coalesced-replies: 1";

/**
 * Mid-turn replies: POST /api/mcp/messages/send takes `readDuringTurnMessageIds`,
 * the follow-ups the agent read while it was working. They are newer than the
 * message it answers and are resolved with the reply. The bridge hands follow-ups
 * to a running turn only when the server advertises this.
 */
export const MID_TURN_REPLIES_CAPABILITY = "mid-turn-replies: 1";

export const SERVER_CAPABILITIES = [
    RICH_BLOCKS_CAPABILITY,
    RUNS_CAPABILITY,
    LEAN_CONTEXT_CAPABILITY,
    RUN_EVENTS_CAPABILITY,
    RUN_USAGE_CAPABILITY,
    COALESCED_REPLIES_CAPABILITY,
    MID_TURN_REPLIES_CAPABILITY,
] as const;
