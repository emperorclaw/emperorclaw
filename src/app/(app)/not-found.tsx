import Link from "next/link";
import { IconFileUnknown } from "@tabler/icons-react";
import { useTranslations } from "next-intl";

export default function NotFound() {
    const t = useTranslations("errors");
    return (
        <div className="flex min-h-[70dvh] items-center justify-center">
            <div className="emperor-panel max-w-md space-y-4 rounded-2xl p-8 text-center">
                <IconFileUnknown className="mx-auto h-10 w-10 text-primary" aria-hidden />
                <h1 className="text-lg font-semibold text-foreground">{t("notFoundTitle")}</h1>
                <p className="text-sm text-muted-foreground">
                    {t("notFoundBody")}
                </p>
                <Link
                    href="/"
                    className="inline-flex min-h-11 items-center rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
                >
                    {t("goHome")}
                </Link>
            </div>
        </div>
    );
}
