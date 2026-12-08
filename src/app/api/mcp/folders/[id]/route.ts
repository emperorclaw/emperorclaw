import { NextRequest, NextResponse } from "next/server";
import { mcpMayUseRecord, mcpOutOfScope, mcpRouteAccess } from "@/lib/mcp-access";
import { verifyMcpToken } from "@/lib/mcp";
import { db } from "@/db";
import { artifactFolders, artifacts } from "@/db/schema";
import { and, eq, isNull, like, or } from "drizzle-orm";
import { findActiveFolder } from "@/lib/artifact-folders";
import { storageAdapter } from "@/lib/storage";
import { StorageFileError, updateFolder } from "@/lib/storage-files";
import { AGENT_UPLOADS_FOLDER_READ_ONLY } from "@/lib/artifact-visibility-server";
import { isManagedUploadsFolder } from "@/lib/artifact-visibility";

export async function GET(req: NextRequest, context: RouteContext<"/api/mcp/folders/[id]">) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const companyId = auth.companyToken!.companyId;
    const { id: folderId } = await context.params;
    const folder = await findActiveFolder(companyId, folderId);
    if (!folder) {
        return NextResponse.json({ error: "Folder not found" }, { status: 404 });
    }
    const scopedAccess = await mcpRouteAccess(companyId, auth.companyToken!, req.nextUrl.searchParams.get("agentId"));
    if (scopedAccess.response) return scopedAccess.response;
    if (!mcpMayUseRecord(scopedAccess.access, folder)) return mcpOutOfScope("Folder");
    return NextResponse.json({ folder });
}

export async function PATCH(req: NextRequest, context: RouteContext<"/api/mcp/folders/[id]">) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    try {
        const companyId = auth.companyToken!.companyId;
        const { id: folderId } = await context.params;
        const folder = await findActiveFolder(companyId, folderId);
        if (!folder) {
            return NextResponse.json({ error: "Folder not found" }, { status: 404 });
        }
        const scopedAccess = await mcpRouteAccess(companyId, auth.companyToken!, req.nextUrl.searchParams.get("agentId"));
        if (scopedAccess.response) return scopedAccess.response;
        if (!mcpMayUseRecord(scopedAccess.access, folder)) return mcpOutOfScope("Folder");
        if (isManagedUploadsFolder(folder)) {
            return NextResponse.json({ error: AGENT_UPLOADS_FOLDER_READ_ONLY }, { status: 403 });
        }

        const body = await req.json();
        const result = await updateFolder(companyId, scopedAccess.access, { agentId: scopedAccess.access.agentId, userId: null }, folder, {
            name: body.name,
            parentFolderId: body.parentFolderId,
            projectId: body.projectId,
            customerId: body.customerId,
            agentId: body.agentId,
            kind: body.kind,
            metadataJson: body.metadataJson,
        });
        return NextResponse.json({ folder: result }, { status: 200 });
    } catch (error) {
        if (error instanceof StorageFileError) {
            return NextResponse.json({ error: error.message, ...(error.details ?? {}) }, { status: error.status });
        }
        const message = error instanceof Error ? error.message : "Internal Server Error";
        return NextResponse.json({ error: message }, { status: mapErrorStatus(error) });
    }
}

export async function DELETE(req: NextRequest, context: RouteContext<"/api/mcp/folders/[id]">) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    const companyId = auth.companyToken!.companyId;
    const { id: folderId } = await context.params;
    const folder = await findActiveFolder(companyId, folderId);
    if (!folder) {
        return NextResponse.json({ error: "Folder not found" }, { status: 404 });
    }
    const scopedAccess = await mcpRouteAccess(companyId, auth.companyToken!, req.nextUrl.searchParams.get("agentId"));
    if (scopedAccess.response) return scopedAccess.response;
    if (!mcpMayUseRecord(scopedAccess.access, folder)) return mcpOutOfScope("Folder");
    // People's uploads are theirs to delete, never an agent's (lib/artifact-visibility.ts).
    if (isManagedUploadsFolder(folder)) {
        return NextResponse.json({ error: AGENT_UPLOADS_FOLDER_READ_ONLY }, { status: 403 });
    }

    // Collect all artifacts in this folder tree that have a Bunny blob before wiping DB records.
    const matchPattern = `${folder.path}/%`;
    const artifactsToDelete = await db
        .select({ id: artifacts.id, path: artifacts.path, storageKey: artifacts.storageKey })
        .from(artifacts)
        .where(and(
            eq(artifacts.companyId, companyId),
            like(artifacts.path, matchPattern),
            isNull(artifacts.deletedAt),
        ));
    const foldersToDelete = await db
        .select({ path: artifactFolders.path })
        .from(artifactFolders)
        .where(and(
            eq(artifactFolders.companyId, companyId),
            or(eq(artifactFolders.path, folder.path), like(artifactFolders.path, matchPattern)),
            isNull(artifactFolders.deletedAt),
        ));

    // Purge blobs from Bunny. Failures are logged but never block the DB delete.
    await Promise.allSettled(
        artifactsToDelete
            .filter((a) => a.storageKey && a.path)
            .map((a) =>
                storageAdapter.delete({ companyId, logicalPath: a.path! }).catch((err) =>
                    console.warn(`Failed to purge blob for artifact ${a.id}:`, err)
                )
            )
    );
    for (const item of foldersToDelete.sort((a, b) => b.path.length - a.path.length)) {
        try {
            await storageAdapter.removeDirectoryIfEmpty({ companyId, logicalPath: item.path });
        } catch (error) {
            console.warn(`Failed to remove storage folder ${item.path}:`, error);
        }
    }

    const now = new Date();
    await db.transaction(async (tx) => {
        await tx.update(artifactFolders).set({ deletedAt: now }).where(and(
            eq(artifactFolders.id, folder.id),
            eq(artifactFolders.companyId, companyId),
        ));

        await tx.update(artifactFolders).set({ deletedAt: now }).where(and(
            eq(artifactFolders.companyId, companyId),
            like(artifactFolders.path, matchPattern),
        ));

        await tx.update(artifacts).set({ deletedAt: now, storageKey: null, storageUrl: null }).where(and(
            eq(artifacts.companyId, companyId),
            like(artifacts.path, matchPattern),
        ));
    });

    return NextResponse.json({ success: true });
}

function mapErrorStatus(error: unknown) {
    if (error instanceof Error) {
        const normalized = error.message.toLowerCase();
        if (normalized.includes("not found")) {
            return 404;
        }
    }
    return 500;
}
