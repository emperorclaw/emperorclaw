"use client";

/**
 * Quick Look for Storage files. Any link to a file (data-file-id, or an href
 * that points at one) opens here, over the page, instead of a new tab on the
 * Files page: space or Esc closes, the arrows step through the other files on
 * the page. ⌘/Ctrl-click still opens the link itself.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { IconChevronLeft, IconChevronRight, IconDownload, IconFile, IconFolderOpen, IconLoader2, IconX } from "@tabler/icons-react";
import { MarkdownRenderer } from "@/components/markdown-renderer";
import { formatBytes } from "@/components/chat-attachments";
import { fileIdFromHref, previewKind, PREVIEW_TEXT_MAX_BYTES, type PreviewKind, type QuickLookFile } from "@/lib/file-preview";

export type { QuickLookFile };
import { parseCsv } from "@/lib/record-csv";
import { cn } from "@/lib/utils";

const XlsxViewer = dynamic(() => import("@extend-ai/react-xlsx").then((m) => m.XlsxViewer), { ssr: false });
const DocxViewer = dynamic(() => import("@extend-ai/react-docx").then((m) => m.ReactDocxViewer), { ssr: false });

type QuickLookApi = { open: (file: QuickLookFile, siblings?: QuickLookFile[]) => void };
const QuickLookContext = createContext<QuickLookApi | null>(null);

/** Open a file in Quick Look; null outside the provider (then follow the link). */
export function useQuickLook(): QuickLookApi | null {
    return useContext(QuickLookContext);
}

function fileFromLink(link: HTMLAnchorElement): QuickLookFile | null {
    const id = link.dataset.fileId || fileIdFromHref(link.getAttribute("href"), window.location.origin);
    if (!id) return null;
    const size = Number(link.dataset.fileSize);
    return { id, name: link.dataset.fileName ?? null, contentType: link.dataset.fileType ?? null, sizeBytes: Number.isFinite(size) && size > 0 ? size : null };
}

/** Every file linked on the page, in reading order, once each. */
function filesOnPage(): QuickLookFile[] {
    const seen = new Set<string>();
    const files: QuickLookFile[] = [];
    for (const link of document.querySelectorAll<HTMLAnchorElement>("a[href]")) {
        if (link.closest("[data-quick-look]")) continue;
        const file = fileFromLink(link);
        if (!file || seen.has(file.id)) continue;
        seen.add(file.id);
        files.push(file);
    }
    return files;
}

export function QuickLookProvider({ children }: { children: React.ReactNode }) {
    const [state, setState] = useState<{ files: QuickLookFile[]; index: number; closing?: boolean } | null>(null);
    const closeTimer = useRef<number | undefined>(undefined);
    useEffect(() => () => window.clearTimeout(closeTimer.current), []);
    // Leave the way it came: the closing state plays the exit, then unmounts.
    // Opening another file meanwhile cancels the exit.
    const close = useCallback(() => {
        setState((s) => (s ? { ...s, closing: true } : s));
        window.clearTimeout(closeTimer.current);
        closeTimer.current = window.setTimeout(() => setState(null), 160);
    }, []);
    const open = useCallback((file: QuickLookFile, siblings?: QuickLookFile[]) => {
        window.clearTimeout(closeTimer.current);
        const files = siblings?.length ? siblings : [file];
        const index = Math.max(0, files.findIndex((f) => f.id === file.id));
        setState({ files: index >= 0 && files[index]?.id === file.id ? files : [file, ...files], index });
    }, []);
    const api = useMemo(() => ({ open }), [open]);

    // One listener for every file link in the app, whoever rendered it.
    useEffect(() => {
        const onClick = (event: MouseEvent) => {
            if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            const link = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
            if (!link || link.closest("[data-quick-look]") || link.hasAttribute("download")) return;
            const file = fileFromLink(link);
            if (!file) return;
            event.preventDefault();
            const siblings = filesOnPage();
            const merged = siblings.map((f) => (f.id === file.id ? { ...f, ...stripEmpty(file) } : f));
            open(file, merged.some((f) => f.id === file.id) ? merged : [file]);
        };
        document.addEventListener("click", onClick, true);
        return () => document.removeEventListener("click", onClick, true);
    }, [open]);

    return (
        <QuickLookContext.Provider value={api}>
            {children}
            {state && (
                <QuickLookOverlay
                    files={state.files}
                    index={state.index}
                    onIndex={(index) => setState((s) => (s ? { ...s, index } : s))}
                    closing={Boolean(state.closing)}
                    onClose={close}
                />
            )}
        </QuickLookContext.Provider>
    );
}

function stripEmpty(file: QuickLookFile): QuickLookFile {
    return Object.fromEntries(Object.entries(file).filter(([, v]) => v !== null && v !== undefined && v !== "")) as QuickLookFile;
}

type Detail = { id: string; name: string; contentType: string; sizeBytes: number | null };
type Body =
    | { state: "loading" }
    | { state: "error" }
    | { state: "none"; reason: "type" | "size" }
    | { state: "url"; kind: "image" | "video" | "audio" | "pdf"; url: string }
    | { state: "bytes"; kind: "xlsx" | "docx"; bytes: ArrayBuffer }
    | { state: "text"; kind: "markdown" | "json" | "csv" | "text"; text: string };

function QuickLookOverlay({ files, index, closing, onIndex, onClose }: { files: QuickLookFile[]; index: number; closing: boolean; onIndex: (i: number) => void; onClose: () => void }) {
    const t = useTranslations("quickLook");
    const file = files[index];
    const [detail, setDetail] = useState<Detail>(() => toDetail(file));
    const [body, setBody] = useState<Body>({ state: "loading" });
    const closeRef = useRef<HTMLButtonElement>(null);
    const returnFocus = useRef<Element | null>(null);

    useEffect(() => {
        returnFocus.current = document.activeElement;
        closeRef.current?.focus();
        const overflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        return () => {
            document.body.style.overflow = overflow;
            (returnFocus.current as HTMLElement | null)?.focus?.();
        };
    }, []);

    // Load the file: details first (name, type, size), then its content.
    useEffect(() => {
        let cancelled = false;
        let objectUrl: string | null = null;
        setDetail(toDetail(file));
        setBody({ state: "loading" });
        (async () => {
            try {
                let current = toDetail(file);
                const res = await fetch(`/api/ui/artifacts/${file.id}`, { cache: "no-store" });
                if (res.ok) {
                    const { artifact } = await res.json() as { artifact: { title?: string; originalFilename?: string; contentType?: string; sizeBytes?: number } };
                    current = {
                        id: file.id,
                        name: artifact.originalFilename || artifact.title || current.name,
                        contentType: artifact.contentType || current.contentType,
                        sizeBytes: artifact.sizeBytes ?? current.sizeBytes,
                    };
                } else if (res.status === 403 || res.status === 404) {
                    throw new Error(String(res.status));
                }
                if (cancelled) return;
                setDetail(current);
                const kind: PreviewKind = previewKind({ contentType: current.contentType, name: current.name });
                if (kind === "none") { setBody({ state: "none", reason: "type" }); return; }
                const textKind = kind === "markdown" || kind === "json" || kind === "csv" || kind === "text";
                if (textKind && (current.sizeBytes ?? 0) > PREVIEW_TEXT_MAX_BYTES) { setBody({ state: "none", reason: "size" }); return; }
                const download = await fetch(`/api/ui/artifacts/${file.id}/download?disposition=inline`, { cache: "no-store" });
                if (!download.ok) throw new Error(String(download.status));
                if (textKind) {
                    let text = await download.text();
                    if (kind === "json") { try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* show as is */ } }
                    if (!cancelled) setBody({ state: "text", kind, text });
                    return;
                }
                const blob = await download.blob();
                if (cancelled) return;
                if (kind === "xlsx" || kind === "docx") { setBody({ state: "bytes", kind, bytes: await blob.arrayBuffer() }); return; }
                // Re-type the blob so a PDF or video renders even when stored loosely.
                objectUrl = URL.createObjectURL(new Blob([blob], { type: current.contentType || blob.type }));
                setBody({ state: "url", kind, url: objectUrl });
            } catch {
                if (!cancelled) setBody({ state: "error" });
            }
        })();
        return () => {
            cancelled = true;
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [file]);

    const go = useCallback((delta: number) => {
        if (files.length < 2) return;
        onIndex((index + delta + files.length) % files.length);
    }, [files.length, index, onIndex]);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            const typing = target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT|VIDEO|AUDIO)$/.test(target.tagName));
            if (event.key === "Escape" || (event.key === " " && !typing)) { event.preventDefault(); onClose(); }
            else if (event.key === "ArrowRight" && !typing) { event.preventDefault(); go(1); }
            else if (event.key === "ArrowLeft" && !typing) { event.preventDefault(); go(-1); }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [go, onClose]);

    const meta = [formatBytes(detail.sizeBytes ?? 0), typeLabel(detail)].filter(Boolean).join(" · ");
    const downloadHref = `/api/ui/artifacts/${file.id}/download`;

    return createPortal(
        <div
            data-quick-look
            role="dialog"
            aria-modal="true"
            aria-label={detail.name}
            data-state={closing ? "closed" : "open"}
            className="ec-scrim force-dark fixed inset-0 z-[200] flex flex-col bg-black/85 text-foreground backdrop-blur-2xl data-[state=closed]:pointer-events-none"
            onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
        >
            <header className="flex shrink-0 items-center gap-3 px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3 sm:px-6">
                <button ref={closeRef} type="button" onClick={onClose} aria-label={t("close")}
                    className="grid size-8 shrink-0 place-items-center rounded-full bg-white/10 text-zinc-200 transition active:scale-[0.97] hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40">
                    <IconX className="size-4" />
                </button>
                <div className="min-w-0 flex-1 text-center">
                    <div className="truncate text-sm font-medium text-white">{detail.name}</div>
                    <div className="truncate text-[11px] text-zinc-400">
                        {meta}{files.length > 1 && <>{meta ? " · " : ""}{t("position", { index: index + 1, total: files.length })}</>}
                    </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                    <Link href={`/artifacts?artifact=${file.id}`} onClick={onClose} title={t("showInFiles")} aria-label={t("showInFiles")}
                        className="grid size-8 place-items-center rounded-full bg-white/10 text-zinc-200 transition active:scale-[0.97] hover:bg-white/20">
                        <IconFolderOpen className="size-4" />
                    </Link>
                    <a href={downloadHref} download title={t("download")} aria-label={t("download")}
                        className="grid size-8 place-items-center rounded-full bg-white/10 text-zinc-200 transition active:scale-[0.97] hover:bg-white/20">
                        <IconDownload className="size-4" />
                    </a>
                </div>
            </header>

            <div className="relative flex min-h-0 flex-1 items-center justify-center px-3 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-16"
                onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
                {files.length > 1 && (
                    <>
                        <NavButton side="left" label={t("previous")} onClick={() => go(-1)} />
                        <NavButton side="right" label={t("next")} onClick={() => go(1)} />
                    </>
                )}
                <div key={file.id} data-state={closing ? "closed" : "open"} className="ec-materialize ec-materialize-lg flex h-full w-full max-w-6xl items-center justify-center">
                    <PreviewBody body={body} detail={detail} downloadHref={downloadHref} />
                </div>
            </div>
        </div>,
        document.body,
    );
}

function NavButton({ side, label, onClick }: { side: "left" | "right"; label: string; onClick: () => void }) {
    const Icon = side === "left" ? IconChevronLeft : IconChevronRight;
    return (
        <button type="button" onClick={onClick} aria-label={label}
            className={cn("absolute top-1/2 z-10 hidden size-10 -translate-y-1/2 place-items-center rounded-full bg-white/10 text-zinc-100 backdrop-blur transition active:scale-[0.97] hover:bg-white/20 sm:grid",
                side === "left" ? "left-3" : "right-3")}>
            <Icon className="size-5" />
        </button>
    );
}

function PreviewBody({ body, detail, downloadHref }: { body: Body; detail: Detail; downloadHref: string }) {
    const t = useTranslations("quickLook");
    const sheet = "h-full w-full overflow-auto rounded-2xl bg-zinc-950 shadow-2xl shadow-black/60 ring-1 ring-white/10";
    switch (body.state) {
        case "loading":
            return <IconLoader2 className="size-7 animate-spin text-zinc-400" aria-label={t("loading")} />;
        case "url":
            if (body.kind === "image") {
                return (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={body.url} alt={detail.name} className="max-h-full max-w-full rounded-lg object-contain shadow-2xl shadow-black/60" />
                );
            }
            if (body.kind === "video") return <video src={body.url} controls autoPlay playsInline className="max-h-full max-w-full rounded-xl bg-black shadow-2xl shadow-black/60" />;
            if (body.kind === "audio") {
                return (
                    <div className="flex w-full max-w-md flex-col items-center gap-5 rounded-2xl bg-zinc-900/80 p-8 ring-1 ring-white/10">
                        <IconFile className="size-12 text-zinc-500" />
                        <div className="max-w-full truncate text-sm text-zinc-200">{detail.name}</div>
                        <audio src={body.url} controls autoPlay className="w-full" />
                    </div>
                );
            }
            return <iframe src={body.url} title={detail.name} className="h-full w-full rounded-xl bg-white shadow-2xl shadow-black/60" />;
        case "bytes":
            return (
                <div className={cn(sheet, "bg-white")}>
                    {body.kind === "xlsx"
                        ? <XlsxViewer file={body.bytes} readOnly height="100%" rounded={false} />
                        : <DocxViewer file={body.bytes} className="h-full w-full" />}
                </div>
            );
        case "text":
            if (body.kind === "markdown") {
                return <div className={cn(sheet, "max-w-3xl px-6 py-8 sm:px-12")}><MarkdownRenderer content={body.text} /></div>;
            }
            if (body.kind === "csv") return <CsvSheet text={body.text} className={sheet} />;
            return <pre className={cn(sheet, "max-w-4xl whitespace-pre-wrap break-words p-6 font-mono text-[13px] leading-relaxed text-zinc-200")}>{body.text}</pre>;
        default:
            return (
                <div className="flex flex-col items-center gap-4 text-center">
                    <div className="grid size-20 place-items-center rounded-3xl bg-white/5 ring-1 ring-white/10">
                        <IconFile className="size-9 text-zinc-400" />
                    </div>
                    <div className="space-y-1">
                        <div className="max-w-sm truncate text-sm font-medium text-zinc-100">{detail.name}</div>
                        <div className="text-xs text-zinc-500">
                            {body.state === "error" ? t("failed") : body.reason === "size" ? t("tooLarge") : t("noPreview")}
                        </div>
                    </div>
                    {body.state !== "error" && (
                        <a href={downloadHref} download className="inline-flex items-center gap-2 rounded-full bg-white px-4 py-1.5 text-sm font-medium text-zinc-900 transition hover:bg-zinc-200">
                            <IconDownload className="size-4" /> {t("download")}
                        </a>
                    )}
                </div>
            );
    }
}

function CsvSheet({ text, className }: { text: string; className: string }) {
    const rows = useMemo(() => parseCsv(text).slice(0, 1000), [text]);
    const [head, ...rest] = rows;
    return (
        <div className={className}>
            <table className="w-full border-collapse text-left text-[13px]">
                {head && (
                    <thead className="sticky top-0 bg-zinc-900">
                        <tr>{head.map((cell, i) => <th key={i} className="whitespace-nowrap border-b border-zinc-800 px-3 py-2 font-medium text-zinc-300">{cell}</th>)}</tr>
                    </thead>
                )}
                <tbody>
                    {rest.map((row, r) => (
                        <tr key={r} className="border-b border-zinc-900 even:bg-white/[0.02]">
                            {row.map((cell, c) => <td key={c} className="whitespace-nowrap px-3 py-1.5 text-zinc-300">{cell}</td>)}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

function toDetail(file: QuickLookFile): Detail {
    return { id: file.id, name: file.name || "File", contentType: file.contentType || "", sizeBytes: file.sizeBytes ?? null };
}

function typeLabel(detail: Detail): string {
    const name = detail.name.toLowerCase();
    if (name.includes(".")) return name.slice(name.lastIndexOf(".") + 1).toUpperCase();
    const sub = detail.contentType.split("/")[1]?.split(";")[0];
    return sub && sub.length <= 8 ? sub.toUpperCase() : "";
}
