"use client";

import { useTranslations } from "next-intl";
import { isBuiltInGroup } from "@/lib/collection-groups";

/** What a collection group is called on screen: translated when built in, else the company's own word. */
export function useGroupLabel(): (group: string) => string {
    const t = useTranslations("collections.groups");
    return (group) => (isBuiltInGroup(group) ? t(group) : group);
}
