"use client";

import { IconFile, IconX } from "@tabler/icons-react";
import { quickLookAttrs } from "@/lib/file-preview";
import { CHAT_IMAGE_TYPES } from "@/lib/emperor-entities";
import { cn } from "@/lib/utils";

export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export type AttachmentRef = {
    id: string;
    name: string;
    contentType: string;
    sizeBytes: number;
};

export function isAttachmentRef(value: unknown): value is AttachmentRef {
    if (!value || typeof value !== "object") return false;
    const v = value as Record<string, unknown>;
    return typeof v.id === "string" && typeof v.name === "string";
}

/**
 * Renders a file attached to a chat message. Used both for files the user is
 * about to send (onRemove) and files already present on messages (href).
 */
export function AttachmentChip({
    attachment,
    onRemove,
    tone = "dark",
    href,
}: {
    attachment: AttachmentRef;
    onRemove?: () => void;
    tone?: "light" | "dark";
    href?: string;
}) {
    const size = formatBytes(attachment.sizeBytes);
    // A file already on a message: the whole chip opens it in Quick Look, and
    // an image shows itself instead of a file icon.
    if (href && !onRemove) {
        const image = CHAT_IMAGE_TYPES.has(attachment.contentType);
        const fileAttrs = quickLookAttrs({ id: attachment.id, name: attachment.name, contentType: attachment.contentType, sizeBytes: attachment.sizeBytes });
        if (image) {
            return (
                <a href={href} {...fileAttrs} title={attachment.name}
                    className="group block w-fit max-w-[min(100%,20rem)] overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 transition hover:border-zinc-600">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={`/api/ui/artifacts/${attachment.id}/download?disposition=inline`} alt={attachment.name} loading="lazy"
                        className="max-h-72 w-auto max-w-full object-contain transition group-hover:opacity-95" />
                </a>
            );
        }
        return (
            <a href={href} {...fileAttrs}
                className={cn(
                    "group inline-flex min-w-0 max-w-full items-center gap-2.5 rounded-xl border px-3 py-2 no-underline transition-colors",
                    tone === "light"
                        ? "border-emerald-950/20 bg-emerald-950/10 hover:bg-emerald-950/15"
                        : "border-zinc-800 bg-zinc-900 hover:border-zinc-600 hover:bg-zinc-800/80",
                )}>
                <IconFile className={cn("h-5 w-5 shrink-0", tone === "light" ? "text-emerald-950/70" : "text-emerald-400")} />
                <div className="min-w-0">
                    <div className={cn("truncate text-xs font-medium", tone === "light" ? "text-emerald-950" : "text-zinc-100")}>{attachment.name}</div>
                    {size && <div className={cn("text-[10px]", tone === "light" ? "text-emerald-950/60" : "text-zinc-500")}>{size}</div>}
                </div>
            </a>
        );
    }
    return (
        <div
            className={cn(
                "group inline-flex min-w-0 max-w-full items-center gap-2 rounded-lg border px-2.5 py-1.5",
                tone === "light"
                    ? "border-emerald-950/20 bg-emerald-950/10"
                    : "border-zinc-800 bg-zinc-900",
            )}
        >
            <IconFile className={cn("h-4 w-4 shrink-0", tone === "light" ? "text-emerald-950/70" : "text-emerald-400")} />
            <div className="min-w-0">
                <div className={cn("truncate text-xs font-medium", tone === "light" ? "text-emerald-950" : "text-zinc-200")}>
                    {attachment.name}
                </div>
                {size && (
                    <div className={cn("text-[10px]", tone === "light" ? "text-emerald-950/60" : "text-zinc-500")}>{size}</div>
                )}
            </div>
            {onRemove ? (
                <button
                    type="button"
                    onClick={onRemove}
                    aria-label={`Remove ${attachment.name}`}
                    className="shrink-0 rounded-full p-0.5 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-300"
                >
                    <IconX className="h-3.5 w-3.5" />
                </button>
            ) : null}
        </div>
    );
}
