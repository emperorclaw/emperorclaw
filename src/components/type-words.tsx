"use client";

import type { ReactNode } from "react";
import { NextIntlClientProvider, useLocale, useMessages, useNow, useTimeZone } from "next-intl";
import { withTypeWords } from "@/i18n/work-terms";
import { handleIntlError, intlMessageFallback } from "@/i18n/fallback";

/** The page of one type of area, in the company's own words for it ("Location", "Locations"). */
export function TypeWords({ kind, words, children }: { kind: string; words: { one: string; many: string } | null; children: ReactNode }) {
    const messages = useMessages();
    // A nested provider takes nothing from the one around it.
    const locale = useLocale();
    const timeZone = useTimeZone();
    const now = useNow();
    if (!words) return <>{children}</>;
    return (
        <NextIntlClientProvider locale={locale} timeZone={timeZone} now={now} messages={withTypeWords(messages, kind === "product" ? "products" : "customers", words)} onError={handleIntlError} getMessageFallback={intlMessageFallback}>
            {children}
        </NextIntlClientProvider>
    );
}
