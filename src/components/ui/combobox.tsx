"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Popover as PopoverPrimitive } from "radix-ui";
import { IconCheck, IconChevronDown, IconPlus, IconSearch } from "@tabler/icons-react";
import { cn } from "@/lib/utils";

export type ComboboxOption = { value: string; label: string; description?: string | null };

/**
 * A select with a search box, for lists that can grow long (customers,
 * people, linked records). Built on Radix Popover so it works inside dialogs.
 * With `onQueryChange` the search runs on the server and options are shown as given.
 * With `onCreate`, a search that matches nothing exactly offers "Add …" last.
 */
export function Combobox({
    id, value, options, onChange, placeholder, searchPlaceholder, disabled, required, onQueryChange, className, loading, onCreate, createLabel,
}: {
    id?: string;
    value: string;
    options: ComboboxOption[];
    onChange: (value: string) => void;
    placeholder: string;
    searchPlaceholder?: string;
    disabled?: boolean;
    required?: boolean;
    onQueryChange?: (query: string) => void;
    className?: string;
    loading?: boolean;
    /** Make a new option from the search text; resolves to its value (null = not made). */
    onCreate?: (text: string) => Promise<string | null>;
    createLabel?: (text: string) => string;
}) {
    const t = useTranslations("common");
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [active, setActive] = useState(0);
    const listRef = useRef<HTMLDivElement>(null);
    const listId = useId();
    const selected = options.find((o) => o.value === value);
    const [creating, setCreating] = useState(false);
    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q || onQueryChange) return options;
        return options.filter((o) => `${o.label} ${o.description ?? ""}`.toLowerCase().includes(q));
    }, [options, query, onQueryChange]);
    const text = query.trim();
    const canCreate = !!onCreate && text.length > 0 && !options.some((o) => o.label.trim().toLowerCase() === text.toLowerCase());
    const create = async () => {
        if (!onCreate || creating) return;
        setCreating(true);
        try {
            const made = await onCreate(text);
            if (made) choose(made);
        } finally {
            setCreating(false);
        }
    };

    useEffect(() => {
        listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
    }, [active]);

    const setOpenState = (next: boolean) => {
        setOpen(next);
        if (!next) { setQuery(""); onQueryChange?.(""); }
        else setActive(Math.max(0, options.findIndex((o) => o.value === value)));
    };
    const choose = (v: string) => { onChange(v); setOpenState(false); };

    return (
        <PopoverPrimitive.Root open={open} onOpenChange={setOpenState}>
            <PopoverPrimitive.Trigger asChild disabled={disabled}>
                <button id={id} type="button" role="combobox" aria-expanded={open} aria-controls={listId} aria-required={required || undefined}
                    className={cn(
                        "inline-flex h-10 w-full min-w-0 items-center justify-between gap-2 rounded-xl border border-border px-3 text-left text-sm shadow-sm outline-none transition-[border-color,background-color,box-shadow]",
                        "bg-black/[0.02] hover:bg-black/[0.035] dark:bg-white/[0.035] dark:hover:bg-white/[0.05]",
                        "data-[state=open]:border-ring data-[state=open]:ring-2 data-[state=open]:ring-ring/30 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30",
                        "disabled:cursor-not-allowed disabled:opacity-50",
                        className,
                    )}>
                    <span className={cn("truncate", !selected && "text-muted-foreground")}>{selected?.label ?? placeholder}</span>
                    <IconChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                </button>
            </PopoverPrimitive.Trigger>
            <PopoverPrimitive.Portal>
                <PopoverPrimitive.Content align="start" sideOffset={6} collisionPadding={12}
                    onOpenAutoFocus={(e) => { e.preventDefault(); (e.currentTarget as HTMLElement).querySelector("input")?.focus(); }}
                    className="ec-materialize z-50 w-(--radix-popover-trigger-width) min-w-[220px] overflow-hidden rounded-xl border border-border bg-popover text-sm text-popover-foreground shadow-(--shadow-pop) outline-none">
                    <label className="flex items-center gap-2 border-b border-border px-3 py-2 text-muted-foreground">
                        <IconSearch aria-hidden className="size-4 shrink-0" />
                        <input value={query} placeholder={searchPlaceholder ?? t("searchEllipsis")}
                            className="w-full bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
                            onChange={(e) => { setQuery(e.target.value); setActive(0); onQueryChange?.(e.target.value); }}
                            onKeyDown={(e) => {
                                if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(filtered.length - 1, i + 1)); }
                                else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
                                else if (e.key === "Enter") { e.preventDefault(); const o = filtered[active]; if (o) choose(o.value); else if (canCreate) void create(); }
                            }} />
                    </label>
                    <div ref={listRef} id={listId} role="listbox" className="max-h-64 overflow-y-auto overscroll-contain p-1">
                        {filtered.length === 0 && !canCreate ? (
                            <div className="px-3 py-5 text-center text-muted-foreground">{loading ? t("loading") : t("noMatches")}</div>
                        ) : filtered.map((o, i) => (
                            <button key={o.value || "__none"} type="button" role="option" aria-selected={o.value === value} data-index={i}
                                onMouseEnter={() => setActive(i)} onClick={() => choose(o.value)}
                                className={cn("flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left", i === active && "bg-muted", !o.value && "text-muted-foreground")}>
                                <IconCheck aria-hidden className={cn("mt-0.5 size-4 shrink-0", o.value === value ? "text-cyan-400" : "text-transparent")} />
                                <span className="min-w-0">
                                    <span className="block truncate">{o.label}</span>
                                    {o.description ? <span className="block truncate text-xs text-muted-foreground">{o.description}</span> : null}
                                </span>
                            </button>
                        ))}
                        {canCreate && (
                            <button type="button" disabled={creating} onClick={() => void create()}
                                className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-cyan-300 hover:bg-muted disabled:opacity-60">
                                <IconPlus aria-hidden className="size-4 shrink-0" />
                                <span className="truncate">{createLabel ? createLabel(text) : text}</span>
                            </button>
                        )}
                    </div>
                </PopoverPrimitive.Content>
            </PopoverPrimitive.Portal>
        </PopoverPrimitive.Root>
    );
}
