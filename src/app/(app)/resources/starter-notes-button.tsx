"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { IconBook } from "@tabler/icons-react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

/** Owners and admins: bring the starter notes up to this version (POST /api/settings/starter-doctrine). Edited notes are kept. */
export function StarterNotesButton() {
    const t = useTranslations("resources.starterNotes");
    const tc = useTranslations("common");
    const router = useRouter();
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);

    const update = async () => {
        if (busy) return;
        setBusy(true);
        try {
            const res = await fetch("/api/settings/starter-doctrine", { method: "POST" });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || t("failed"));
            toast.success(t("updated", { updated: data.updated, created: data.created, suggestions: data.suggestions }));
            setOpen(false);
            router.refresh();
        } catch (error) {
            toast.error(error instanceof Error ? error.message : t("failed"));
        } finally {
            setBusy(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
                <Button variant="outline" className="min-h-11"><IconBook className="h-4 w-4" />{t("trigger")}</Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-md">
                <DialogHeader>
                    <DialogTitle>{t("title")}</DialogTitle>
                    <DialogDescription>{t("body")}</DialogDescription>
                </DialogHeader>
                <DialogFooter>
                    <Button variant="outline" className="min-h-11" onClick={() => setOpen(false)}>{tc("cancel")}</Button>
                    <Button className="min-h-11" onClick={() => void update()} disabled={busy}>{busy ? t("updating") : t("confirm")}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
