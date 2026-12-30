import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { mcpMayUseRecord, mcpOutOfScope, mcpRouteAccess } from "@/lib/mcp-access";
import { AGENT_PRIVATE_UPLOAD_READ_ONLY, agentArtifactAccess } from "@/lib/artifact-visibility-server";
import { db } from "@/db";
import { artifacts } from "@/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { findActiveFolder } from "@/lib/artifact-folders";
import { StorageFileError, moveArtifact } from "@/lib/storage-files";

export async function PATCH(req: NextRequest, context: RouteContext<"/api/mcp/artifacts/[id]/move">) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const companyId = auth.companyToken!.companyId;
    const { id: artifactId } = await context.params;
    const [artifact] = await db.select().from(artifacts).where(and(
        eq(artifacts.id, artifactId),
        eq(artifacts.companyId, companyId),
        isNull(artifacts.deletedAt),
    )).limit(1);

    if (!artifact) {
        return NextResponse.json({ error: "Artifact not found" }, { status: 404 });
    }
    const scopedAccess = await mcpRouteAccess(companyId, auth.companyToken!, req.nextUrl.searchParams.get("agentId"));
    if (scopedAccess.response) return scopedAccess.response;
    if (!mcpMayUseRecord(scopedAccess.access, artifact)) return mcpOutOfScope("Artifact");
    // Agents never change a person's private upload (lib/artifact-visibility.ts).
    const fileAccess = await agentArtifactAccess(companyId, scopedAccess.access.agentId, artifact);
    if (fileAccess === "none") return mcpOutOfScope("Artifact");
    if (fileAccess !== "write") return NextResponse.json({ error: AGENT_PRIVATE_UPLOAD_READ_ONLY }, { status: 403 });
    try {
        const body = await req.json();
        const folderId = body.folderId || null;
        const targetFolder = folderId ? await findActiveFolder(companyId, folderId) : null;
        if (folderId && (!targetFolder || !mcpMayUseRecord(scopedAccess.access, targetFolder))) {
            return NextResponse.json({ error: "Folder not found" }, { status: 404 });
        }
        const { artifact: updatedArtifact, moved } = await moveArtifact(companyId, { agentId: scopedAccess.access.agentId, userId: null }, artifact, {
            folder: targetFolder,
            name: body.name,
        });
        if (!moved) return NextResponse.json({ message: "Artifact already in target location" });
        return NextResponse.json({ artifact: updatedArtifact });
    } catch (error) {
        if (error instanceof StorageFileError) {
            return NextResponse.json({ error: error.message, ...(error.details ?? {}) }, { status: error.status });
        }
        const message = error instanceof Error ? error.message : "Unable to move artifact";
        return NextResponse.json({ error: message }, { status: 500 });
    }
}
