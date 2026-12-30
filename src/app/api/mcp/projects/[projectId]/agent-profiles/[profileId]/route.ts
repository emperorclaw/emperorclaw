import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { requireProjectInScope } from "@/lib/agent-scope";
import {
  archiveProjectAgentProfile,
  getProjectAgentProfile,
  updateProjectAgentProfile,
} from "@/lib/project-agent-profiles";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ projectId: string; profileId: string }> },
) {
  const auth = await verifyMcpToken(req);
  if (auth.error) {
    return mcpAuthErrorResponse(auth);
  }

  const companyId = auth.companyToken!.companyId;
  const { projectId, profileId } = await params;
  const projectScopeDenied = await requireProjectInScope(req, companyId, projectId, auth.companyToken!);
  if (projectScopeDenied) return projectScopeDenied;
  const profile = await getProjectAgentProfile(companyId, projectId, profileId);

  if (!profile) {
    return NextResponse.json({ error: "Profile not found" }, { status: 404 });
  }

  return NextResponse.json({ profile });
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ projectId: string; profileId: string }> },
) {
  const auth = await verifyMcpToken(req);
  if (auth.error) {
    return mcpAuthErrorResponse(auth);
  }

  const companyId = auth.companyToken!.companyId;
  const { projectId, profileId } = await params;
  const projectScopeDenied = await requireProjectInScope(req, companyId, projectId, auth.companyToken!);
  if (projectScopeDenied) return projectScopeDenied;
  const body = await req.json();
  const profile = await updateProjectAgentProfile({
    companyId,
    projectId,
    profileId,
    patch: {
      roleType: body.roleType,
      displayName: body.displayName,
      signature: body.signature,
      memorySeed: body.memorySeed,
      resourcePolicyJson: body.resourcePolicyJson,
    },
  });

  if (!profile) {
    return NextResponse.json({ error: "Profile not found" }, { status: 404 });
  }

  return NextResponse.json({ profile });
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ projectId: string; profileId: string }> },
) {
  const auth = await verifyMcpToken(req);
  if (auth.error) {
    return mcpAuthErrorResponse(auth);
  }

  const companyId = auth.companyToken!.companyId;
  const { projectId, profileId } = await params;
  const projectScopeDenied = await requireProjectInScope(req, companyId, projectId, auth.companyToken!);
  if (projectScopeDenied) return projectScopeDenied;
  const profile = await archiveProjectAgentProfile(companyId, projectId, profileId);

  if (!profile) {
    return NextResponse.json({ error: "Profile not found" }, { status: 404 });
  }

  return NextResponse.json({ profile });
}
