"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { IconArrowDown, IconArrowUp, IconPlus, IconTrash } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, WIDE_DIALOG } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { COLLECTION_GROUPS, GROUP_MAX_CHARS, isBuiltInGroup, OTHER_GROUP } from "@/lib/collection-groups";
import { useGroupLabel } from "@/components/collections/use-group-label";
import { FIELD_TYPES, type FieldDef, type FieldOption, type FieldType } from "@/lib/record-schema";

/** A field as the editor holds it: options as plain lines, `isNew` until saved. */
type DraftField = FieldDef & { isNew?: boolean };

export type EditableCollection = {
    key: string;
    name: string;
    pluralName: string | null;
    description: string | null;
    fields: FieldDef[];
    /** The group it sits under now. */
    group?: string;
};

/** The select value that asks for a new group name. */
const NEW_GROUP = "__new";

const OPTION_TYPES: FieldType[] = ["select", "multiselect", "stage"];
const RELATION_TYPES: FieldType[] = ["record"];

function slug(label: string): string {
    return label.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").replace(/^(\d)/, "f_$1").slice(0, 40) || "field";
}

function uniqueKey(base: string, used: Set<string>): string {
    let key = base;
    for (let i = 2; used.has(key); i++) key = `${base}_${i}`.slice(0, 40);
    return key;
}

/**
 * Owners and admins define and change collections here. Saving sends the
 * whole schema (lib/record-schema.ts planSchemaChange decides what is safe):
 * a removed field is hidden, never deleted, so its values come back if it is
 * added again; option keys stay stable when a label is renamed.
 */
export function CollectionEditor({ open, onOpenChange, collection, collectionKeys, groups = [] }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** null = a new collection. */
    collection: EditableCollection | null;
    /** Other collections, for relation fields. */
    collectionKeys: { key: string; name: string }[];
    /** Groups in use, so the company's own can be picked again. */
    groups?: string[];
}) {
    const t = useTranslations("collections.editor");
    const tTypes = useTranslations("collections.fieldTypes");
    const router = useRouter();
    const [name, setName] = useState(collection?.name ?? "");
    const [pluralName, setPluralName] = useState(collection?.pluralName ?? "");
    const [description, setDescription] = useState(collection?.description ?? "");
    const [fields, setFields] = useState<DraftField[]>(() => ((collection?.fields ?? [{ key: "name", label: "Name", type: "text", required: true, isNew: true }]) as DraftField[]).filter((f) => !f.hidden));
    const groupLabel = useGroupLabel();
    const [group, setGroup] = useState(collection?.group ?? OTHER_GROUP);
    const [newGroup, setNewGroup] = useState("");
    const ownGroups = [...new Set(groups)].filter((g) => !isBuiltInGroup(g)).sort((a, b) => a.localeCompare(b));
    const [saving, setSaving] = useState(false);

    const update = (index: number, patch: Partial<DraftField>) => setFields((list) => list.map((f, i) => (i === index ? { ...f, ...patch } : f)));
    const move = (index: number, by: number) => setFields((list) => {
        const next = [...list];
        const [f] = next.splice(index, 1);
        next.splice(Math.max(0, Math.min(next.length, index + by)), 0, f);
        return next;
    });

    const addField = () => setFields((list) => [...list, { key: "", label: "", type: "text", isNew: true }]);

    const setOptions = (index: number, text: string) => {
        const field = fields[index];
        const labels = text.split("\n").map((l) => l.trim()).filter(Boolean);
        const used = new Set<string>();
        const options: FieldOption[] = labels.map((label, i) => {
            const kept = field.options?.find((o) => o.label === label) ?? field.options?.[i];
            const value = kept && !used.has(kept.value) && (kept.label === label || !labels.includes(kept.label)) ? kept.value : uniqueKey(slug(label), used);
            used.add(value);
            return { ...(kept ?? {}), value, label };
        });
        update(index, { options });
    };

    async function save() {
        const used = new Set<string>();
        const payloadFields = fields.map((f) => {
            const key = f.isNew ? uniqueKey(slug(f.label || "field"), new Set([...used, ...fields.filter((x) => !x.isNew).map((x) => x.key)])) : f.key;
            used.add(key);
            const { isNew: _isNew, ...rest } = f;
            void _isNew;
            return { ...rest, key };
        });
        setSaving(true);
        const chosen = group === NEW_GROUP ? newGroup.trim() : group;
        try {
            const body = { ...(chosen && chosen !== (collection?.group ?? OTHER_GROUP) ? { category: chosen } : {}), key: collection?.key ?? slug(name), name, pluralName: pluralName || undefined, description: description || undefined, fields: payloadFields };
            const res = await fetch(collection ? `/api/collections/${encodeURIComponent(collection.key)}` : "/api/collections", {
                method: collection ? "PATCH" : "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) {
                toast.error(out.error ?? t("saveFailed"));
                return;
            }
            toast.success(collection ? t("saved") : t("created"));
            onOpenChange(false);
            if (!collection) router.push(`/collections/${encodeURIComponent(out.collection.key)}`);
            else router.refresh();
        } finally {
            setSaving(false);
        }
    }

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className={`max-h-[90vh] overflow-y-auto ${WIDE_DIALOG}`}>
                <DialogHeader>
                    <DialogTitle>{collection ? t("editTitle", { name: collection.name }) : t("newTitle")}</DialogTitle>
                    <DialogDescription>{t("description")}</DialogDescription>
                </DialogHeader>
                <div className="space-y-4">
                    <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                            <Label htmlFor="col-name">{t("name")}</Label>
                            <Input id="col-name" value={name} maxLength={60} placeholder={t("namePlaceholder")} onChange={(e) => setName(e.target.value)} />
                        </div>
                        <div className="space-y-1.5">
                            <Label htmlFor="col-plural">{t("pluralName")}</Label>
                            <Input id="col-plural" value={pluralName} maxLength={60} placeholder={t("pluralPlaceholder")} onChange={(e) => setPluralName(e.target.value)} />
                        </div>
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="col-desc">{t("purpose")}</Label>
                        <Textarea id="col-desc" rows={2} maxLength={1000} value={description} placeholder={t("purposePlaceholder")} onChange={(e) => setDescription(e.target.value)} />
                        <p className="text-xs text-muted-foreground">{t("purposeHint")}</p>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                            <Label htmlFor="col-group">{t("group")}</Label>
                            <Select id="col-group" className="w-full" value={group} onChange={(e) => setGroup(e.target.value)}>
                                {[...COLLECTION_GROUPS, ...ownGroups, OTHER_GROUP].map((g) => <option key={g} value={g}>{groupLabel(g)}</option>)}
                                <option value={NEW_GROUP}>{t("newGroup")}</option>
                            </Select>
                        </div>
                        {group === NEW_GROUP && (
                            <div className="space-y-1.5">
                                <Label htmlFor="col-new-group">{t("newGroupName")}</Label>
                                <Input id="col-new-group" value={newGroup} maxLength={GROUP_MAX_CHARS} autoFocus onChange={(e) => setNewGroup(e.target.value)} />
                            </div>
                        )}
                    </div>
                    <div className="space-y-2">
                        <div className="flex items-center justify-between">
                            <Label>{t("fields")}</Label>
                            <span className="text-xs text-muted-foreground">{t("fieldsHint")}</span>
                        </div>
                        {fields.map((f, i) => (
                            <div key={f.isNew ? `new-${i}` : f.key} className="space-y-2 rounded-xl border border-border p-3">
                                <div className="flex flex-wrap items-center gap-2">
                                    <Input className="min-w-40 flex-1" value={f.label} maxLength={60} placeholder={t("fieldLabel")} aria-label={t("fieldLabel")} onChange={(e) => update(i, { label: e.target.value })} />
                                    <Select className="w-40" value={f.type} aria-label={t("fieldType")} disabled={!f.isNew && !["text", "longtext", "email", "url", "phone", "select", "multiselect", "number", "currency", "percent"].includes(f.type)}
                                        onChange={(e) => update(i, { type: e.target.value as FieldType })}>
                                        {FIELD_TYPES.map((type) => <option key={type} value={type}>{tTypes(type)}</option>)}
                                    </Select>
                                    <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                                        <input type="checkbox" className="size-3.5" checked={Boolean(f.required)} onChange={(e) => update(i, { required: e.target.checked })} />{t("required")}
                                    </label>
                                    <span className="ml-auto flex shrink-0 items-center">
                                    <Button type="button" variant="ghost" size="icon-xs" aria-label={t("moveUp")} disabled={i === 0} onClick={() => move(i, -1)}><IconArrowUp /></Button>
                                    <Button type="button" variant="ghost" size="icon-xs" aria-label={t("moveDown")} disabled={i === fields.length - 1} onClick={() => move(i, 1)}><IconArrowDown /></Button>
                                    <Button type="button" variant="ghost" size="icon-xs" aria-label={t("removeField")} disabled={fields.length === 1} onClick={() => setFields((list) => list.filter((_, j) => j !== i))}><IconTrash /></Button>
                                    </span>
                                </div>
                                {OPTION_TYPES.includes(f.type) && (
                                    <div className="space-y-1.5">
                                        <Textarea rows={Math.min(8, Math.max(3, (f.options?.length ?? 0) + 1))} value={(f.options ?? []).map((o) => o.label).join("\n")}
                                            placeholder={t("optionsPlaceholder")} aria-label={t("options")} onChange={(e) => setOptions(i, e.target.value)} />
                                        {f.type === "stage" && (f.options?.length ?? 0) > 0 && (
                                            <div className="flex flex-wrap gap-x-4 gap-y-1">
                                                {f.options!.map((o, j) => (
                                                    <span key={o.value} className="inline-flex items-center gap-3 text-xs">
                                                        <span className="font-medium">{o.label}</span>
                                                        <label className="inline-flex items-center gap-1 text-muted-foreground">
                                                            <input type="checkbox" className="size-3.5" checked={Boolean(o.terminal)} onChange={(e) => update(i, { options: f.options!.map((x, k) => (k === j ? { ...x, terminal: e.target.checked } : x)) })} />{t("terminal")}
                                                        </label>
                                                        <label className="inline-flex items-center gap-1 text-muted-foreground">
                                                            <input type="checkbox" className="size-3.5" checked={Boolean(o.requiresApproval)} onChange={(e) => update(i, { options: f.options!.map((x, k) => (k === j ? { ...x, requiresApproval: e.target.checked } : x)) })} />{t("needsApproval")}
                                                        </label>
                                                        <label className="inline-flex items-center gap-1 text-muted-foreground" title={t("locksHint")}>
                                                            <input type="checkbox" className="size-3.5" checked={Boolean(o.locked)} onChange={(e) => update(i, { options: f.options!.map((x, k) => (k === j ? { ...x, locked: e.target.checked } : x)) })} />{t("locks")}
                                                        </label>
                                                    </span>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                )}
                                {RELATION_TYPES.includes(f.type) && (
                                    <div className="flex flex-wrap items-center gap-2">
                                        <Select className="w-56" value={f.target ?? ""} aria-label={t("target")} disabled={!f.isNew} onChange={(e) => update(i, { target: e.target.value })}>
                                            <option value="">{t("target")}</option>
                                            {collectionKeys.filter((c) => c.key !== collection?.key).map((c) => <option key={c.key} value={c.key}>{c.name}</option>)}
                                        </Select>
                                        <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                                            <input type="checkbox" className="size-3.5" checked={Boolean(f.multiple)} disabled={!f.isNew} onChange={(e) => update(i, { multiple: e.target.checked })} />{t("multiple")}
                                        </label>
                                    </div>
                                )}
                                {f.type === "currency" && (
                                    <Input className="w-28" value={f.currency ?? "EUR"} maxLength={3} aria-label={t("currency")} onChange={(e) => update(i, { currency: e.target.value.toUpperCase() })} />
                                )}
                                {(f.type === "customer" || f.type === "project") && (
                                    <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                                        <input type="checkbox" className="size-3.5" checked={Boolean(f.scopes)} onChange={(e) => update(i, { scopes: e.target.checked })} />{t("scopes")}
                                    </label>
                                )}
                            </div>
                        ))}
                        <Button type="button" variant="outline" size="sm" onClick={addField}><IconPlus />{t("addField")}</Button>
                    </div>
                </div>
                <DialogFooter>
                    <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
                    <Button type="button" disabled={saving || !name.trim() || (group === NEW_GROUP && !newGroup.trim()) || fields.some((f) => !f.label.trim())} onClick={save}>{saving ? t("saving") : t("save")}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
