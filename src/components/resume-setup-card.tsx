"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { IconArrowRight, IconLoader2, IconRocket } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";

/**
 * Home, for owners and admins whose company has no agents after setup was
 * finished early or put off: one clear next step that opens setup again.
 */
export function ResumeSetupCard() {
    const t = useTranslations("onboarding.resume");
    const router = useRouter();
    const [busy, setBusy] = useState(false);

    async function resume() {
        setBusy(true);
        await fetch("/api/onboarding", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "resume" }) }).catch(() => null);
        router.refresh();
    }

    return (
        <section className="flex flex-col gap-4 rounded-2xl border border-cyan-400/30 bg-cyan-400/[0.06] p-5 sm:flex-row sm:items-center">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-cyan-400/15">
                <IconRocket className="h-5 w-5 text-cyan-800 dark:text-cyan-200" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
                <h2 className="text-base font-semibold text-foreground">{t("title")}</h2>
                <p className="mt-1 text-sm leading-6 text-muted-foreground">{t("body")}</p>
            </div>
            <Button onClick={() => void resume()} disabled={busy} className="shrink-0">
                {busy ? <IconLoader2 className="h-4 w-4 animate-spin" /> : null}{t("action")}{!busy && <IconArrowRight className="h-4 w-4" />}
            </Button>
        </section>
    );
}
