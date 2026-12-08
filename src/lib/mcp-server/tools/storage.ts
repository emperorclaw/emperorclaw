import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, desc, eq, ilike, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { artifacts } from "@/db/schema";
import { jsonResult, errorResult } from "../result";
import { mcpAccessForAgent, mcpRecordCondition } from "@/lib/mcp-access";
import { agentArtifactCondition } from "@/lib/artifact-visibility-server";
import {
    StorageFileError,
    createFolder,
    deleteArtifact,
    deleteEmptyFolder,
    ensureFolderPath,
    findFolderByPath,
    isTextContent,
    listFolderContents,
    loadArtifactFor,
    loadFolderFor,
    moveArtifact,
    normalizeFolderPath,
    publicArtifact,
    publicFolder,
    readArtifactBytes,
    replaceArtifactContent,
    resolveTargetFolder,
    storeNewArtifact,
    updateArtifactDetails,
    updateFolder,
    verifyArtifact,
    type StorageActor,
} from "@/lib/storage-files";

/** Inline reads: text is returned in pages of characters, binaries up to a byte cap. */
const TEXT_PAGE_DEFAULT = 50_000;
const TEXT_PAGE_MAX = 400_000;
const INLINE_BYTES_DEFAULT = 4 * 1024 * 1024;
const INLINE_BYTES_MAX = 10 * 1024 * 1024;
/** Images an MCP client can show and a model can look at. */
const VIEWABLE_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const ARTIFACT_CLASSES = ["working_file", "deliverable", "source_document", "proof", "template", "export_bundle"] as const;
const IMPORTANCE = ["operational", "record", "canonical"] as const;

function storageError(error: unknown) {
    if (error instanceof StorageFileError) {
        return { ...jsonResult({ error: error.message, status: error.status, ...(error.details ?? {}) }), isError: true };
    }
    return errorResult(error);
}

/** Text (UTF-8) or base64 (a data: URL is accepted too) → bytes, plus a content type from a data: URL. */
function decodeContent(content: string | undefined, contentBase64: string | undefined): { data: Buffer; dataUrlType: string | null } {
    if ((content === undefined) === (contentBase64 === undefined)) {
        throw new StorageFileError("Pass exactly one of content (text) or contentBase64 (binary)");
    }
    if (content !== undefined) return { data: Buffer.from(content, "utf8"), dataUrlType: null };
    const match = /^data:([^;,]+)?(?:;[^,]*)?;base64,/i.exec(contentBase64!);
    const cleaned = contentBase64!.slice(match ? match[0].length : 0).replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(cleaned)) throw new StorageFileError("contentBase64 is not valid base64");
    return { data: Buffer.from(cleaned, "base64"), dataUrlType: match?.[1] ?? null };
}

export function registerStorageTools(
    server: McpServer,
    companyId: string,
    callerAgentId?: string | null,
    operatorUserId: string | null = null,
) {
    const actor: StorageActor = { agentId: callerAgentId ?? null, userId: callerAgentId ? null : operatorUserId };
    const access = () => mcpAccessForAgent(companyId, callerAgentId ?? null);
    const folderRefShape = {
        folderId: z.string().optional().describe("Target folder id (from list_folder_contents / create_folder)"),
        folderPath: z.string().max(1000).optional().describe('Target folder path instead of an id, e.g. "Clients/Acme/Reports"; "" or "/" is the root'),
    };

    server.registerTool("list_storage_files", {
        title: "List Storage Files",
        description: "Find uploaded files, reports, and photos. Returns real IDs and shareUrl; send a standalone [label](shareUrl) in message text for an Open/Download card and image preview. Filter by search text, folder, project or task. Does not grant access or list private human uploads, except a chat upload attached to a message you can read. To browse folder by folder use list_folder_contents; to read a file use read_artifact; to add one use upload_artifact.",
        inputSchema: {
            search: z.string().max(200).optional(),
            folderId: z.string().optional().describe("Only files directly in this folder"),
            projectId: z.string().optional(),
            taskId: z.string().optional(),
            limit: z.number().int().min(1).max(100).default(30),
        },
    }, async ({ search, folderId, projectId, taskId, limit }) => {
        try {
            // Files of projects/customers outside the bound agent's scope are not listed.
            const scope = mcpRecordCondition(await access(), { projectId: artifacts.projectId, customerId: artifacts.customerId });
            const files = await db.select({
                id: artifacts.id, title: artifacts.title, name: artifacts.originalFilename,
                contentType: artifacts.contentType, sizeBytes: artifacts.sizeBytes,
                kind: artifacts.kind, path: artifacts.path, folderId: artifacts.folderId,
                projectId: artifacts.projectId, taskId: artifacts.taskId, updatedAt: artifacts.updatedAt,
            }).from(artifacts).where(and(
                eq(artifacts.companyId, companyId), isNull(artifacts.deletedAt),
                // A person's private upload only when attached to a message this agent may read.
                agentArtifactCondition(companyId, callerAgentId ?? null, undefined, { hideOtherPrivateUploads: true }),
                search ? or(ilike(artifacts.title, `%${search}%`), ilike(artifacts.originalFilename, `%${search}%`)) : undefined,
                folderId ? eq(artifacts.folderId, folderId) : undefined,
                projectId ? eq(artifacts.projectId, projectId) : undefined,
                taskId ? eq(artifacts.taskId, taskId) : undefined,
                scope,
            )).orderBy(desc(artifacts.updatedAt)).limit(limit);
            return jsonResult({ files: files.map(file => ({ ...file, shareUrl: `emperor://artifact/${file.id}` })) });
        } catch (error) {
            return storageError(error);
        }
    });

    server.registerTool("list_folder_contents", {
        title: "List Folder Contents",
        description: "Browse Storage: the subfolders and files of one folder (by folderId or folderPath), or of the root when neither is given. With search and no folder, searches folder names/paths and file names across all of Storage. Use it before creating folders so you reuse the existing structure.",
        inputSchema: {
            ...folderRefShape,
            search: z.string().max(200).optional(),
            limit: z.number().int().min(1).max(500).optional().describe("Per list (folders, files); default 100"),
        },
    }, async ({ folderId, folderPath, search, limit }) => {
        try {
            const scoped = await access();
            let folder = null;
            if (folderId) folder = await loadFolderFor(companyId, scoped, folderId);
            else if (folderPath && normalizeFolderPath(folderPath)) {
                folder = await findFolderByPath(companyId, scoped, folderPath);
                if (!folder) throw new StorageFileError(`No folder at path "${normalizeFolderPath(folderPath)}"`, 404);
            }
            return jsonResult(await listFolderContents(companyId, scoped, folder, { search, limit }));
        } catch (error) {
            return storageError(error);
        }
    });

    server.registerTool("get_artifact", {
        title: "Get Storage File",
        description: "Details of one Storage file (artifact): name, title, type, size, sha256, folder and path, project/task links, class, importance, metadata and shareUrl. Does not return the content: use read_artifact for that.",
        inputSchema: { artifactId: z.string() },
    }, async ({ artifactId }) => {
        try {
            const scoped = await access();
            const file = await loadArtifactFor(companyId, scoped, artifactId, "read");
            const folder = file.folderId ? await loadFolderFor(companyId, scoped, file.folderId).catch(() => null) : null;
            return jsonResult({ artifact: publicArtifact(file), folder: folder ? publicFolder(folder) : null });
        } catch (error) {
            return storageError(error);
        }
    });

    server.registerTool("read_artifact", {
        title: "Read / Download Storage File",
        description: "Download a Storage file's content. Text files (txt, md, csv, json, html, code...) come back as text, in pages: pass offset to continue where truncated says. PNG/JPEG/GIF/WebP come back as an image you can look at. Other files (PDF, Office, audio, zip...) come back as an embedded resource blob, or as base64 text with format \"base64\"; maxBytes caps the size (default 4 MB, max 10 MB). Extracted text, when Emperor has it, is included for binaries.",
        inputSchema: {
            artifactId: z.string(),
            format: z.enum(["auto", "text", "base64"]).optional().describe("auto (default) picks text, image or blob by type; text forces UTF-8 text; base64 returns the bytes as base64 text"),
            offset: z.number().int().min(0).optional().describe("Text only: first character to return (default 0)"),
            maxChars: z.number().int().min(1).max(TEXT_PAGE_MAX).optional().describe(`Text only: characters to return (default ${TEXT_PAGE_DEFAULT})`),
            maxBytes: z.number().int().min(1).max(INLINE_BYTES_MAX).optional().describe("Binary only: refuse files larger than this (default 4 MB)"),
        },
    }, async ({ artifactId, format = "auto", offset = 0, maxChars = TEXT_PAGE_DEFAULT, maxBytes = INLINE_BYTES_DEFAULT }) => {
        try {
            const file = await loadArtifactFor(companyId, await access(), artifactId, "read");
            const info = publicArtifact(file);
            const asText = format === "text" || (format === "auto" && isTextContent(file.contentType, file.originalFilename ?? file.title));
            if (!asText && file.sizeBytes > maxBytes) {
                return storageError(new StorageFileError(
                    `File is ${file.sizeBytes} bytes, over maxBytes (${maxBytes}). Raise maxBytes (max ${INLINE_BYTES_MAX}), or share it in chat with its shareUrl.`,
                    413,
                    { artifact: info, contentText: file.contentText ? file.contentText.slice(0, TEXT_PAGE_DEFAULT) : null },
                ));
            }
            const { buffer, contentType } = await readArtifactBytes(companyId, file);
            const mimeType = contentType.split(";")[0].trim().toLowerCase();

            if (asText) {
                const text = buffer.toString("utf8");
                const page = text.slice(offset, offset + maxChars);
                const nextOffset = offset + page.length < text.length ? offset + page.length : null;
                return {
                    content: [
                        { type: "text" as const, text: JSON.stringify({ artifact: info, totalChars: text.length, offset, returnedChars: page.length, truncated: nextOffset !== null, nextOffset }, null, 2) },
                        { type: "text" as const, text: page },
                    ],
                };
            }
            if (format === "base64") {
                return jsonResult({ artifact: info, contentType: mimeType, encoding: "base64", contentBase64: buffer.toString("base64") });
            }
            const header = { type: "text" as const, text: JSON.stringify({ artifact: info, contentType: mimeType, sizeBytes: buffer.length }, null, 2) };
            const extracted = file.contentText ? [{ type: "text" as const, text: `Extracted text:\n${file.contentText.slice(0, TEXT_PAGE_DEFAULT)}` }] : [];
            if (VIEWABLE_IMAGES.has(mimeType)) {
                return { content: [header, { type: "image" as const, data: buffer.toString("base64"), mimeType }, ...extracted] };
            }
            return {
                content: [
                    header,
                    { type: "resource" as const, resource: { uri: `emperor://artifact/${file.id}`, mimeType, blob: buffer.toString("base64") } },
                    ...extracted,
                ],
            };
        } catch (error) {
            return storageError(error);
        }
    });

    server.registerTool("verify_artifact", {
        title: "Verify Storage File",
        description: "Check that a Storage file's stored bytes match its recorded size and sha256 (for important deliverables after upload_artifact or replace_artifact). Returns ok and both values; never the bytes.",
        inputSchema: { artifactId: z.string() },
    }, async ({ artifactId }) => {
        try {
            const file = await loadArtifactFor(companyId, await access(), artifactId, "read");
            return jsonResult(await verifyArtifact(companyId, file));
        } catch (error) {
            return storageError(error);
        }
    });

    server.registerTool("upload_artifact", {
        title: "Upload Storage File",
        description: "Upload a file to Emperor Storage. Pass content (UTF-8 text: markdown, csv, json, html, code...) or contentBase64 (any binary, a data: URL works too). Put it in a folder by folderId or folderPath (\"Clients/Acme/Reports\"; createFolders creates missing levels); never dump related files in the root. When a file with that name already exists there, ifExists decides: error (default), replace (new content, same id) or rename (keeps both). Returns the artifact with its id and shareUrl; share it in chat as a standalone [name](shareUrl) link.",
        inputSchema: {
            name: z.string().min(1).max(255).describe('File name with extension, e.g. "q3-report.pdf"'),
            content: z.string().optional().describe("Text content (UTF-8)"),
            contentBase64: z.string().optional().describe("Binary content as base64 (or a data: URL)"),
            contentType: z.string().max(200).optional().describe("MIME type; guessed from the extension when omitted"),
            ...folderRefShape,
            createFolders: z.boolean().optional().describe("With folderPath: create missing folder levels (default true)"),
            title: z.string().max(500).optional().describe("Display title (default: the file name)"),
            projectId: z.string().optional(),
            taskId: z.string().optional().describe("Attach to a task (its project is used)"),
            customerId: z.string().optional(),
            kind: z.string().max(100).optional().describe("Free-form kind, e.g. report, invoice, image (default from the type)"),
            artifactClass: z.enum(ARTIFACT_CLASSES).optional(),
            importance: z.enum(IMPORTANCE).optional(),
            metadata: z.record(z.string(), z.unknown()).optional(),
            ifExists: z.enum(["error", "replace", "rename"]).optional(),
        },
    }, async (args) => {
        try {
            const scoped = await access();
            const { data, dataUrlType } = decodeContent(args.content, args.contentBase64);
            const folder = await resolveTargetFolder(companyId, scoped, actor, {
                folderId: args.folderId, folderPath: args.folderPath, create: args.createFolders !== false,
                projectId: args.projectId, customerId: args.customerId,
            });
            const { artifact, replaced } = await storeNewArtifact(companyId, scoped, actor, {
                filename: args.name,
                data,
                contentType: args.contentType || dataUrlType,
                folder,
                projectId: args.projectId,
                taskId: args.taskId,
                customerId: args.customerId,
                title: args.title,
                kind: args.kind,
                artifactClass: args.artifactClass,
                importance: args.importance,
                metadataJson: args.metadata,
                ifExists: args.ifExists,
            });
            return jsonResult({ uploaded: !replaced, replaced, artifact: publicArtifact(artifact), folder: folder ? publicFolder(folder) : null });
        } catch (error) {
            return storageError(error);
        }
    });

    server.registerTool("replace_artifact", {
        title: "Replace / Edit Storage File",
        description: "Update an existing Storage file in place (same id, path and share link): new content (content or contentBase64) and/or a new title, class, importance or metadata. Prefer this over uploading a duplicate. To rename or move it use move_artifacts.",
        inputSchema: {
            artifactId: z.string(),
            content: z.string().optional(),
            contentBase64: z.string().optional(),
            contentType: z.string().max(200).optional(),
            title: z.string().max(500).optional(),
            artifactClass: z.enum(ARTIFACT_CLASSES).optional(),
            importance: z.enum(IMPORTANCE).optional(),
            metadata: z.record(z.string(), z.unknown()).optional().describe("Replaces the stored metadata"),
        },
    }, async (args) => {
        try {
            let file = await loadArtifactFor(companyId, await access(), args.artifactId, "write");
            const hasContent = args.content !== undefined || args.contentBase64 !== undefined;
            if (!hasContent && !args.title && !args.artifactClass && !args.importance && !args.metadata) {
                throw new StorageFileError("Nothing to change: pass content/contentBase64, title, artifactClass, importance or metadata");
            }
            if (hasContent) {
                const { data, dataUrlType } = decodeContent(args.content, args.contentBase64);
                file = await replaceArtifactContent(companyId, actor, file, {
                    data, contentType: args.contentType || dataUrlType, title: args.title, metadataJson: args.metadata,
                });
            }
            if (args.artifactClass || args.importance || (!hasContent && (args.title || args.metadata))) {
                file = await updateArtifactDetails(companyId, actor, file, {
                    title: args.title, artifactClass: args.artifactClass, importance: args.importance, metadataJson: args.metadata,
                });
            }
            return jsonResult({ artifact: publicArtifact(file), contentReplaced: hasContent });
        } catch (error) {
            return storageError(error);
        }
    });

    server.registerTool("move_artifacts", {
        title: "Move / Rename Storage Files",
        description: "Organize Storage: move one or more files into a folder (folderId, or folderPath which is created if missing; folderPath \"\" or \"/\" is the root), and/or rename a single file with newName. A file already at the target with the same name is never overwritten: that file is reported as a conflict. Returns a result per file.",
        inputSchema: {
            artifactIds: z.array(z.string()).min(1).max(100),
            ...folderRefShape,
            newName: z.string().min(1).max(255).optional().describe("New file name (only with exactly one artifactId)"),
        },
    }, async ({ artifactIds, folderId, folderPath, newName }) => {
        try {
            if (newName && artifactIds.length !== 1) throw new StorageFileError("newName renames one file: pass exactly one artifactId");
            const keepFolder = folderId === undefined && folderPath === undefined;
            if (keepFolder && !newName) throw new StorageFileError("Pass folderId, folderPath or newName");
            const scoped = await access();
            const target = keepFolder ? undefined : await resolveTargetFolder(companyId, scoped, actor, { folderId, folderPath, create: true });
            const results = [];
            for (const id of [...new Set(artifactIds)]) {
                try {
                    const file = await loadArtifactFor(companyId, scoped, id, "write");
                    const folder = target !== undefined ? target : file.folderId ? await loadFolderFor(companyId, scoped, file.folderId) : null;
                    const { artifact, moved } = await moveArtifact(companyId, actor, file, { folder, name: newName });
                    results.push({ artifactId: id, ok: true, moved, path: artifact.path, folderId: artifact.folderId, name: artifact.originalFilename });
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    results.push({ artifactId: id, ok: false, error: message, ...(error instanceof StorageFileError ? error.details ?? {} : {}) });
                }
            }
            const failed = results.filter((r) => !r.ok).length;
            return { ...jsonResult({ moved: results.filter((r) => r.ok && r.moved).length, failed, results }), ...(failed === results.length ? { isError: true } : {}) };
        } catch (error) {
            return storageError(error);
        }
    });

    server.registerTool("delete_artifact", {
        title: "Delete Storage File",
        description: "Remove a file from Storage. It disappears from every list; its bytes are kept so an admin can recover it unless purge is true. Never delete a file a person uploaded to chat (refused), and confirm with the person before deleting anything they did not ask you to.",
        inputSchema: {
            artifactId: z.string(),
            purge: z.boolean().optional().describe("Also erase the stored bytes (cannot be undone). Default false."),
        },
    }, async ({ artifactId, purge }) => {
        try {
            const file = await loadArtifactFor(companyId, await access(), artifactId, "write");
            await deleteArtifact(companyId, actor, file, { purge: purge === true });
            return jsonResult({ deleted: true, artifactId: file.id, path: file.path, purged: purge === true });
        } catch (error) {
            return storageError(error);
        }
    });

    server.registerTool("create_folder", {
        title: "Create Storage Folder",
        description: "Create a Storage folder: name under parentFolderId (root when omitted), or a whole path (\"Clients/Acme/Reports\") whose missing levels are all created. Idempotent: an existing folder at that path is returned with created false. Check list_folder_contents first and reuse the existing structure.",
        inputSchema: {
            name: z.string().min(1).max(255).optional().describe("One folder name (no slashes)"),
            parentFolderId: z.string().optional(),
            path: z.string().max(1000).optional().describe("Full folder path instead of name/parentFolderId"),
            projectId: z.string().optional().describe("Link the new folder to a project"),
            customerId: z.string().optional().describe("Link the new folder to a customer"),
        },
    }, async ({ name, parentFolderId, path, projectId, customerId }) => {
        try {
            if (Boolean(name) === Boolean(path)) throw new StorageFileError("Pass either name (with optional parentFolderId) or path");
            const scoped = await access();
            if (path) {
                const normalized = normalizeFolderPath(path);
                if (!normalized) throw new StorageFileError("path must name at least one folder");
                const existed = await findFolderByPath(companyId, scoped, normalized);
                const folder = await ensureFolderPath(companyId, scoped, actor, normalized, { projectId, customerId });
                return jsonResult({ created: !existed, folder: folder ? publicFolder(folder) : null });
            }
            const { folder, created } = await createFolder(companyId, scoped, actor, { name: name!, parentFolderId, projectId, customerId });
            return jsonResult({ created, folder: publicFolder(folder) });
        } catch (error) {
            return storageError(error);
        }
    });

    server.registerTool("update_folder", {
        title: "Rename / Move Storage Folder",
        description: "Rename a Storage folder and/or move it under another folder (parentFolderId; null moves it to the root). Everything inside moves with it. Can also link it to a project or customer (null unlinks).",
        inputSchema: {
            folderId: z.string(),
            name: z.string().min(1).max(255).optional(),
            parentFolderId: z.string().nullable().optional(),
            projectId: z.string().nullable().optional(),
            customerId: z.string().nullable().optional(),
        },
    }, async ({ folderId, name, parentFolderId, projectId, customerId }) => {
        try {
            if (name === undefined && parentFolderId === undefined && projectId === undefined && customerId === undefined) {
                throw new StorageFileError("Pass name, parentFolderId, projectId or customerId");
            }
            const scoped = await access();
            const folder = await loadFolderFor(companyId, scoped, folderId);
            const updated = await updateFolder(companyId, scoped, actor, folder, { name, parentFolderId, projectId, customerId });
            return jsonResult({ folder: publicFolder(updated), previousPath: folder.path });
        } catch (error) {
            return storageError(error);
        }
    });

    server.registerTool("delete_folder", {
        title: "Delete Storage Folder",
        description: "Delete an empty Storage folder. A folder that still holds files or subfolders is refused with their counts: move or delete them first (move_artifacts, delete_artifact), so nothing is lost by accident.",
        inputSchema: { folderId: z.string() },
    }, async ({ folderId }) => {
        try {
            const folder = await loadFolderFor(companyId, await access(), folderId);
            await deleteEmptyFolder(companyId, actor, folder);
            return jsonResult({ deleted: true, folderId: folder.id, path: folder.path });
        } catch (error) {
            return storageError(error);
        }
    });
}
