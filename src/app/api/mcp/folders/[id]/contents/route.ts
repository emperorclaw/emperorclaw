import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { mcpMayUseRecord, mcpOutOfScope, mcpRecordCondition, mcpRouteAccess } from "@/lib/mcp-access";
import { agentArtifactCondition } from "@/lib/artifact-visibility-server";
import { db } from "@/db";
import { artifactFolders, artifacts, projects, customers, tasks } from "@/db/schema";
import { and, eq, isNull, desc, ilike } from "drizzle-orm";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const companyId = auth.companyToken!.companyId;
    const { id: folderId } = await params;
    const folder = await db.select().from(artifactFolders).where(and(
        eq(artifactFolders.companyId, companyId),
        eq(artifactFolders.id, folderId),
        isNull(artifactFolders.deletedAt),
    )).limit(1);

    if (folder.length === 0) {
        return NextResponse.json({ error: "Folder not found" }, { status: 404 });
    }

    const [currentFolder] = folder;
    // Folder ids are not secret: the caller's scope decides what it may open
    // and which entries it sees inside.
    const scoped = await mcpRouteAccess(companyId, auth.companyToken!, req.nextUrl.searchParams.get("agentId"));
    if (scoped.response) return scoped.response;
    if (!mcpMayUseRecord(scoped.access, currentFolder)) return mcpOutOfScope("Folder");
    const folderScope = mcpRecordCondition(scoped.access, { projectId: artifactFolders.projectId, customerId: artifactFolders.customerId });
    const artifactScope = mcpRecordCondition(scoped.access, { projectId: artifacts.projectId, customerId: artifacts.customerId });
    const { searchParams } = new URL(req.url);
    const limit = Math.min(Math.max(parseInt(searchParams.get("limit") || "100", 10), 1), 500);
    const query = searchParams.get("search");

    const folderRows = await db.select({
        id: artifactFolders.id,
        name: artifactFolders.name,
        path: artifactFolders.path,
        metadataJson: artifactFolders.metadataJson,
        createdAt: artifactFolders.createdAt,
    }).from(artifactFolders).where(and(
        eq(artifactFolders.companyId, companyId),
        eq(artifactFolders.parentFolderId, currentFolder.id),
        isNull(artifactFolders.deletedAt),
        folderScope,
    )).orderBy(artifactFolders.name);

    const artifactConditions = [
        eq(artifacts.companyId, companyId),
        eq(artifacts.folderId, currentFolder.id),
        isNull(artifacts.deletedAt),
    ];
    if (artifactScope) artifactConditions.push(artifactScope);
    // A person's private upload only when attached to a message this agent may read.
    artifactConditions.push(agentArtifactCondition(companyId, scoped.access.agentId));
    if (query) {
        artifactConditions.push(ilike(artifacts.title, `%${query}%`));
    }

    const artifactRows = await db.select({
        id: artifacts.id,
        title: artifacts.title,
        kind: artifacts.kind,
        artifactClass: artifacts.artifactClass,
        importance: artifacts.importance,
        sizeBytes: artifacts.sizeBytes,
        contentType: artifacts.contentType,
        storageProvider: artifacts.storageProvider,
        storageKey: artifacts.storageKey,
        originalFilename: artifacts.originalFilename,
        createdAt: artifacts.createdAt,
        projectId: projects.id,
        projectGoal: projects.goal,
        customerId: customers.id,
        customerName: customers.name,
        taskId: tasks.id,
        taskType: tasks.taskType,
    }).from(artifacts)
        .leftJoin(projects, eq(projects.id, artifacts.projectId))
        .leftJoin(customers, eq(customers.id, projects.customerId))
        .leftJoin(tasks, eq(tasks.id, artifacts.taskId))
        .where(and(...artifactConditions))
        .orderBy(desc(artifacts.createdAt))
        .limit(limit);

    return NextResponse.json({
        folder: currentFolder,
        folders: folderRows,
        artifacts: artifactRows,
    });
}
