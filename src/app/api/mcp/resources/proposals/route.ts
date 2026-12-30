import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken, resolveAgentId } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { createScopedResource, toPublicResource } from "@/lib/resources";
import { lengthError, NAME_MAX } from "@/lib/input-limits";
import { mcpMayWriteResourceScope, mcpRouteAccess } from "@/lib/mcp-access";

function slugify(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "knowledge-note";
}

function ensurePublishedFrontmatter(input: { text: string; scopeType: string; owner: string }) {
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(input.text)) return input.text;
  return `---\nscope: ${input.scopeType}\ntype: knowledge-note\nstatus: active\nowner: ${input.owner || "agent"}\ntags:\n  - agent/published\n---\n\n${input.text}`;
}

export async function POST(req: NextRequest) {
  const auth = await verifyMcpToken(req);
  if (auth.error) return mcpAuthErrorResponse(auth);

  const companyId = auth.companyToken!.companyId;
  const body = await req.json().catch(() => ({}));
  if (!body.title || typeof body.title !== "string") {
    return NextResponse.json({ error: "title is required" }, { status: 400 });
  }
  const titleError = lengthError("title", body.title, NAME_MAX);
  if (titleError) return NextResponse.json({ error: titleError }, { status: 400 });

  const scopeType = typeof body.scopeType === "string" ? body.scopeType : "company";
  const scopeId = scopeType === "agent" && body.scopeId ? await resolveAgentId(companyId, body.scopeId) : body.scopeId || null;
  const owner = typeof body.agentId === "string" ? body.agentId : "agent";
  const scoped = await mcpRouteAccess(companyId, auth.companyToken!, body.agentId);
  if (scoped.response) return scoped.response;
  if (!mcpMayWriteResourceScope(scoped.access, scopeType, scopeId)) {
    return NextResponse.json({ error: "Scope is outside this agent's scope" }, { status: 403 });
  }
  const resource = await createScopedResource({
    companyId,
    scopeType,
    scopeId,
    provider: "knowledge",
    resourceType: "knowledge_base",
    name: slugify(body.title),
    displayName: body.title,
    configText: ensurePublishedFrontmatter({
      text: body.proposedText || `# ${body.title}\n\nPublished reusable knowledge note.`,
      scopeType,
      owner,
    }),
    status: "active",
    ownership: "managed",
    isShared: false,
    changeSummary: "Created published Company Brain note from legacy proposal endpoint",
    createdByType: "agent",
    createdById: body.agentId || null,
  });

  return NextResponse.json({
    resource: toPublicResource(resource),
    deprecated: true,
    message: "Proposal queues are deprecated. Created a published Knowledge & Rules note instead.",
  }, { status: 201 });
}
