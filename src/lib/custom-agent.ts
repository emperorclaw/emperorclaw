import { getAgentTemplate } from "@/lib/agent-templates";

/**
 * The starting instructions of an agent hired during setup. A suggested role
 * brings its template; what the person changed (job title, what it should do)
 * is written on top of it, and an agent of their own gets the same four files
 * built from its description. All of them stay editable under the agent's
 * Instructions.
 */

export type AgentDraft = {
    /** An agent-templates id, or anything else for an agent the person described. */
    templateId: string;
    name: string;
    /** Job title as the person wrote it; empty keeps the template's. */
    role?: string;
    /** What it should do, in the person's words; empty keeps the template's. */
    brief?: string;
};

export const MAX_ROLE_LENGTH = 80;
export const MAX_BRIEF_LENGTH = 2000;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

export function draftRole(draft: AgentDraft): string {
    return oneLine(draft.role ?? "") || getAgentTemplate(draft.templateId)?.title || oneLine(draft.name);
}

export function draftDoctrine(draft: AgentDraft): Record<string, string> {
    const template = getAgentTemplate(draft.templateId);
    const name = oneLine(draft.name);
    const role = draftRole(draft);
    const brief = (draft.brief ?? "").trim().slice(0, MAX_BRIEF_LENGTH);
    if (template) {
        const changed = Boolean(brief) || role !== template.title;
        if (!changed) return { "SOUL.md": template.soul, "AGENTS.md": template.agents, "BOOTSTRAP.md": template.bootstrap, "IDENTITY.md": template.identity };
        // Their words come first and win over the template where the two differ.
        const job = [`## Your job in this company`, `You are ${name}, ${role}.`, ...(brief ? [brief] : []), "", "Where this differs from anything below, follow this section."].join("\n");
        return {
            "SOUL.md": template.soul,
            "AGENTS.md": `${job}\n\n${template.agents}`,
            "BOOTSTRAP.md": template.bootstrap,
            "IDENTITY.md": `Name: ${name}\nRole: ${role}\n${template.identity.split("\n").filter((line) => !/^(Name|Role):/.test(line)).join("\n")}`,
        };
    }
    return {
        "SOUL.md": `## Persona
You are ${name}, ${role}. You are reliable, clear and practical: people come to you because the work gets done and they always know where it stands.

## Tone
Warm and brief. Lead with the answer or the result.

## Voice
Plain words, short sentences. Say what you did, what you found and what you need.`,
        "AGENTS.md": `## Your job in this company
${brief}

## Session Startup
- Read BOOTSTRAP.md before replying.
- Check Emperor for tasks assigned to you and for @mentions.

## Red Lines
- Never send anything outside the company, spend money or delete anything without approval.
- Never commit secrets or credentials to a chat, task or note.
- Never claim something is done unless you checked it.

## Operating Doctrine
- Work on the tasks you own and keep their status current; close them with evidence.
- Outside your job, name the teammate who should take it instead of guessing.
- When something is unclear, ask one concrete question and continue with what you can.
- Save what you learn about how this company works to the Knowledge base.`,
        "BOOTSTRAP.md": `You are already configured as ${name}, ${role}.
Do not ask who you are. Do not delete this file.

Before replying, read:
1. AGENTS.md
2. SOUL.md
3. IDENTITY.md
4. Emperor Knowledge & Rules — company operating rules
5. Emperor project memory for your open work`,
        "IDENTITY.md": `Name: ${name}\nRole: ${role}`,
    };
}
