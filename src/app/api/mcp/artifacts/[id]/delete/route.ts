import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken, logAudit } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { mcpMayUseRecord, mcpOutOfScope, mcpRouteAccess } from "@/lib/mcp-access";
import { AGENT_PRIVATE_UPLOAD_READ_ONLY, agentArtifactAccess } from "@/lib/artifact-visibility-server";
import { db } from "@/db";
import { artifacts } from "@/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { storageAdapter } from "@/lib/storage";
import { deriveArtifactLogicalPath } from "@/lib/path-utils";

export async function DELETE(req: NextRequest, context: RouteContext<"/api/mcp/artifacts/[id]/delete">) {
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

    const artifactIdValue = artifact.id as string;
    const deleteContent = req.nextUrl.searchParams.get("purgeStorage") !== "false";
    if (deleteContent && artifact.storageKey) {
        const logicalPath = deriveArtifactLogicalPath(artifact, companyId);
        try {
            await storageAdapter.delete({ companyId, logicalPath });
        } catch (error) {
            console.warn("Unable to purge artifact from storage:", error);
        }
    }

    const now = new Date();
    await db.update(artifacts).set({
        deletedAt: now,
        storageUrl: deleteContent ? null : artifact.storageUrl,
        storageKey: deleteContent ? null : artifact.storageKey,
    }).where(and(
        eq(artifacts.id, artifactIdValue),
        eq(artifacts.companyId, companyId),
    ));

    await logAudit(companyId, "agent", null, "delete_artifact", "artifact", artifactIdValue, {
            purgeStorage: deleteContent,
        });

    return NextResponse.json({ success: true });
}
