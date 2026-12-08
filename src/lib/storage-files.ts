// Storage operations for MCP callers (agents and operator connections):
// read, upload, replace, move, delete files and create, rename, move, delete
// folders. The native MCP tools (lib/mcp-server/tools/storage.ts) call these;
// the folder PATCH and file move REST routes share updateFolder/moveArtifact.
//
// Every function applies the same rules as the REST routes under
// /api/mcp/artifacts and /api/mcp/folders:
// - project/customer scope of the acting agent (lib/mcp-access.ts): a record
//   outside it reads as "not found", never confirming the id;
// - a person's private chat upload is readable only through a message the
//   agent may read, and never changed (lib/artifact-visibility*.ts);
// - nothing is written into a person's uploads folder or the uploads root;
// - the storage quota and per-file size limit (lib/artifact-quota.ts).

import { createHash } from "node:crypto";
import { and, desc, eq, ilike, isNull, like, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { artifactFolders, artifacts, customers, projects, tasks } from "@/db/schema";
import { logAudit, resolveAgentId } from "@/lib/mcp";
import { mcpMayUseCustomer, mcpMayUseProject, mcpMayUseRecord, mcpRecordCondition, type McpAgentAccess } from "@/lib/mcp-access";
import { AGENT_PRIVATE_UPLOAD_READ_ONLY, AGENT_UPLOADS_FOLDER_READ_ONLY, agentArtifactAccess, agentArtifactCondition } from "@/lib/artifact-visibility-server";
import { agentMayWriteIntoFolder, isManagedUploadsFolder, isReservedFolderKind } from "@/lib/artifact-visibility";
import { buildFolderPath, findActiveFolder, isDescendantPath, sanitizeFolderName } from "@/lib/artifact-folders";
import { moveFolderArtifactBlobs } from "@/lib/folder-artifact-moves";
import { relocateArtifactBlob } from "@/lib/artifact-storage";
import { buildChildPath, deriveArtifactLogicalPath, sanitizePathSegment } from "@/lib/path-utils";
import { sanitizeFilenameSegment } from "@/lib/storage/path-sanitizer";
import { getStorageProviderName, storageAdapter } from "@/lib/storage";
import { prepareArtifactRecord } from "@/lib/artifacts";
import { assertArtifactIngressAllowed } from "@/lib/artifact-quota";

export type ArtifactRow = typeof artifacts.$inferSelect;
export type FolderRow = typeof artifactFolders.$inferSelect;

/** Who is acting: the agent, else the person behind an operator connection, else neither. */
export type StorageActor = { agentId: string | null; userId: string | null };

export class StorageFileError extends Error {
    readonly status: number;
    readonly details: Record<string, unknown> | undefined;
    constructor(message: string, status = 400, details?: Record<string, unknown>) {
        super(message);
        this.name = "StorageFileError";
        this.status = status;
        this.details = details;
    }
}

const FILE_NOT_FOUND = "File not found";
const FOLDER_NOT_FOUND = "Folder not found";

function auditActor(actor: StorageActor): { type: string; id: string | null } {
    if (actor.agentId) return { type: "agent", id: actor.agentId };
    if (actor.userId) return { type: "human", id: actor.userId };
    return { type: "system", id: null };
}

async function audit(companyId: string, actor: StorageActor, action: string, targetType: "artifact" | "artifact_folder", targetId: string, payload: Record<string, unknown>) {
    const who = auditActor(actor);
    try {
        await logAudit(companyId, who.type, who.id, action, targetType, targetId, payload);
    } catch (error) {
        console.warn(`Unable to record ${action} audit entry:`, error);
    }
}

// ─── Public shapes ──────────────────────────────────────────────────────────

/** What a caller sees of a file: never the backing storage key or URL. */
export function publicArtifact(file: ArtifactRow) {
    return {
        id: file.id,
        title: file.title,
        name: file.originalFilename,
        kind: file.kind,
        artifactClass: file.artifactClass,
        importance: file.importance,
        contentType: file.contentType,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
        path: file.path,
        folderId: file.folderId,
        projectId: file.projectId,
        taskId: file.taskId,
        customerId: file.customerId,
        agentId: file.agentId,
        visibility: file.visibility,
        createdByType: file.createdByType,
        metadata: file.metadataJson ?? {},
        createdAt: file.createdAt,
        updatedAt: file.updatedAt,
        shareUrl: `emperor://artifact/${file.id}`,
    };
}

export function publicFolder(folder: FolderRow) {
    return {
        id: folder.id,
        name: folder.name,
        path: folder.path,
        parentFolderId: folder.parentFolderId,
        kind: folder.kind,
        projectId: folder.projectId,
        customerId: folder.customerId,
        agentId: folder.agentId,
        // Agents may not write into a person's uploads folder or the uploads root.
        writable: agentMayWriteIntoFolder(folder),
        createdAt: folder.createdAt,
        updatedAt: folder.updatedAt,
    };
}

// ─── Lookups ────────────────────────────────────────────────────────────────

/**
 * Load a file the caller may read ("read") or change ("write"). Missing,
 * out-of-scope and unreadable private uploads all answer "File not found".
 */
export async function loadArtifactFor(companyId: string, access: McpAgentAccess, artifactId: string, need: "read" | "write"): Promise<ArtifactRow> {
    if (!UUID_RE.test(artifactId)) throw new StorageFileError(FILE_NOT_FOUND, 404);
    const [file] = await db.select().from(artifacts).where(and(
        eq(artifacts.id, artifactId), eq(artifacts.companyId, companyId), isNull(artifacts.deletedAt),
    )).limit(1);
    if (!file || !mcpMayUseRecord(access, file)) throw new StorageFileError(FILE_NOT_FOUND, 404);
    const fileAccess = await agentArtifactAccess(companyId, access.agentId, file);
    if (fileAccess === "none") throw new StorageFileError(FILE_NOT_FOUND, 404);
    if (need === "write" && fileAccess !== "write") throw new StorageFileError(AGENT_PRIVATE_UPLOAD_READ_ONLY, 403);
    return file;
}

export async function loadFolderFor(companyId: string, access: McpAgentAccess, folderId: string): Promise<FolderRow> {
    const folder = UUID_RE.test(folderId) ? await findActiveFolder(companyId, folderId) : null;
    if (!folder || !mcpMayUseRecord(access, folder)) throw new StorageFileError(FOLDER_NOT_FOUND, 404);
    return folder;
}

/** "Clients/ Acme /Reports/" → "Clients/Acme/Reports"; "" and "/" are the root. */
export function normalizeFolderPath(input: string): string {
    return input.split("/").map((segment) => sanitizePathSegment(segment)).filter(Boolean).join("/");
}

export async function findFolderByPath(companyId: string, access: McpAgentAccess, path: string): Promise<FolderRow | null> {
    const normalized = normalizeFolderPath(path);
    if (!normalized) return null;
    const [folder] = await db.select().from(artifactFolders).where(and(
        eq(artifactFolders.companyId, companyId), eq(artifactFolders.path, normalized), isNull(artifactFolders.deletedAt),
    )).limit(1);
    if (!folder || !mcpMayUseRecord(access, folder)) return null;
    return folder;
}

/**
 * The folder a write targets: by id, else by path (each missing level created
 * when `create`), else the root (null). Throws when it is not writable.
 */
export async function resolveTargetFolder(
    companyId: string,
    access: McpAgentAccess,
    actor: StorageActor,
    ref: { folderId?: string | null; folderPath?: string | null; create?: boolean; projectId?: string | null; customerId?: string | null },
): Promise<FolderRow | null> {
    let folder: FolderRow | null = null;
    if (ref.folderId) {
        folder = await loadFolderFor(companyId, access, ref.folderId);
    } else if (ref.folderPath && normalizeFolderPath(ref.folderPath)) {
        folder = await findFolderByPath(companyId, access, ref.folderPath);
        if (!folder) {
            if (!ref.create) throw new StorageFileError(`No folder at path "${normalizeFolderPath(ref.folderPath)}"`, 404);
            folder = await ensureFolderPath(companyId, access, actor, ref.folderPath, { projectId: ref.projectId, customerId: ref.customerId });
        }
    }
    if (!agentMayWriteIntoFolder(folder)) throw new StorageFileError(AGENT_UPLOADS_FOLDER_READ_ONLY, 403);
    return folder;
}

// ─── Folders ────────────────────────────────────────────────────────────────

async function assertProject(companyId: string, access: McpAgentAccess, projectId: string): Promise<typeof projects.$inferSelect> {
    const [project] = UUID_RE.test(projectId) ? await db.select().from(projects).where(and(
        eq(projects.id, projectId), eq(projects.companyId, companyId), isNull(projects.deletedAt),
    )).limit(1) : [];
    if (!project || !mcpMayUseProject(access, project.id)) throw new StorageFileError("Project not found", 404);
    return project;
}

async function assertCustomer(companyId: string, access: McpAgentAccess, customerId: string): Promise<string> {
    const [customer] = UUID_RE.test(customerId) ? await db.select({ id: customers.id }).from(customers).where(and(
        eq(customers.id, customerId), eq(customers.companyId, companyId), isNull(customers.deletedAt),
    )).limit(1) : [];
    if (!customer || !mcpMayUseCustomer(access, customer.id)) throw new StorageFileError("Customer not found", 404);
    return customer.id;
}

/**
 * Create one folder under `parentFolderId` (root when null). Idempotent: an
 * existing folder at the same path is returned with `created: false`.
 */
export async function createFolder(
    companyId: string,
    access: McpAgentAccess,
    actor: StorageActor,
    input: { name: string; parentFolderId?: string | null; projectId?: string | null; customerId?: string | null; kind?: string | null },
): Promise<{ folder: FolderRow; created: boolean }> {
    const name = sanitizeFolderName(input.name);
    if (!name) throw new StorageFileError("Folder name is required");
    if (isReservedFolderKind(input.kind)) throw new StorageFileError("That folder kind is reserved for Emperor's upload folders");
    const parent = input.parentFolderId ? await loadFolderFor(companyId, access, input.parentFolderId) : null;
    if (!agentMayWriteIntoFolder(parent)) throw new StorageFileError(AGENT_UPLOADS_FOLDER_READ_ONLY, 403);
    const project = input.projectId ? await assertProject(companyId, access, input.projectId) : null;
    const customerId = input.customerId ? await assertCustomer(companyId, access, input.customerId) : project?.customerId ?? null;

    const path = buildFolderPath(parent?.path ?? null, name);
    const [existing] = await db.select().from(artifactFolders).where(and(
        eq(artifactFolders.companyId, companyId), eq(artifactFolders.path, path), isNull(artifactFolders.deletedAt),
    )).limit(1);
    if (existing) {
        if (!mcpMayUseRecord(access, existing)) throw new StorageFileError("A folder outside your scope already exists at this path", 409, { path });
        return { folder: existing, created: false };
    }

    await storageAdapter.ensureDirectory({ companyId, logicalPath: path });
    // artifact_folders' self-reference widens insert().returning()'s type; the row is a FolderRow.
    const inserted = await db.insert(artifactFolders).values({
        companyId,
        customerId,
        projectId: project?.id ?? null,
        agentId: actor.agentId,
        parentFolderId: parent?.id ?? null,
        name,
        path,
        kind: input.kind || "folder",
        metadataJson: {},
        createdByType: "mcp",
        // created_by_id references users: only a person is recorded here.
        createdById: actor.agentId ? null : actor.userId,
    }).returning();
    const [folder] = inserted as FolderRow[];
    await audit(companyId, actor, "create_folder", "artifact_folder", folder.id, { path });
    return { folder, created: true };
}

/** Create every missing level of `path` ("A/B/C"); returns the deepest folder (null for the root). */
export async function ensureFolderPath(
    companyId: string,
    access: McpAgentAccess,
    actor: StorageActor,
    path: string,
    scope: { projectId?: string | null; customerId?: string | null } = {},
): Promise<FolderRow | null> {
    const segments = normalizeFolderPath(path).split("/").filter(Boolean);
    let parent: FolderRow | null = null;
    for (const segment of segments) {
        const { folder } = await createFolder(companyId, access, actor, {
            name: segment,
            parentFolderId: parent?.id ?? null,
            // Levels created here carry the scope; folders that already exist are left as they are.
            projectId: scope.projectId ?? null,
            customerId: scope.customerId ?? null,
        });
        parent = folder;
    }
    return parent;
}

/**
 * Rename and/or move a folder (parentFolderId: undefined keeps it, null moves
 * it to the root), moving every file and subfolder beneath it.
 */
export async function updateFolder(
    companyId: string,
    access: McpAgentAccess,
    actor: StorageActor,
    folder: FolderRow,
    input: {
        name?: string | null;
        parentFolderId?: string | null;
        projectId?: string | null;
        customerId?: string | null;
        agentId?: string | null;
        kind?: string | null;
        metadataJson?: unknown;
    },
): Promise<FolderRow> {
    if (isManagedUploadsFolder(folder)) throw new StorageFileError(AGENT_UPLOADS_FOLDER_READ_ONLY, 403);
    if (isReservedFolderKind(input.kind)) throw new StorageFileError("That folder kind is reserved for Emperor's upload folders");
    const newName = input.name ? sanitizeFolderName(input.name) : folder.name;
    if (!newName) throw new StorageFileError("Folder name cannot be empty");

    const targetParentId = input.parentFolderId === undefined ? folder.parentFolderId : input.parentFolderId;
    const parentFolder = targetParentId ? await findActiveFolder(companyId, targetParentId) : null;
    if (targetParentId && (!parentFolder || !mcpMayUseRecord(access, parentFolder))) throw new StorageFileError("Parent folder not found", 404);
    if (!agentMayWriteIntoFolder(parentFolder)) throw new StorageFileError(AGENT_UPLOADS_FOLDER_READ_ONLY, 403);

    const folderPath = folder.path;
    if (parentFolder && isDescendantPath(parentFolder.path, folderPath)) {
        throw new StorageFileError("Cannot move a folder inside its own subtree");
    }

    const projectId = input.projectId === undefined ? undefined : input.projectId === null ? null : (await assertProject(companyId, access, input.projectId)).id;
    const customerId = input.customerId === undefined ? undefined : input.customerId === null ? null : await assertCustomer(companyId, access, input.customerId);
    const agentId = input.agentId === undefined ? undefined : input.agentId ? await resolveAgentId(companyId, input.agentId) : null;

    const newPath = buildFolderPath(parentFolder?.path ?? null, newName);
    const pathChanged = newPath !== folderPath;
    if (pathChanged) {
        const [collision] = await db.select({ id: artifactFolders.id }).from(artifactFolders).where(and(
            eq(artifactFolders.companyId, companyId), eq(artifactFolders.path, newPath), isNull(artifactFolders.deletedAt),
        )).limit(1);
        if (collision) throw new StorageFileError("A folder already exists at this path", 409, { existingFolder: { id: collision.id, path: newPath } });
    }

    const affectedArtifacts = pathChanged
        ? await db.select({
            id: artifacts.id, path: artifacts.path, storageKey: artifacts.storageKey, storageUrl: artifacts.storageUrl,
            contentType: artifacts.contentType, sizeBytes: artifacts.sizeBytes, sha256: artifacts.sha256,
        }).from(artifacts).where(and(
            eq(artifacts.companyId, companyId), like(artifacts.path, `${folderPath}/%`), isNull(artifacts.deletedAt),
        ))
        : [];
    const descendantFolders = pathChanged
        ? await db.select({ path: artifactFolders.path }).from(artifactFolders).where(and(
            eq(artifactFolders.companyId, companyId), like(artifactFolders.path, `${folderPath}/%`), isNull(artifactFolders.deletedAt),
        ))
        : [];
    const movedArtifacts = pathChanged
        ? await moveFolderArtifactBlobs({ companyId, artifacts: affectedArtifacts, fromPrefix: folderPath, toPrefix: newPath })
        : [];

    const updated = await db.transaction(async (tx) => {
        const [row] = await tx.update(artifactFolders).set({
            name: newName,
            parentFolderId: parentFolder?.id ?? null,
            path: newPath,
            metadataJson: input.metadataJson ?? folder.metadataJson,
            projectId: projectId === undefined ? folder.projectId : projectId,
            customerId: customerId === undefined ? folder.customerId : customerId,
            agentId: agentId === undefined ? folder.agentId : agentId,
            updatedAt: new Date(),
        }).where(and(eq(artifactFolders.id, folder.id), eq(artifactFolders.companyId, companyId))).returning();

        if (pathChanged) {
            // Rebase descendants by prefix (not regexp_replace, which would treat
            // the old path as a pattern and could match mid-path).
            await tx.update(artifactFolders).set({
                path: sql`${newPath} || substr(${artifactFolders.path}, ${folderPath.length + 1})`,
            }).where(and(eq(artifactFolders.companyId, companyId), like(artifactFolders.path, `${folderPath}/%`)));
            for (const moved of movedArtifacts) {
                await tx.update(artifacts).set({
                    path: moved.nextLogicalPath,
                    storageKey: moved.storageKey,
                    storageUrl: moved.storageUrl,
                    sizeBytes: moved.sizeBytes,
                    sha256: moved.sha256,
                    contentType: moved.contentType,
                    updatedAt: new Date(),
                }).where(and(eq(artifacts.id, moved.id), eq(artifacts.companyId, companyId)));
            }
        }
        return row;
    });

    if (pathChanged) {
        const oldPaths = [folderPath, ...descendantFolders.map((item) => item.path)];
        for (const oldPath of oldPaths) {
            await storageAdapter.ensureDirectory({ companyId, logicalPath: `${newPath}${oldPath.slice(folderPath.length)}` });
        }
        for (const oldPath of oldPaths.sort((a, b) => b.length - a.length)) {
            await storageAdapter.removeDirectoryIfEmpty({ companyId, logicalPath: oldPath });
        }
    }
    await audit(companyId, actor, "update_folder", "artifact_folder", folder.id, { fromPath: folderPath, toPath: newPath });
    return updated;
}

/** Delete a folder only when nothing is left in it, so no file is lost by accident. */
export async function deleteEmptyFolder(companyId: string, actor: StorageActor, folder: FolderRow): Promise<void> {
    if (isManagedUploadsFolder(folder)) throw new StorageFileError(AGENT_UPLOADS_FOLDER_READ_ONLY, 403);
    const [{ files }] = await db.select({ files: sql<number>`count(*)::int` }).from(artifacts).where(and(
        eq(artifacts.companyId, companyId), isNull(artifacts.deletedAt),
        or(eq(artifacts.folderId, folder.id), like(artifacts.path, `${folder.path}/%`)),
    ));
    const [{ folders }] = await db.select({ folders: sql<number>`count(*)::int` }).from(artifactFolders).where(and(
        eq(artifactFolders.companyId, companyId), isNull(artifactFolders.deletedAt),
        or(eq(artifactFolders.parentFolderId, folder.id), like(artifactFolders.path, `${folder.path}/%`)),
    ));
    if (files > 0 || folders > 0) {
        throw new StorageFileError("Folder is not empty: move or delete its files and subfolders first", 409, { files, folders });
    }
    await db.update(artifactFolders).set({ deletedAt: new Date() }).where(and(
        eq(artifactFolders.id, folder.id), eq(artifactFolders.companyId, companyId),
    ));
    try {
        await storageAdapter.removeDirectoryIfEmpty({ companyId, logicalPath: folder.path });
    } catch (error) {
        console.warn(`Failed to remove storage folder ${folder.path}:`, error);
    }
    await audit(companyId, actor, "delete_folder", "artifact_folder", folder.id, { path: folder.path });
}

/**
 * A folder's subfolders and files (root when `folder` is null). With a search
 * and no folder, searches folder names/paths and file titles/names everywhere.
 */
export async function listFolderContents(
    companyId: string,
    access: McpAgentAccess,
    folder: FolderRow | null,
    options: { search?: string | null; limit?: number } = {},
) {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const search = options.search?.trim() || null;
    const everywhere = !folder && Boolean(search);
    const folderScope = mcpRecordCondition(access, { projectId: artifactFolders.projectId, customerId: artifactFolders.customerId });
    const fileScope = mcpRecordCondition(access, { projectId: artifacts.projectId, customerId: artifacts.customerId });

    const folderConditions: (SQL | undefined)[] = [
        eq(artifactFolders.companyId, companyId), isNull(artifactFolders.deletedAt), folderScope,
        everywhere ? undefined : folder ? eq(artifactFolders.parentFolderId, folder.id) : isNull(artifactFolders.parentFolderId),
        search ? or(ilike(artifactFolders.name, `%${search}%`), ilike(artifactFolders.path, `%${search}%`)) : undefined,
    ];
    const fileConditions: (SQL | undefined)[] = [
        eq(artifacts.companyId, companyId), isNull(artifacts.deletedAt), fileScope,
        agentArtifactCondition(companyId, access.agentId, undefined, { hideOtherPrivateUploads: true }),
        everywhere ? undefined : folder ? eq(artifacts.folderId, folder.id) : isNull(artifacts.folderId),
        search ? or(ilike(artifacts.title, `%${search}%`), ilike(artifacts.originalFilename, `%${search}%`)) : undefined,
    ];

    const [folderRows, fileRows] = await Promise.all([
        db.select().from(artifactFolders).where(and(...folderConditions)).orderBy(artifactFolders.path).limit(limit),
        db.select().from(artifacts).where(and(...fileConditions)).orderBy(desc(artifacts.updatedAt)).limit(limit),
    ]);
    return {
        folder: folder ? publicFolder(folder) : null,
        folders: folderRows.map(publicFolder),
        files: fileRows.map(publicArtifact),
        truncated: folderRows.length === limit || fileRows.length === limit,
    };
}

// ─── Files ──────────────────────────────────────────────────────────────────

async function pathTaken(companyId: string, logicalPath: string, exceptId?: string): Promise<string | null> {
    const [row] = await db.select({ id: artifacts.id }).from(artifacts).where(and(
        eq(artifacts.companyId, companyId), eq(artifacts.path, logicalPath), isNull(artifacts.deletedAt),
        exceptId ? sql`${artifacts.id} <> ${exceptId}::uuid` : undefined,
    )).limit(1);
    return row?.id ?? null;
}

/** "report.pdf" → "report (2).pdf", the first name free in the folder. */
async function freeFilename(companyId: string, folder: FolderRow | null, filename: string): Promise<string> {
    const dot = filename.lastIndexOf(".");
    const stem = dot > 0 ? filename.slice(0, dot) : filename;
    const ext = dot > 0 ? filename.slice(dot) : "";
    for (let n = 2; n < 1000; n++) {
        const candidate = `${stem} (${n})${ext}`;
        if (!(await pathTaken(companyId, buildChildPath(folder?.path ?? null, candidate)))) return candidate;
    }
    throw new StorageFileError("Unable to find a free file name in that folder", 409);
}

export type NewArtifactInput = {
    filename: string;
    data: Buffer;
    contentType?: string | null;
    folder: FolderRow | null;
    projectId?: string | null;
    taskId?: string | null;
    customerId?: string | null;
    title?: string | null;
    kind?: string | null;
    artifactClass?: string | null;
    importance?: string | null;
    metadataJson?: Record<string, unknown> | null;
    /** What to do when a file already has this name in the folder. Default "error". */
    ifExists?: "error" | "replace" | "rename";
};

/** Store a new file. With ifExists "replace" the existing file's content is replaced instead (same id). */
export async function storeNewArtifact(
    companyId: string,
    access: McpAgentAccess,
    actor: StorageActor,
    input: NewArtifactInput,
): Promise<{ artifact: ArtifactRow; replaced: boolean }> {
    const folder = input.folder;
    if (!agentMayWriteIntoFolder(folder)) throw new StorageFileError(AGENT_UPLOADS_FOLDER_READ_ONLY, 403);
    if (folder && !mcpMayUseRecord(access, folder)) throw new StorageFileError(FOLDER_NOT_FOUND, 404);

    let project = input.projectId ? await assertProject(companyId, access, input.projectId) : null;
    let taskId: string | null = null;
    if (input.taskId) {
        const [task] = UUID_RE.test(input.taskId) ? await db.select({ id: tasks.id, projectId: tasks.projectId }).from(tasks).where(and(
            eq(tasks.id, input.taskId), eq(tasks.companyId, companyId), isNull(tasks.deletedAt),
        )).limit(1) : [];
        if (!task || !mcpMayUseProject(access, task.projectId)) throw new StorageFileError("Task not found", 404);
        if (project && task.projectId !== project.id) throw new StorageFileError("Task does not belong to the specified project");
        taskId = task.id;
        // A file attached to a task belongs to that task's project.
        project ??= await assertProject(companyId, access, task.projectId);
    }
    const projectId = project?.id ?? null;
    const customerId = project?.customerId ?? (input.customerId ? await assertCustomer(companyId, access, input.customerId) : null);
    if (!mcpMayUseRecord(access, { projectId, customerId })) throw new StorageFileError("Project/customer is outside this agent's scope", 403);

    let filename = sanitizeFilenameSegment(input.filename);
    if (!filename) throw new StorageFileError("A file name is required");
    let logicalPath = buildChildPath(folder?.path ?? null, filename);
    const existingId = await pathTaken(companyId, logicalPath);
    if (existingId) {
        const mode = input.ifExists ?? "error";
        if (mode === "replace") {
            const existing = await loadArtifactFor(companyId, access, existingId, "write");
            const artifact = await replaceArtifactContent(companyId, actor, existing, {
                data: input.data, contentType: input.contentType, title: input.title, metadataJson: input.metadataJson,
            });
            return { artifact, replaced: true };
        }
        if (mode === "rename") {
            filename = await freeFilename(companyId, folder, filename);
            logicalPath = buildChildPath(folder?.path ?? null, filename);
        } else {
            throw new StorageFileError(
                "A file with this name already exists in that folder. Pass ifExists \"replace\" to update it, \"rename\" to keep both, or use replace_artifact.",
                409,
                { artifactId: existingId, path: logicalPath },
            );
        }
    }

    await assertArtifactIngressAllowed({ companyId, incomingSizeBytes: input.data.length });
    const contentType = input.contentType || guessContentType(filename);
    const uploadResult = await storageAdapter.upload({ companyId, logicalPath, data: input.data, contentType });
    try {
        const prepared = prepareArtifactRecord({
            kind: input.kind || defaultKind(contentType),
            artifactClass: input.artifactClass,
            importance: input.importance,
            title: input.title || filename,
            contentType: uploadResult.contentType,
            storageProvider: getStorageProviderName(),
            storageUrl: uploadResult.storageUrl,
            storageKey: uploadResult.storageKey,
            originalFilename: filename,
            sha256: uploadResult.checksum,
            sizeBytes: uploadResult.sizeBytes,
            metadataJson: input.metadataJson ?? {},
        });
        const [artifact] = await db.insert(artifacts).values({
            companyId,
            projectId,
            taskId,
            folderId: folder?.id ?? null,
            customerId,
            agentId: actor.agentId,
            path: logicalPath,
            ...prepared,
            createdByType: actor.agentId ? "agent" : actor.userId ? "human" : "agent",
            createdById: actor.agentId ?? actor.userId,
            visibility: "private",
        }).returning();
        await audit(companyId, actor, "upload_artifact", "artifact", artifact.id, { path: logicalPath, folderId: folder?.id ?? null, projectId, taskId });
        return { artifact, replaced: false };
    } catch (error) {
        await storageAdapter.delete({ companyId, logicalPath }).catch((cleanupError) => {
            console.warn("Unable to clean up failed MCP artifact upload:", cleanupError);
        });
        throw error;
    }
}

/** Replace a file's bytes in place (same id and path); title/metadata optional. */
export async function replaceArtifactContent(
    companyId: string,
    actor: StorageActor,
    file: ArtifactRow,
    input: { data: Buffer; contentType?: string | null; title?: string | null; metadataJson?: Record<string, unknown> | null },
): Promise<ArtifactRow> {
    const logicalPath = deriveArtifactLogicalPath(file, companyId);
    await assertArtifactIngressAllowed({ companyId, incomingSizeBytes: input.data.length, replacingArtifactSizeBytes: file.sizeBytes });
    const contentType = input.contentType || file.contentType || "application/octet-stream";
    const uploadResult = await storageAdapter.upload({ companyId, logicalPath, data: input.data, contentType });
    const [updated] = await db.update(artifacts).set({
        path: logicalPath,
        storageProvider: getStorageProviderName(),
        storageKey: uploadResult.storageKey,
        storageUrl: uploadResult.storageUrl,
        sizeBytes: uploadResult.sizeBytes,
        sha256: uploadResult.checksum,
        contentType: uploadResult.contentType,
        // Extracted text described the old bytes.
        contentText: null,
        previewText: null,
        title: input.title || file.title,
        metadataJson: input.metadataJson ?? file.metadataJson,
        updatedAt: new Date(),
    }).where(and(eq(artifacts.id, file.id), eq(artifacts.companyId, companyId))).returning();
    await audit(companyId, actor, "replace_artifact", "artifact", file.id, { path: logicalPath, sizeBytes: uploadResult.sizeBytes });
    return updated;
}

/** Change a file's title, class, importance or metadata without touching its bytes. */
export async function updateArtifactDetails(
    companyId: string,
    actor: StorageActor,
    file: ArtifactRow,
    input: { title?: string | null; artifactClass?: string | null; importance?: string | null; metadataJson?: Record<string, unknown> | null },
): Promise<ArtifactRow> {
    const prepared = prepareArtifactRecord({
        kind: file.kind,
        artifactClass: input.artifactClass ?? file.artifactClass,
        importance: input.importance ?? file.importance,
        contentType: file.contentType,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
    });
    const [updated] = await db.update(artifacts).set({
        title: input.title || file.title,
        artifactClass: prepared.artifactClass,
        importance: prepared.importance,
        metadataJson: input.metadataJson ?? file.metadataJson,
        updatedAt: new Date(),
    }).where(and(eq(artifacts.id, file.id), eq(artifacts.companyId, companyId))).returning();
    await audit(companyId, actor, "update_artifact", "artifact", file.id, { title: updated.title });
    return updated;
}

/**
 * Move a file to `folder` (root when null) and/or rename it. Refuses (409)
 * when another file already has the target path, rather than overwriting it.
 */
export async function moveArtifact(
    companyId: string,
    actor: StorageActor,
    file: ArtifactRow,
    target: { folder: FolderRow | null; name?: string | null },
): Promise<{ artifact: ArtifactRow; moved: boolean }> {
    if (!agentMayWriteIntoFolder(target.folder)) throw new StorageFileError(AGENT_UPLOADS_FOLDER_READ_ONLY, 403);
    const name = sanitizePathSegment(target.name || file.originalFilename || file.title || file.id);
    if (!name) throw new StorageFileError("File name cannot be empty");
    const folderId = target.folder?.id ?? null;
    const nextPath = buildChildPath(target.folder?.path ?? null, name);
    const currentPath = deriveArtifactLogicalPath(file, companyId);
    if (nextPath === currentPath && file.folderId === folderId) return { artifact: file, moved: false };
    if (nextPath !== currentPath) {
        const taken = await pathTaken(companyId, nextPath, file.id);
        if (taken) throw new StorageFileError("Another file already has that name in the target folder", 409, { artifactId: taken, path: nextPath });
    }

    const { uploadResult } = await relocateArtifactBlob({ companyId, artifact: file, nextLogicalPath: nextPath });
    const [updated] = await db.update(artifacts).set({
        folderId,
        path: nextPath,
        storageKey: uploadResult?.storageKey ?? file.storageKey,
        storageUrl: uploadResult?.storageUrl ?? file.storageUrl,
        sizeBytes: uploadResult?.sizeBytes ?? file.sizeBytes,
        sha256: uploadResult?.checksum ?? file.sha256,
        contentType: uploadResult?.contentType ?? file.contentType,
        originalFilename: target.name ? name : file.originalFilename,
        updatedAt: new Date(),
    }).where(and(eq(artifacts.id, file.id), eq(artifacts.companyId, companyId))).returning();
    await audit(companyId, actor, "move_artifact", "artifact", file.id, { fromPath: currentPath, toPath: nextPath, folderId });
    return { artifact: updated, moved: true };
}

/**
 * Remove a file from Storage. The record is soft-deleted and its bytes are
 * kept, so an admin can still recover it; purge drops the bytes too.
 */
export async function deleteArtifact(companyId: string, actor: StorageActor, file: ArtifactRow, options: { purge?: boolean } = {}): Promise<void> {
    if (options.purge && file.storageKey) {
        await storageAdapter.delete({ companyId, logicalPath: deriveArtifactLogicalPath(file, companyId) }).catch((error) => {
            console.warn("Unable to purge artifact from storage:", error);
        });
    }
    await db.update(artifacts).set({
        deletedAt: new Date(),
        ...(options.purge ? { storageKey: null, storageUrl: null } : {}),
    }).where(and(eq(artifacts.id, file.id), eq(artifacts.companyId, companyId)));
    await audit(companyId, actor, "delete_artifact", "artifact", file.id, { path: file.path, purgeStorage: Boolean(options.purge) });
}

/** The bytes behind a file. A record with only extracted text returns that text. */
export async function readArtifactBytes(companyId: string, file: ArtifactRow): Promise<{ buffer: Buffer; contentType: string }> {
    if (file.storageKey || file.path) {
        try {
            const download = await storageAdapter.download({ companyId, logicalPath: deriveArtifactLogicalPath(file, companyId) });
            return { buffer: download.buffer, contentType: file.contentType || download.contentType || "application/octet-stream" };
        } catch (error) {
            if (!file.contentText) throw error;
        }
    }
    if (file.contentText) return { buffer: Buffer.from(file.contentText, "utf8"), contentType: "text/plain; charset=utf-8" };
    throw new StorageFileError("This file has no stored content", 409);
}

/** Check the stored bytes against the record's size and checksum. */
export async function verifyArtifact(companyId: string, file: ArtifactRow) {
    if (!file.storageKey || !file.path) {
        return { ok: false, artifactId: file.id, error: "File has no stored bytes" };
    }
    try {
        const blob = await storageAdapter.download({ companyId, logicalPath: file.path });
        const sha256 = createHash("sha256").update(blob.buffer).digest("hex").toUpperCase();
        const ok = blob.sizeBytes === file.sizeBytes && sha256 === file.sha256.toUpperCase();
        return {
            ok, artifactId: file.id, sizeBytes: blob.sizeBytes, sha256,
            expectedSizeBytes: file.sizeBytes, expectedSha256: file.sha256,
            error: ok ? null : "Stored bytes do not match the file record",
        };
    } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        return { ok: false, artifactId: file.id, error: code === "ENOENT" ? "The stored bytes are missing" : "Unable to read the stored bytes" };
    }
}

// ─── Content types ──────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EXTENSION_TYPES: Record<string, string> = {
    txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv", tsv: "text/tab-separated-values",
    html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript", ts: "text/plain",
    json: "application/json", xml: "application/xml", yaml: "application/yaml", yml: "application/yaml", svg: "image/svg+xml",
    pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
    mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
    zip: "application/zip", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function guessContentType(filename: string): string {
    const ext = filename.toLowerCase().split(".").pop() ?? "";
    return EXTENSION_TYPES[ext] ?? "application/octet-stream";
}

function defaultKind(contentType: string): string {
    if (contentType.startsWith("image/")) return "image";
    if (contentType.startsWith("audio/")) return "audio";
    if (contentType.startsWith("video/")) return "video";
    return "document";
}

const TEXT_TYPES = /^(text\/|application\/(json|ld\+json|xml|yaml|x-yaml|javascript|x-sh|sql|csv|x-ndjson|graphql)|image\/svg\+xml)/i;
const TEXT_EXTENSIONS = new Set(["txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "ndjson", "xml", "yaml", "yml", "html", "htm", "css", "js", "mjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java", "sh", "sql", "log", "ini", "toml", "env", "svg"]);

export function isTextContent(contentType: string | null | undefined, filename?: string | null): boolean {
    if (contentType && TEXT_TYPES.test(contentType)) return true;
    const ext = filename?.toLowerCase().split(".").pop();
    return Boolean(ext && TEXT_EXTENSIONS.has(ext));
}
