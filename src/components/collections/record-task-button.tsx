"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { IconListCheck } from "@tabler/icons-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import type { RefNames } from "./field-value";

/** The row is what was agreed; a task is the doing. Makes one, filed with the row's client or project and linked to it. */
export function RecordTaskButton({ recordId, title, people, onCreated }: { recordId: string; title: string; people: RefNames["people"]; onCreated: () => Promise<void> }) {
    const t = useTranslations("collections.record");
    const [open, setOpen] = useState(false);
    const [name, setName] = useState(title);
    const [who, setWho] = useState("");
    const [busy, setBusy] = useState(false);
    const create = async () => {
        setBusy(true);
        try {
            const [type, id] = who.split(":");
            const res = await fetch("/api/tasks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: name.trim(), recordId, ...(id ? { assignee: { type, id } } : {}) }) });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) { toast.error(out.error ?? t("taskFailed")); return; }
            toast.success(t("taskCreated"));
            setOpen(false);
            await onCreated();
        } finally {
            setBusy(false);
        }
    };
    if (!open) return <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}><IconListCheck aria-hidden />{t("createTask")}</Button>;
    return (
        <div className="grid gap-3 rounded-xl border border-border p-3 sm:grid-cols-2">
            <div className="grid gap-1.5"><Label htmlFor="record-task">{t("taskTitle")}</Label><Input id="record-task" autoFocus maxLength={200} value={name} onChange={(e) => setName(e.target.value)} /></div>
            <div className="grid gap-1.5"><Label htmlFor="record-task-who">{t("taskFor")}</Label>
                <Select id="record-task-who" value={who} onChange={(e) => setWho(e.target.value)}>
                    <option value="">{t("taskNobody")}</option>
                    {people.map((p) => <option key={`${p.type}:${p.id}`} value={`${p.type === "agent" ? "agent" : "human"}:${p.id}`}>{p.name}</option>)}
                </Select>
            </div>
            <div className="flex gap-2 sm:col-span-2">
                <Button type="button" size="sm" disabled={busy || !name.trim()} onClick={() => void create()}>{t("createTask")}</Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>{t("taskCancel")}</Button>
            </div>
        </div>
    );
}
