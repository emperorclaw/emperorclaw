"use client";

import { useState } from "react";
import { IconAlertTriangle, IconCircleCheck, IconCopy, IconKey, IconPlus } from "@tabler/icons-react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { appNameOf, TOKEN_KINDS, tokenExpiryMatters, tokenIdle, tokenKind } from "@/lib/token-kind";
import type { SettingsToken } from "./settings-token";

type TokenScope = "mcp_full" | "mcp_danger" | "requests" | "read_only";
const CALLBACK_EXAMPLE = "https://your-platform.example/emperor/callback";
const CALLBACK_SHORT_EXAMPLE = "https://…/callback";

/** Token scopes with a label under settings.tokens.scopes. */
function tokenScopeKey(scope: string): TokenScope {
    return scope === "read_only" || scope === "mcp_danger" || scope === "requests" ? scope : "mcp_full";
}

/** Settings → API tokens (owners and admins): make a token, and see every live one grouped by what uses it. */
export function ApiTokensTab({ tokens, setTokens, canLeaseSecrets, onRevoke, revokingId, confirmingId, now }: {
    tokens: SettingsToken[];
    setTokens: (update: (tokens: SettingsToken[]) => SettingsToken[]) => void;
    /** Only owners may make a token that can read stored secrets (POST /api/settings/tokens). */
    canLeaseSecrets: boolean;
    onRevoke: (id: string) => void;
    revokingId: string | null;
    confirmingId: string | null;
    /** The page's clock, for "not used in a while". */
    now: number;
}) {
    const t = useTranslations("settings.tokens");
    const ts = useTranslations("settings");
    const tc = useTranslations("common");
    const format = useFormatter();
    const [name, setName] = useState("");
    const [scope, setScope] = useState<TokenScope>("mcp_full");
    const [callback, setCallback] = useState("");
    const [privateChats, setPrivateChats] = useState(false);
    const [generating, setGenerating] = useState(false);
    const [secret, setSecret] = useState<{ id: string; value: string } | null>(null);
    const [copied, setCopied] = useState(false);
    const [editingCallbackId, setEditingCallbackId] = useState<string | null>(null);
    const [callbackDraft, setCallbackDraft] = useState("");

    const create = async () => {
        if (!name.trim() || generating) return;
        setGenerating(true);
        setSecret(null);
        try {
            const res = await fetch("/api/settings/tokens", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    name: name.trim(),
                    scope,
                    ...(scope === "requests" && callback.trim() ? { callbackUrl: callback.trim() } : {}),
                    ...(scope === "read_only" && privateChats ? { includePrivateChats: true } : {}),
                }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                toast.error(data.error || t("createFailed"));
                return;
            }
            setTokens((prev) => [data.token, ...prev]);
            setSecret({ id: data.token.id, value: data.secret });
            setName("");
            setScope("mcp_full");
            setCallback("");
            setPrivateChats(false);
            toast.success(t("created"));
        } catch {
            toast.error(t("createFailed"));
        } finally {
            setGenerating(false);
        }
    };

    const saveCallback = async (tokenId: string, callbackUrl: string | null) => {
        try {
            const res = await fetch(`/api/settings/tokens/${tokenId}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ callbackUrl }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                toast.error(data.error || t("callbackFailed"));
                return;
            }
            setTokens((prev) => prev.map((token) => (token.id === tokenId ? { ...token, callbackUrlHint: data.token.callbackUrlHint } : token)));
            setEditingCallbackId(null);
            setCallbackDraft("");
            toast.success(callbackUrl ? t("callbackSaved") : t("callbackRemoved"));
        } catch {
            toast.error(t("callbackFailed"));
        }
    };

    const copySecret = async () => {
        if (!secret) return;
        try {
            await navigator.clipboard.writeText(secret.value);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
        } catch {
            toast.error(tc("copyFailed"));
        }
    };

    const shownSecret = secret && tokens.some((token) => token.id === secret.id) ? secret : null;
    const groups = TOKEN_KINDS.map((kind) => ({ kind, items: tokens.filter((token) => tokenKind(token) === kind) })).filter((group) => group.items.length > 0);
    const day = (iso: string) => format.dateTime(new Date(iso), { dateStyle: "medium" });

    return (
        <section className="space-y-4">
            <article className="emperor-panel rounded-2xl p-4 sm:p-6">
                <h2 className="flex items-center gap-2 text-base font-semibold text-foreground"><IconKey className="h-5 w-5 text-primary" />{t("createTitle")}</h2>
                <p className="mt-1 text-sm leading-6 text-muted-foreground">
                    {t.rich("createIntro", { link: (chunks) => <Link href="/settings?tab=apps" className="text-primary underline underline-offset-2">{chunks}</Link> })}
                </p>
                <form className="mt-5 space-y-4" onSubmit={(event) => { event.preventDefault(); void create(); }}>
                    <div className="grid gap-4 sm:grid-cols-2">
                        <label className="block space-y-2">
                            <span className="text-sm font-medium text-foreground">{t("name")}</span>
                            <Input type="text" placeholder={t("namePlaceholder")} value={name} onChange={(event) => setName(event.target.value)} className="h-11" />
                        </label>
                        <label className="block space-y-2">
                            <span className="text-sm font-medium text-foreground">{t("accessLevel")}</span>
                            <Select value={scope} onChange={(event) => setScope(event.target.value as TokenScope)}
                                className="h-11 w-full rounded-xl border border-border bg-muted/30 px-3 text-sm text-foreground outline-none focus:border-cyan-300/60 focus:ring-2 focus:ring-cyan-300/20">
                                <option value="mcp_full">{t("options.mcp_full")}</option>
                                <option value="requests">{t("options.requests")}</option>
                                <option value="read_only">{t("options.read_only")}</option>
                                {canLeaseSecrets && <option value="mcp_danger">{t("options.mcp_danger")}</option>}
                            </Select>
                        </label>
                    </div>
                    <p className="text-xs leading-5 text-muted-foreground">{t(`help.${scope}`)}</p>
                    {scope === "requests" && (
                        <label className="block space-y-2">
                            <span className="text-sm font-medium text-foreground">{t("callbackUrl")} <span className="font-normal text-muted-foreground">{t("optional")}</span></span>
                            <Input type="url" placeholder={CALLBACK_EXAMPLE} value={callback} onChange={(event) => setCallback(event.target.value)} />
                            <span className="block text-xs leading-5 text-muted-foreground">{t("callbackHint")}</span>
                        </label>
                    )}
                    {scope === "read_only" && (
                        <label className="flex items-start gap-3 rounded-xl border border-border bg-muted/20 p-3">
                            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-cyan-400" checked={privateChats} onChange={(event) => setPrivateChats(event.target.checked)} />
                            <span className="space-y-1">
                                <span className="block text-sm font-medium text-foreground">{ts("displays.privateChats")}</span>
                                <span className="block text-xs leading-5 text-muted-foreground">{ts("displays.privateChatsHelp")}</span>
                            </span>
                        </label>
                    )}
                    <Button type="submit" disabled={!name.trim() || generating} className="min-h-11"><IconPlus className="h-4 w-4" />{generating ? t("creating") : t("create")}</Button>
                </form>

                {shownSecret && (
                    <div role="status" className="mt-6 rounded-2xl border border-emerald-500/20 bg-emerald-500/10 p-4">
                        <div className="flex items-start gap-3">
                            <IconAlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-300" />
                            <div>
                                <h3 className="font-medium text-emerald-800 dark:text-emerald-200">{t("createdTitle")}</h3>
                                <p className="mt-1 text-sm text-emerald-700 dark:text-emerald-100/75">{t("copyNow")}</p>
                            </div>
                        </div>
                        <div className="mt-4 flex overflow-hidden rounded-xl border border-border bg-muted/30">
                            <code className="min-w-0 flex-1 overflow-x-auto px-4 py-3 font-mono text-sm text-foreground">{shownSecret.value}</code>
                            <button type="button" onClick={() => void copySecret()} aria-label={copied ? tc("copied") : tc("copy")} className="min-w-11 cursor-pointer border-l border-border px-4 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
                                {copied ? <IconCircleCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-300" /> : <IconCopy className="h-4 w-4" />}
                            </button>
                        </div>
                    </div>
                )}
            </article>

            {groups.length === 0 && <p className="rounded-2xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">{t("empty")}</p>}
            {groups.map(({ kind, items }) => (
                <article key={kind} className="emperor-panel overflow-hidden rounded-2xl">
                    <div className="border-b border-border p-4 sm:px-6">
                        <h2 className="flex items-baseline gap-2 text-base font-semibold text-foreground">{t(`groups.${kind}.title`)}<span className="text-sm font-normal tabular-nums text-muted-foreground">{items.length}</span></h2>
                        <p className="mt-1 text-sm leading-6 text-muted-foreground">{t(`groups.${kind}.hint`)}</p>
                    </div>
                    <ul className="divide-y divide-border">
                        {items.map((token) => {
                            const idle = tokenIdle(token, now);
                            const title = kind === "app" ? appNameOf(token.name) : token.agentName ?? token.name;
                            const scopeKey = tokenScopeKey(token.scope);
                            // What a group always has goes without saying; only the exception is labelled.
                            const showScope = kind === "other" || scopeKey === "mcp_danger";
                            return (
                                <li key={token.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
                                    <div className="min-w-0">
                                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                            <h3 className="min-w-0 break-words text-sm font-medium text-foreground">{title}</h3>
                                            {showScope && <span className="rounded-full border border-cyan-400/20 bg-cyan-400/10 px-2 py-0.5 text-xs font-medium text-cyan-700 dark:text-cyan-200">{t(`scopes.${scopeKey}`)}</span>}
                                            {token.agentRemoved
                                                ? <span className="rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-800 dark:text-amber-200">{t("agentRemoved")}</span>
                                                : idle && <span className="rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-800 dark:text-amber-200">{t(idle === "never" ? "neverUsedBadge" : "idleBadge")}</span>}
                                            {token.includePrivateChats && <span className="text-xs text-muted-foreground">{t("plusPrivateChats")}</span>}
                                            {token.includeAgentThoughts && <span className="text-xs text-muted-foreground">{t("plusThoughts")}</span>}
                                        </div>
                                        <p className="mt-1 break-words text-xs leading-5 text-muted-foreground">
                                            {[
                                                token.agentName && token.agentName !== token.name ? token.name : null,
                                                t("lastUsed", { when: token.lastUsedAt ? format.dateTime(new Date(token.lastUsedAt), { dateStyle: "medium", timeStyle: "short" }) : t("never") }),
                                                t("createdOn", { date: day(token.createdAt) }),
                                                tokenExpiryMatters(token.expiresAt, now) ? t("expiresOn", { date: day(token.expiresAt) }) : null,
                                            ].filter(Boolean).join(" · ")}
                                        </p>
                                        {token.scope === "requests" && (
                                            editingCallbackId === token.id ? (
                                                <div className="mt-2 flex flex-wrap items-center gap-2">
                                                    <Input type="url" className="h-11 max-w-xs text-sm" placeholder={CALLBACK_SHORT_EXAMPLE} value={callbackDraft} onChange={(event) => setCallbackDraft(event.target.value)} aria-label={t("callbackUrl")} />
                                                    <Button size="sm" onClick={() => void saveCallback(token.id, callbackDraft.trim())} disabled={!callbackDraft.trim()}>{tc("save")}</Button>
                                                    <Button size="sm" variant="ghost" onClick={() => setEditingCallbackId(null)}>{tc("cancel")}</Button>
                                                </div>
                                            ) : (
                                                <p className="mt-1 text-xs text-muted-foreground">
                                                    {t("callbackLabel")} {token.callbackUrlHint ? <span className="font-mono">{token.callbackUrlHint}</span> : t("callbackNone")}{" · "}
                                                    <button type="button" className="cursor-pointer text-primary hover:underline" onClick={() => { setEditingCallbackId(token.id); setCallbackDraft(""); }}>{token.callbackUrlHint ? t("change") : tc("add")}</button>
                                                    {token.callbackUrlHint && <>{" · "}<button type="button" className="cursor-pointer text-muted-foreground hover:underline" onClick={() => void saveCallback(token.id, null)}>{tc("remove")}</button></>}
                                                </p>
                                            )
                                        )}
                                    </div>
                                    <Button variant="outline" size="sm" className="min-h-11 shrink-0 self-start hover:border-destructive/40 hover:text-destructive sm:self-auto" onClick={() => onRevoke(token.id)} disabled={revokingId === token.id}>
                                        {revokingId === token.id ? ts("displays.revoking") : confirmingId === token.id ? ts("displays.confirmRevoke") : ts("displays.revoke")}
                                    </Button>
                                </li>
                            );
                        })}
                    </ul>
                </article>
            ))}
        </section>
    );
}
