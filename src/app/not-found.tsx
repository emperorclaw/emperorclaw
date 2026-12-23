"use client";

// A client component, so the 404 page stays static (no server-side locale read).
import Link from "next/link";
import { IconFileUnknown } from "@tabler/icons-react";
import { useTranslations } from "next-intl";

export default function NotFound() {
    const t = useTranslations("errors");
    return (
        <div className="flex min-h-dvh items-center justify-center bg-background p-4">
            <div className="emperor-panel max-w-md space-y-4 rounded-2xl p-8 text-center">
                <IconFileUnknown className="mx-auto h-10 w-10 text-primary" />
                <h1 className="text-lg font-semibold text-foreground">{t("notFoundTitle")}</h1>
                <p className="text-sm text-muted-foreground">
                    {t("notFoundBody")}
                </p>
                <Link
                    href="/"
                    className="inline-flex min-h-11 items-center rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground transition hover:bg-primary/90 active:scale-[0.97]"
                >
                    {t("goHome")}
                </Link>
            </div>
        </div>
    );
}
