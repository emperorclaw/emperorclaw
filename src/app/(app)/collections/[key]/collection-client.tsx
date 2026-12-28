"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { IconArrowDown, IconArrowUp, IconDots, IconDownload, IconFileInvoice, IconLayoutKanban, IconLock, IconPencil, IconPlus, IconSearch, IconSelector, IconTable, IconTrash, IconUpload, IconUsers, IconX } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { CollectionAccessDialog, type CollectionAccessValue } from "@/components/collections/collection-access";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, WIDE_DIALOG } from "@/components/ui/dialog";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState } from "@/components/ui/empty-state";
import { TryAsking } from "@/components/collections/try-asking";
import { CollectionEditor } from "@/components/collections/collection-editor";
import { FieldValue, OptionBadge, type RefNames } from "@/components/collections/field-value";
import { RecordDialog } from "@/components/collections/record-dialog";
import { BillClientDialog } from "@/components/collections/bill-client-dialog";
import type { FieldDef, RecordData } from "@/lib/record-schema";
import { isSortable, nextSort, OWNER_COLUMN, readStoredSort, storeSort, tableColumns, validSort, type TableSort } from "@/lib/collection-table";
import { cn } from "@/lib/utils";

export type PageRecord = { id: string; title: string; stage: string | null; data: RecordData; owner: { name: string | null }; updatedAt: string; archived: boolean };
export type PageCollection = {
    key: string; name: string; pluralName: string; description: string; fields: FieldDef[];
    /** The fields as saved, for the field editor. */
    editorFields: FieldDef[]; group: string;
    titleField: string; stageField: string | null; packKey: string | null;
    /** The pack's example requests for an agent, shown while the collection is empty. */
    tryAsking?: string[];
};

const BOARD_LIMIT_NOTE = 200;

/** The URL holds the view: ?view=board&q=&stage=&archived=1&sort=<field>&dir=asc|desc&record=<id>. */
function useUrlState() {
    const router = useRouter();
    const pathname = usePathname();
    const params = useSearchParams();
    const [loading, startTransition] = useTransition();
    // What the URL is about to be: a second change made before the first one
    // lands builds on it, so a search and a sort never undo each other.
    const latest = useRef(params.toString());
    useEffect(() => { latest.current = params.toString(); }, [params]);
    const set = (patch: Record<string, string | null>) => {
        const next = new URLSearchParams(latest.current);
        for (const [k, v] of Object.entries(patch)) {
            if (v === null || v === "") next.delete(k);
            else next.set(k, v);
        }
        const qs = next.toString();
        latest.current = qs;
        const go = () => router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
        // Opening or closing a record leaves the list as it is: nothing to wait for.
        if (Object.keys(patch).every((k) => k === "record")) go();
        else startTransition(go);
    };
    return { params, set, loading };
}

export function CollectionView({ collection, records, total, names, canEdit, canAdmin, access, collectionKeys, groups }: {
    collection: PageCollection;
    records: PageRecord[];
    total: number;
    names: RefNames;
    canEdit: boolean;
    canAdmin: boolean;
    /** Owners/admins: who sees this collection, and the choices. */
    access?: { value: CollectionAccessValue; people: { id: string; name: string }[]; agents: { id: string; name: string }[]; groups: { id: string; name: string }[] } | null;
    collectionKeys: { key: string; name: string }[];
    groups: string[];
}) {
    const t = useTranslations("collections.page");
    const { params, set, loading } = useUrlState();
    const view = params.get("view") === "board" && collection.stageField ? "board" : "table";
    const stageField = collection.stageField ? collection.fields.find((f) => f.key === collection.stageField) : undefined;
    const sort = view === "table" ? validSort(collection.fields, params.get("sort"), params.get("dir")) : null;
    const filtered = Boolean(params.get("q") || params.get("stage"));
    const [query, setQuery] = useState(params.get("q") ?? "");
    const searchRef = useRef<HTMLInputElement>(null);
    const [editing, setEditing] = useState(false);
    const [importing, setImporting] = useState(false);
    const [billing, setBilling] = useState(false);
    const [sharing, setSharing] = useState(false);
    const [removing, setRemoving] = useState(false);
    const tAccess = useTranslations("collections.access");
    const restricted = !!access && access.value !== null;
    const router = useRouter();
    const openRecord = params.get("record");

    async function remove() {
        setRemoving(false);
        const res = await fetch(`/api/collections/${encodeURIComponent(collection.key)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ archived: true }) }).catch(() => null);
        if (!res?.ok) return void toast.error((await res?.json().catch(() => null))?.error ?? t("removeFailed"));
        toast.success(t("removed", { name: collection.pluralName }));
        router.push("/collections");
        router.refresh();
    }

    useEffect(() => {
        const timer = setTimeout(() => { if ((params.get("q") ?? "") !== query) set({ q: query }); }, 300);
        return () => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [query]);

    // No sort in the URL: the one chosen here before, if its column still exists.
    useEffect(() => {
        if (view !== "table" || sort) return;
        const saved = readStoredSort(collection.key, collection.fields);
        if (saved) set({ sort: saved.field, dir: saved.dir });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [params, view, collection.key]);

    function sortBy(field: string) {
        const next = nextSort(sort, field);
        storeSort(collection.key, next);
        set({ sort: next?.field ?? null, dir: next?.dir ?? null });
    }

    function clearSearch() {
        setQuery("");
        searchRef.current?.focus();
    }

    const sortField = sort?.field;
    const sortDir = sort?.dir;
    const exportHref = useMemo(() => {
        const qs = new URLSearchParams();
        if (params.get("q")) qs.set("search", params.get("q")!);
        if (params.get("stage") && stageField) qs.set("where", JSON.stringify([{ field: stageField.key, op: "eq", value: params.get("stage") }]));
        if (sortField) qs.set("sort", JSON.stringify([{ field: sortField, dir: sortDir }]));
        return `/api/collections/${encodeURIComponent(collection.key)}/export${qs.toString() ? `?${qs}` : ""}`;
    }, [params, stageField, collection.key, sortField, sortDir]);

    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-48 flex-1">
                    <IconSearch className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                    <Input ref={searchRef} className="px-9" value={query} enterKeyHint="search" autoComplete="off" placeholder={t("search", { name: collection.pluralName.toLowerCase() })} aria-label={t("searchLabel")} onChange={(e) => setQuery(e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Escape" && query) { e.preventDefault(); clearSearch(); } }} />
                    {query && (
                        <button type="button" onClick={clearSearch} aria-label={t("clearSearch")} title={t("clearSearch")}
                            className="absolute right-1 top-1/2 inline-flex size-8 -translate-y-1/2 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground">
                            <IconX className="size-4" aria-hidden />
                        </button>
                    )}
                </div>
                {stageField && view === "table" && (
                    <Select className="w-44" value={params.get("stage") ?? ""} aria-label={stageField.label} onChange={(e) => set({ stage: e.target.value })}>
                        <option value="">{t("allStages", { label: stageField.label.toLowerCase() })}</option>
                        {stageField.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </Select>
                )}
                <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                    <input type="checkbox" className="size-3.5" checked={params.get("archived") === "1"} onChange={(e) => set({ archived: e.target.checked ? "1" : null })} />{t("showArchived")}
                </label>
                {stageField && (
                    <div className="inline-flex rounded-xl border border-border p-0.5" role="tablist" aria-label={t("layout")}>
                        <button type="button" role="tab" aria-selected={view === "table"} onClick={() => set({ view: null })}
                            className={cn("inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs", view === "table" ? "bg-muted text-foreground" : "text-muted-foreground")}>
                            <IconTable className="size-3.5" aria-hidden />{t("table")}
                        </button>
                        <button type="button" role="tab" aria-selected={view === "board"} onClick={() => set({ view: "board", stage: null })}
                            className={cn("inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs", view === "board" ? "bg-muted text-foreground" : "text-muted-foreground")}>
                            <IconLayoutKanban className="size-3.5" aria-hidden />{t("board")}
                        </button>
                    </div>
                )}
                <div className="ml-auto flex items-center gap-2">
                    {restricted && access?.value && (
                        <button type="button" onClick={() => setSharing(true)} title={tAccess("button")}
                            className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs text-muted-foreground hover:bg-muted">
                            <IconLock className="size-3.5" aria-hidden />{tAccess("restrictedShort", { count: access.value.users.length + access.value.agents.length + access.value.groups.length })}
                        </button>
                    )}
                    {canEdit && collection.key === "invoice" && collection.packKey === "invoices" && (
                        <Button size="sm" variant="outline" onClick={() => setBilling(true)}><IconFileInvoice />{t("billClient")}</Button>
                    )}
                    {canEdit && <Button size="sm" onClick={() => set({ record: "new" })}><IconPlus />{t("new", { name: collection.name })}</Button>}
                    {(canEdit || records.length > 0 || access || canAdmin) && <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <Button variant="outline" size="icon-sm" aria-label={t("more")}><IconDots /></Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-52">
                            {canEdit && <DropdownMenuItem onClick={() => setImporting(true)}><IconUpload />{t("import")}</DropdownMenuItem>}
                            {records.length > 0 && <DropdownMenuItem asChild><a href={exportHref}><IconDownload />{t("export")}</a></DropdownMenuItem>}
                            {(access || canAdmin) && (canEdit || records.length > 0) && <DropdownMenuSeparator />}
                            {access && <DropdownMenuItem onClick={() => setSharing(true)}>{restricted ? <IconLock /> : <IconUsers />}{tAccess("button")}</DropdownMenuItem>}
                            {canAdmin && <DropdownMenuItem onClick={() => setEditing(true)}><IconPencil />{t("editFields")}</DropdownMenuItem>}
                            {canAdmin && <DropdownMenuSeparator />}
                            {canAdmin && <DropdownMenuItem onClick={() => setRemoving(true)}><IconTrash />{t("remove")}</DropdownMenuItem>}
                        </DropdownMenuContent>
                    </DropdownMenu>}
                </div>
            </div>

            {/* Always there, so a screen reader hears the count change. */}
            <p role="status" className="text-xs text-muted-foreground">
                {total > records.length ? t("showing", { shown: records.length, total }) : total > 0 ? t(filtered ? "results" : "count", { count: total }) : ""}
            </p>

            {records.length === 0 ? (
                <EmptyState icon={IconTable} title={filtered ? t("noMatches") : t("emptyTitle", { name: collection.pluralName.toLowerCase() })}
                    description={filtered ? t("noMatchesHint") : t("emptyDescription")}
                    action={filtered ? <Button size="sm" variant="outline" onClick={() => { setQuery(""); set({ q: null, stage: null }); }}><IconX />{t("clearFilters")}</Button>
                        : collection.tryAsking?.length ? <div className="w-full max-w-md text-left"><TryAsking prompts={collection.tryAsking} /></div> : undefined} />
            ) : view === "board" && stageField ? (
                <Board collection={collection} stageField={stageField} records={records} names={names} canEdit={canEdit} onOpen={(id) => set({ record: id })} />
            ) : (
                <RecordTable collection={collection} records={records} names={names} sort={sort} loading={loading} onSort={sortBy} onOpen={(id) => set({ record: id })} />
            )}

            <RecordDialog recordId={openRecord} collection={collection} names={names} canEdit={canEdit} canAdmin={canAdmin} onClose={() => set({ record: null })} />
            {canAdmin && editing && (
                <CollectionEditor open={editing} onOpenChange={setEditing} collection={{ ...collection, fields: collection.editorFields }} collectionKeys={collectionKeys} groups={groups} />
            )}
            <ConfirmDialog open={removing} title={t("removeTitle", { name: collection.pluralName })} description={t("removeDescription")} confirmLabel={t("remove")}
                onConfirm={() => void remove()} onCancel={() => setRemoving(false)} />
            {access && sharing && (
                <CollectionAccessDialog collectionKey={collection.key} collectionName={collection.pluralName} access={access.value} people={access.people} agents={access.agents} groups={access.groups} onClose={() => setSharing(false)} />
            )}
            {canEdit && importing && <ImportDialog collection={collection} onClose={() => setImporting(false)} />}
            {canEdit && billing && (
                <BillClientDialog customers={names.customers.filter((c) => c.kind !== "product")} onClose={() => setBilling(false)}
                    onCreated={(id) => { setBilling(false); router.refresh(); set({ record: id }); }} />
            )}
        </div>
    );
}

/** A column heading; a sortable one is a button that goes ascending, descending, default. */
function ColumnHeader({ field, label, sortable, sort, onSort }: { field: string; label: string; sortable: boolean; sort: TableSort | null; onSort: (field: string) => void }) {
    const t = useTranslations("collections.page");
    if (!sortable) return <th scope="col" className="px-3 py-2 font-medium">{label}</th>;
    const dir = sort?.field === field ? sort.dir : null;
    const Icon = dir === "asc" ? IconArrowUp : dir === "desc" ? IconArrowDown : IconSelector;
    return (
        <th scope="col" aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"} className="p-0 font-medium">
            <button type="button" onClick={() => onSort(field)} title={t(dir === "asc" ? "sortDesc" : dir === "desc" ? "sortDefault" : "sortAsc", { label })}
                className={cn("group flex w-full items-center gap-1 whitespace-nowrap px-3 py-2 text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", dir && "text-foreground")}>
                {label}
                <Icon className={cn("size-3.5 shrink-0", !dir && "opacity-40 group-hover:opacity-100 group-focus-visible:opacity-100")} aria-hidden />
            </button>
        </th>
    );
}

function RecordTable({ collection, records, names, sort, loading, onSort, onOpen }: {
    collection: PageCollection; records: PageRecord[]; names: RefNames; sort: TableSort | null; loading: boolean; onSort: (field: string) => void; onOpen: (id: string) => void;
}) {
    const t = useTranslations("collections.page");
    const columns = tableColumns(collection.fields);
    return (
        <div aria-busy={loading} className={cn("overflow-x-auto rounded-2xl border border-border transition-opacity", loading && "opacity-60")}>
            <table className="w-full min-w-[640px] text-sm">
                <thead className="bg-muted/30 text-left text-xs text-muted-foreground">
                    <tr>
                        {columns.map((f) => <ColumnHeader key={f.key} field={f.key} label={f.label} sortable={isSortable(f)} sort={sort} onSort={onSort} />)}
                        <ColumnHeader field={OWNER_COLUMN} label={t("owner")} sortable sort={sort} onSort={onSort} />
                    </tr>
                </thead>
                <tbody>
                    {records.map((r) => (
                        <tr key={r.id} className={cn("cursor-pointer border-t border-border hover:bg-muted/30", r.archived && "opacity-60")} onClick={() => onOpen(r.id)}>
                            {columns.map((f, i) => (
                                <td key={f.key} className="max-w-64 truncate px-3 py-2">
                                    {i === 0 ? (
                                        <button type="button" className="truncate text-left font-medium hover:underline" onClick={(e) => { e.stopPropagation(); onOpen(r.id); }}>
                                            {f.key === collection.titleField ? r.title || t("untitled") : <FieldValue field={f} value={r.data[f.key]} names={names} />}
                                        </button>
                                    ) : <FieldValue field={f} value={r.data[f.key]} names={names} />}
                                </td>
                            ))}
                            <td className="truncate px-3 py-2 text-muted-foreground">{r.owner.name ?? "—"}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

/** Columns by stage; drag a card to move it (a gated stage asks for approval). */
function Board({ collection, stageField, records, names, canEdit, onOpen }: {
    collection: PageCollection; stageField: FieldDef; records: PageRecord[]; names: RefNames; canEdit: boolean; onOpen: (id: string) => void;
}) {
    const t = useTranslations("collections.page");
    const router = useRouter();
    const [dragging, setDragging] = useState<string | null>(null);
    const [over, setOver] = useState<string | null>(null);
    const columns = [...(stageField.options ?? []).map((o) => ({ value: o.value as string | null, option: o })), { value: null, option: undefined }];
    const summary = collection.fields.filter((f) => !f.hidden && f.key !== collection.titleField && f.key !== stageField.key && ["currency", "date", "customer", "person", "select"].includes(f.type)).slice(0, 2);

    async function move(id: string, stage: string | null) {
        const record = records.find((r) => r.id === id);
        if (!record || (record.stage ?? null) === stage) return;
        const res = await fetch(`/api/records/${encodeURIComponent(id)}`, {
            method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data: { [stageField.key]: stage } }),
        });
        const out = await res.json().catch(() => ({}));
        if (!res.ok) return void toast.error(out.error ?? t("moveFailed"));
        if (out.pendingStage) toast.message(out.pendingStage.message);
        router.refresh();
    }

    return (
        <div className="flex gap-3 overflow-x-auto pb-2">
            {columns.filter((c) => c.value !== null || records.some((r) => !r.stage)).map((c) => {
                const cards = records.filter((r) => (r.stage ?? null) === c.value);
                const key = c.value ?? "__none";
                return (
                    <section key={key} aria-label={c.option?.label ?? t("noStage")}
                        className={cn("flex w-72 shrink-0 flex-col gap-2 rounded-2xl border border-border bg-muted/10 p-2", over === key && "border-cyan-500/60")}
                        onDragOver={(e) => { if (canEdit && dragging) { e.preventDefault(); setOver(key); } }}
                        onDragLeave={() => setOver((o) => (o === key ? null : o))}
                        onDrop={(e) => { e.preventDefault(); setOver(null); if (dragging) void move(dragging, c.value); setDragging(null); }}>
                        <header className="flex items-center justify-between px-1">
                            <span className="flex items-center gap-1.5">
                                {c.option ? <OptionBadge option={c.option} value={c.option.value} /> : <span className="text-xs text-muted-foreground">{t("noStage")}</span>}
                                {c.option?.requiresApproval && <IconLock className="size-3.5 text-amber-300" aria-label={t("needsApproval")} />}
                            </span>
                            <span className="text-xs text-muted-foreground">{cards.length}</span>
                        </header>
                        {cards.map((r) => (
                            <button key={r.id} type="button" draggable={canEdit} onDragStart={() => setDragging(r.id)} onDragEnd={() => setDragging(null)} onClick={() => onOpen(r.id)}
                                className={cn("space-y-1 rounded-xl border border-border bg-background p-3 text-left text-sm hover:border-zinc-500", dragging === r.id && "opacity-50")}>
                                <span className="block truncate font-medium">{r.title || t("untitled")}</span>
                                {summary.map((f) => (
                                    <span key={f.key} className="block truncate text-xs text-muted-foreground"><FieldValue field={f} value={r.data[f.key]} names={names} /></span>
                                ))}
                                {r.owner.name && <span className="block truncate text-xs text-muted-foreground">{r.owner.name}</span>}
                            </button>
                        ))}
                    </section>
                );
            })}
            {records.length >= BOARD_LIMIT_NOTE && <p className="self-end text-xs text-muted-foreground">{t("boardLimit", { count: BOARD_LIMIT_NOTE })}</p>}
        </div>
    );
}

type Preview = { header: string[]; mapping: (string | null)[]; total: number; valid: number; invalid: { row: number; errors?: string[] }[] };

/** CSV import: pick a file, check the column mapping and errors, then create the valid rows. */
function ImportDialog({ collection, onClose }: { collection: PageCollection; onClose: () => void }) {
    const t = useTranslations("collections.import");
    const router = useRouter();
    const [csv, setCsv] = useState<string | null>(null);
    const [preview, setPreview] = useState<Preview | null>(null);
    const [mapping, setMapping] = useState<(string | null)[]>([]);
    const [busy, setBusy] = useState(false);
    const fields = collection.fields.filter((f) => !f.hidden);

    async function check(text: string, map?: (string | null)[]) {
        setBusy(true);
        try {
            const res = await fetch(`/api/collections/${encodeURIComponent(collection.key)}/import`, {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ csv: text, mapping: map, dryRun: true }),
            });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) return void toast.error(out.error ?? t("failed"));
            setPreview(out as Preview);
            setMapping((out as Preview).mapping);
        } finally {
            setBusy(false);
        }
    }

    async function run() {
        if (!csv) return;
        setBusy(true);
        try {
            const res = await fetch(`/api/collections/${encodeURIComponent(collection.key)}/import`, {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ csv, mapping }),
            });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) return void toast.error(out.error ?? t("failed"));
            toast.success(t("done", { count: out.created }));
            router.refresh();
            onClose();
        } finally {
            setBusy(false);
        }
    }

    return (
        <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
            <DialogContent className={`max-h-[90vh] overflow-y-auto ${WIDE_DIALOG}`}>
                <DialogHeader>
                    <DialogTitle>{t("title", { name: collection.pluralName })}</DialogTitle>
                    <DialogDescription>{t("description")}</DialogDescription>
                </DialogHeader>
                <input type="file" accept=".csv,text/csv" aria-label={t("file")}
                    className="w-full cursor-pointer rounded-xl border border-border bg-muted/40 p-2 text-sm text-muted-foreground outline-none file:mr-3 file:min-h-9 file:cursor-pointer file:rounded-lg file:border-0 file:bg-primary file:px-3 file:text-sm file:font-semibold file:text-primary-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    onChange={async (e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        if (file.size > 2 * 1024 * 1024) return void toast.error(t("tooLarge"));
                        const text = await file.text();
                        setCsv(text);
                        await check(text);
                    }} />
                {preview && (
                    <div className="space-y-3">
                        <div className="grid gap-2 sm:grid-cols-2">
                            {preview.header.map((h, i) => (
                                <label key={`${h}-${i}`} className="flex items-center gap-2 text-sm">
                                    <span className="w-32 truncate text-muted-foreground" title={h}>{h || t("column", { n: i + 1 })}</span>
                                    <Select className="flex-1" value={mapping[i] ?? ""} onChange={(e) => setMapping((m) => m.map((v, j) => (j === i ? e.target.value || null : v)))}>
                                        <option value="">{t("skip")}</option>
                                        {fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
                                    </Select>
                                </label>
                            ))}
                        </div>
                        <Button type="button" variant="outline" size="sm" disabled={busy || !csv} onClick={() => csv && check(csv, mapping)}>{t("recheck")}</Button>
                        <p className="text-sm">{t("summary", { valid: preview.valid, total: preview.total })}</p>
                        {preview.invalid.length > 0 && (
                            <ul className="max-h-40 space-y-1 overflow-auto rounded-lg border border-border p-2 text-xs">
                                {preview.invalid.map((r) => <li key={r.row}>{t("rowError", { row: r.row, errors: (r.errors ?? []).join("; ") })}</li>)}
                            </ul>
                        )}
                    </div>
                )}
                <DialogFooter>
                    <Button type="button" variant="ghost" onClick={onClose}>{t("cancel")}</Button>
                    <Button type="button" disabled={busy || !preview || preview.valid === 0} onClick={run}>{t("create", { count: preview?.valid ?? 0 })}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
