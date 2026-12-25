"use client";

import { useMemo } from "react";
import { useTranslations } from "next-intl";
import { settingsDestinations } from "@/lib/settings-search";
import type { SettingsAccess } from "@/lib/settings-navigation";

/** Settings destinations with their words in the reader's language (settings search and the command palette). */
export function useSettingsDestinations(access: SettingsAccess): { key: string; label: string; hint: string; words: string; href: string }[] {
    const t = useTranslations("settings");
    const { isAdmin, instanceAdmin, modules } = access;
    return useMemo(() => settingsDestinations({ isAdmin, instanceAdmin, modules }).map((d) => d.kind === "tab"
        ? { key: d.key, href: d.href, label: t(`items.${d.tab}`), hint: t("page.title"), words: t(`items.${d.tab}Description`) }
        : { key: d.key, href: d.href, label: t(`search.entries.${d.id}.label`), hint: d.tab ? t(`items.${d.tab}`) : t("search.elsewhere"), words: t(`search.entries.${d.id}.words`) }), [t, isAdmin, instanceAdmin, modules]);
}
