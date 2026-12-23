"use client";

import { useEffect } from "react";

/** Sets <html lang> to the signed-in person's language (the root layout can only say "en"). */
export function HtmlLang({ locale }: { locale: string }) {
    useEffect(() => {
        document.documentElement.lang = locale;
    }, [locale]);
    return null;
}
