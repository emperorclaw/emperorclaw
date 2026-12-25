"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { IconSearch, IconX } from "@tabler/icons-react";
import { useSettingsDestinations } from "@/components/use-settings-destinations";
import { matchSettings } from "@/lib/settings-search";
import type { SettingsAccess } from "@/lib/settings-navigation";
import { cn } from "@/lib/utils";

const MAX_RESULTS = 8;

/** Find a setting by the words you would use for it. Opens the tab at the right card. */
export function SettingsSearch({ access }: { access: SettingsAccess }) {
    const t = useTranslations("settings.search");
    const router = useRouter();
    const listId = useId();
    const inputRef = useRef<HTMLInputElement>(null);
    const [query, setQuery] = useState("");
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(0);
    const destinations = useSettingsDestinations(access);
    const results = useMemo(() => matchSettings(query, destinations).slice(0, MAX_RESULTS), [query, destinations]);
    const showing = open && query.trim().length > 0;

    // "/" puts the cursor here, as in most settings pages.
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
            if ((event.target as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable=true], [role=dialog]")) return;
            event.preventDefault();
            inputRef.current?.focus();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);

    const go = (href: string) => {
        setQuery("");
        setOpen(false);
        inputRef.current?.blur();
        router.push(href, { scroll: false });
    };

    return (
        <div className="relative" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
            <IconSearch className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <input ref={inputRef} type="text" role="combobox" aria-label={t("label")} aria-expanded={showing} aria-controls={listId} aria-autocomplete="list"
                aria-activedescendant={showing && results[active] ? `${listId}-${active}` : undefined}
                value={query} placeholder={t("placeholder")} autoComplete="off"
                onChange={(event) => { setQuery(event.target.value); setActive(0); setOpen(true); }}
                onFocus={() => setOpen(true)}
                onKeyDown={(event) => {
                    if (event.key === "Escape") { setQuery(""); setOpen(false); }
                    else if (event.key === "ArrowDown" && results.length) { event.preventDefault(); setActive((n) => (n + 1) % results.length); }
                    else if (event.key === "ArrowUp" && results.length) { event.preventDefault(); setActive((n) => (n - 1 + results.length) % results.length); }
                    else if (event.key === "Enter" && results[active]) { event.preventDefault(); go(results[active].href); }
                }}
                className="h-11 w-full rounded-xl border border-border bg-card pl-9 pr-9 text-base text-foreground outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 md:h-10 md:text-sm" />
            {query && <button type="button" aria-label={t("clear")} onClick={() => { setQuery(""); inputRef.current?.focus(); }} className="absolute right-0 top-0 grid h-full w-10 place-items-center text-muted-foreground hover:text-foreground"><IconX className="h-3.5 w-3.5" aria-hidden /></button>}
            {showing && (
                <div className="ec-appear absolute left-0 top-[calc(100%+0.375rem)] z-40 w-full min-w-[min(20rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-(--shadow-pop)">
                    <ul id={listId} role="listbox" aria-label={t("results")} className="max-h-[60vh] overflow-y-auto p-1">
                        {results.map((result, i) => (
                            <li key={result.key} id={`${listId}-${i}`} role="option" aria-selected={i === active}
                                onMouseDown={(event) => event.preventDefault()} onMouseEnter={() => setActive(i)} onClick={() => go(result.href)}
                                className={cn("flex min-h-11 cursor-pointer flex-col justify-center rounded-lg px-3 py-1.5", i === active && "bg-accent")}>
                                <span className="text-sm font-medium text-foreground">{result.label}</span>
                                <span className="text-xs text-muted-foreground">{result.hint}</span>
                            </li>
                        ))}
                    </ul>
                    {results.length === 0 && <p role="status" className="px-4 py-4 text-sm text-muted-foreground">{t("none", { q: query.trim() })}</p>}
                </div>
            )}
        </div>
    );
}
