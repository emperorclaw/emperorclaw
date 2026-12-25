"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { areaHref, areaPageHref } from "@/lib/area-links";

/** Rename an area, move it to another type, or archive it. */
export function AreaSettingsDialog({ area, types, canArchive, onClose }: {
    area: { id: string; name: string; kind: string };
    types: { key: string; name: string; named: boolean }[];
    canArchive: boolean;
    onClose: () => void;
}) {
    const t = useTranslations(area.kind === "product" ? "products" : "customers");
    const tTypes = useTranslations("settings.areas.builtIn");
    const tc = useTranslations("common");
    const router = useRouter();
    const [name, setName] = useState(area.name);
    const [kind, setKind] = useState(area.kind);
    const [confirming, setConfirming] = useState(false);
    const [busy, setBusy] = useState(false);

    const save = async (body: Record<string, unknown>, done: string, href: string) => {
        setBusy(true);
        try {
            const res = await fetch(`/api/customers/${area.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) { toast.error(out.error || t("changeFailed")); return; }
            toast.success(done);
            onClose();
            router.push(href);
            router.refresh();
        } finally {
            setBusy(false);
        }
    };

    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>{t("editTitle", { name: area.name })}</DialogTitle>
                    <DialogDescription>{t("editIntro")}</DialogDescription>
                </DialogHeader>
                {confirming ? (
                    <p className="rounded-xl border border-border bg-muted/40 p-3 text-sm">{t("archiveConfirm", { name: area.name })}</p>
                ) : (
                    <div className="grid gap-4">
                        <div className="grid gap-1.5">
                            <Label htmlFor="area-name">{t("nameLabel")}</Label>
                            <Input id="area-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
                        </div>
                        {types.length > 1 && (
                            <div className="grid gap-1.5">
                                <Label htmlFor="area-type">{t("typeLabel")}</Label>
                                <Select id="area-type" value={kind} onChange={(e) => setKind(e.target.value)}>
                                    {types.map((type) => <option key={type.key} value={type.key}>{type.named ? type.name : tTypes(`${type.key as "client"}.one`)}</option>)}
                                </Select>
                            </div>
                        )}
                    </div>
                )}
                <DialogFooter className="gap-2 sm:justify-between">
                    {canArchive ? (
                        <Button variant="ghost" disabled={busy} className="text-muted-foreground hover:text-destructive"
                            onClick={() => confirming ? void save({ archived: true }, t("archived"), areaPageHref(area.kind)) : setConfirming(true)}>{confirming ? t("archiveNow") : t("archive")}</Button>
                    ) : <span />}
                    <div className="flex gap-2">
                        <Button variant="ghost" onClick={() => confirming ? setConfirming(false) : onClose()}>{tc("cancel")}</Button>
                        {!confirming && <Button disabled={busy || !name.trim() || (name.trim() === area.name && kind === area.kind)} onClick={() => void save({ name: name.trim(), type: kind }, t("updated"), areaHref({ id: area.id, kind }))}>{t("save")}</Button>}
                    </div>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
