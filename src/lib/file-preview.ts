/**
 * Quick Look for Storage files: which links point at a file, and how a file
 * is shown in place. Shared by the web app and the iPhone chat bundle.
 */

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const FILE_HREF_PATTERNS = [
    new RegExp(`^emperor://artifact/(${UUID})$`, "i"),
    new RegExp(`^(?:https?://[^/]+)?/artifacts\\?(?:[^#]*&)?artifact=(${UUID})(?:[&#].*)?$`, "i"),
    new RegExp(`^(?:https?://[^/]+)?/artifacts/(${UUID})/?(?:[?#].*)?$`, "i"),
    new RegExp(`^(?:https?://[^/]+)?/api/ui/artifacts/(${UUID})/download(?:[?#].*)?$`, "i"),
];

/**
 * The Storage file a link opens, or null. Links to another host never count:
 * an absolute URL must be on this app's origin when `origin` is given.
 */
export function fileIdFromHref(href: string | null | undefined, origin?: string): string | null {
    if (!href) return null;
    const value = href.trim();
    if (/^https?:\/\//i.test(value) && origin) {
        try { if (new URL(value).origin !== origin) return null; } catch { return null; }
    }
    for (const pattern of FILE_HREF_PATTERNS) {
        const match = pattern.exec(value);
        if (match) return match[1].toLowerCase();
    }
    return null;
}

export type PreviewKind = "image" | "video" | "audio" | "pdf" | "markdown" | "json" | "csv" | "text" | "xlsx" | "docx" | "none";

const TEXT_EXTENSIONS = new Set(["txt", "log", "ts", "tsx", "js", "jsx", "mjs", "py", "rb", "go", "rs", "swift", "java", "kt", "c", "h", "cpp", "css", "scss", "html", "xml", "yaml", "yml", "toml", "ini", "sh", "sql", "env", "tsv"]);

/** How a file is shown in place. SVG is never rendered (it can carry script). */
export function previewKind(file: { contentType?: string | null; name?: string | null }): PreviewKind {
    const type = (file.contentType ?? "").toLowerCase().split(";")[0].trim();
    const name = (file.name ?? "").toLowerCase();
    const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
    if (type === "image/svg+xml" || ext === "svg") return "none";
    if (type.startsWith("image/") || ["png", "jpg", "jpeg", "gif", "webp", "heic", "avif"].includes(ext)) return "image";
    if (type.startsWith("video/") || ["mp4", "mov", "webm", "m4v"].includes(ext)) return "video";
    if (type.startsWith("audio/") || ["mp3", "wav", "m4a", "ogg", "aac", "flac"].includes(ext)) return "audio";
    if (type === "application/pdf" || ext === "pdf") return "pdf";
    if (type.includes("markdown") || ext === "md" || ext === "markdown") return "markdown";
    if (type.includes("json") || ext === "json") return "json";
    if (type.includes("csv") || ext === "csv") return "csv";
    if (ext === "xlsx" || type === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return "xlsx";
    if (ext === "docx" || type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
    if (type.startsWith("text/") || TEXT_EXTENSIONS.has(ext)) return "text";
    return "none";
}

/** Text previews stop here; the rest is a download away. */
export const PREVIEW_TEXT_MAX_BYTES = 2 * 1024 * 1024;

export type QuickLookFile = { id: string; name?: string | null; contentType?: string | null; sizeBytes?: number | null };

/** Attributes that make any link open its file in Quick Look (web) or the native viewer (iPhone). */
export function quickLookAttrs(file: QuickLookFile): Record<string, string> {
    return {
        "data-file-id": file.id,
        ...(file.name ? { "data-file-name": file.name } : {}),
        ...(file.contentType ? { "data-file-type": file.contentType } : {}),
        ...(file.sizeBytes ? { "data-file-size": String(file.sizeBytes) } : {}),
    };
}
