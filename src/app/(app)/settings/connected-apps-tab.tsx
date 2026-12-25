"use client";

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { IconAlertTriangle, IconCircleCheck, IconCode, IconCopy, IconMessageCircle, IconPlugConnected, IconSparkles, IconTerminal2 } from "@tabler/icons-react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Swap } from "@/components/ui/motion";
import { cn } from "@/lib/utils";
import { appNameOf, tokenKind } from "@/lib/token-kind";
import type { SettingsToken } from "./settings-token";

const noSubscribe = () => () => {};
/** This installation's address; the server prints a placeholder until the browser takes over. */
const useOrigin = () => useSyncExternalStore(noSubscribe, () => window.location.origin, () => "https://your-emperorclaw-host");

/** Product names, not copy. */
const APPS = [
    { id: "claude", name: "Claude", icon: IconSparkles },
    { id: "chatgpt", name: "ChatGPT", icon: IconMessageCircle },
    { id: "claudeCode", name: "Claude Code", icon: IconTerminal2 },
    { id: "codex", name: "Codex", icon: IconCode },
] as const;
type AppId = typeof APPS[number]["id"] | "other";

/** Commands and config, never translated (only the token placeholder is). */
const claudeCodeCommand = (url: string) => `claude mcp add --transport http emperorclaw ${url}`;
const claudeCodeTokenCommand = (url: string, token: string) => `claude mcp add --transport http emperorclaw ${url} --header "Authorization: Bearer <${token}>"`;
const CLAUDE_DESKTOP_FILE = "claude_desktop_config.json";
const CODEX_TOKEN_ENV = "EMPEROR_CLAW_TOKEN";
const codexCommand = (url: string) => `codex mcp add emperorclaw --url ${url}`;
const CODEX_LOGIN = "codex mcp login emperorclaw";
const codexTokenCommand = (url: string) => `codex mcp add emperorclaw --url ${url} --bearer-token-env-var ${CODEX_TOKEN_ENV}`;
const authHeader = (token: string) => `Authorization: Bearer <${token}>`;
// Claude Desktop's config file only launches local (stdio) servers: mcp-remote
// bridges to the remote endpoint. The header value goes through env because
// Claude Desktop on Windows does not escape spaces in args.
const claudeDesktopConfig = (url: string, token: string) => `{
  "mcpServers": {
    "emperorclaw": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "${url}", "--header", "Authorization:\${EMPEROR_AUTH}"${url.startsWith("http://") ? ', "--allow-http"' : ""}],
      "env": {
        "EMPEROR_AUTH": "Bearer <${token}>"
      }
    }
  }
}`;

/** A line to copy: the address, a command or a config file. */
function CopyBlock({ label, value }: { label: string; value: string }) {
    const tc = useTranslations("common");
    const [copied, setCopied] = useState(false);
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
        } catch {
            toast.error(tc("copyFailed"));
        }
    };
    return (
        <div className="flex items-start gap-1 rounded-xl border border-border bg-background">
            <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-words px-4 py-3 font-mono text-sm leading-6 text-foreground">{value}</pre>
            <button type="button" onClick={() => void copy()} aria-label={`${copied ? tc("copied") : tc("copy")}: ${label}`} className="inline-flex min-h-12 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl px-3 text-xs font-medium text-muted-foreground transition-[color,transform] duration-100 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.97]">
                {copied ? <IconCircleCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" /> : <IconCopy className="h-4 w-4" />}
                {copied ? tc("copied") : tc("copy")}
            </button>
        </div>
    );
}

function Steps({ children }: { children: ReactNode[] }) {
    return (
        <ol className="space-y-5">
            {children.map((child, index) => (
                <li key={index} className="flex gap-3">
                    <span aria-hidden="true" className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full bg-primary/10 text-xs font-semibold tabular-nums text-primary">{index + 1}</span>
                    <div className="min-w-0 flex-1 space-y-3 text-sm leading-6 text-foreground">{child}</div>
                </li>
            ))}
        </ol>
    );
}

function More({ title, children }: { title: string; children: ReactNode }) {
    return (
        <details className="mt-6 border-t border-border pt-2">
            <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium text-muted-foreground hover:text-foreground">{title}</summary>
            <div className="space-y-3 pb-1 pt-1 text-sm leading-6 text-muted-foreground">{children}</div>
        </details>
    );
}

/** Settings → Claude, ChatGPT & other apps (owners and admins): how to connect an AI app, and which ones are connected. */
export function ConnectedAppsTab({ tokens, onRefresh, onDisconnect, disconnectingId, confirmingId }: {
    tokens: SettingsToken[];
    /** Re-read the list: the person signs in from another window and comes back. */
    onRefresh: () => void;
    onDisconnect: (id: string) => void;
    disconnectingId: string | null;
    confirmingId: string | null;
}) {
    const t = useTranslations("settings.apps");
    const format = useFormatter();
    const origin = useOrigin();
    const url = `${origin}/mcp`;
    const [app, setApp] = useState<AppId>("claude");
    const connected = tokens.filter((token) => tokenKind(token) === "app");
    const yourToken = t("yourToken");
    // Claude and ChatGPT call in from their own servers: a private or plain-http address cannot work.
    const cloudCannotReach = !origin.startsWith("https://");
    const tokensLink = (chunks: ReactNode) => <Link href="/settings?tab=tokens" className="text-primary underline underline-offset-2">{chunks}</Link>;
    const strong = (chunks: ReactNode) => <strong className="font-semibold text-foreground">{chunks}</strong>;

    useEffect(() => {
        const onFocus = () => onRefresh();
        window.addEventListener("focus", onFocus);
        return () => window.removeEventListener("focus", onFocus);
    }, [onRefresh]);

    const choices: { id: AppId; name: string; icon: typeof IconCode }[] = [...APPS, { id: "other", name: t("otherApp"), icon: IconPlugConnected }];
    const address = <CopyBlock label={t("address")} value={url} />;

    return (
        <section className="space-y-4">
            <article className="emperor-panel rounded-2xl p-4 sm:p-6">
                <h2 className="text-base font-semibold text-foreground">{t("connectTitle")}</h2>
                <p className="mt-1 text-sm leading-6 text-muted-foreground">{t("connectIntro")}</p>
                <div role="group" aria-label={t("chooseApp")} className="mt-4 flex flex-wrap gap-2">
                    {choices.map((choice) => (
                        <button key={choice.id} type="button" aria-pressed={app === choice.id} onClick={() => setApp(choice.id)}
                            className={cn("inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border px-4 text-sm font-medium transition-[color,background-color,border-color,transform] duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.97]",
                                app === choice.id ? "border-primary/40 bg-primary/10 text-primary" : "border-border bg-card text-muted-foreground hover:text-foreground")}>
                            <choice.icon aria-hidden="true" className="h-4 w-4" />{choice.name}
                        </button>
                    ))}
                </div>

                <div className="mt-6">
                    <Swap id={app}>
                        {(app === "claude" || app === "chatgpt") && cloudCannotReach && (
                            <p className="mb-5 flex gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2.5 text-sm leading-6 text-amber-800 dark:text-amber-200">
                                <IconAlertTriangle aria-hidden="true" className="mt-1 h-4 w-4 shrink-0" />{t("needsHttps", { app: app === "claude" ? "Claude" : "ChatGPT" })}
                            </p>
                        )}
                        {app === "claude" && (
                            <>
                                <Steps>{[
                                    <p key="open">{t.rich("claude.open", { strong })}</p>,
                                    <div key="paste" className="space-y-3"><p>{t("claude.paste")}</p>{address}</div>,
                                    <p key="approve">{t("approve")}</p>,
                                ]}</Steps>
                                <More title={t("claude.privateTitle")}>
                                    <p>{t.rich("claude.privateBody", { link: tokensLink })}</p>
                                    <CopyBlock label={CLAUDE_DESKTOP_FILE} value={claudeDesktopConfig(url, yourToken)} />
                                </More>
                            </>
                        )}
                        {app === "chatgpt" && (
                            <>
                                <Steps>{[
                                    <p key="open">{t.rich("chatgpt.open", { strong })}</p>,
                                    <div key="paste" className="space-y-3"><p>{t("chatgpt.paste")}</p>{address}</div>,
                                    <p key="approve">{t("approve")}</p>,
                                ]}</Steps>
                                <p className="mt-5 text-xs leading-5 text-muted-foreground">{t("chatgpt.plans")}</p>
                            </>
                        )}
                        {app === "claudeCode" && (
                            <>
                                <Steps>{[
                                    <div key="run" className="space-y-3"><p>{t("claudeCode.run")}</p><CopyBlock label={t("command")} value={claudeCodeCommand(url)} /></div>,
                                    <p key="sign">{t.rich("claudeCode.sign", { code: (chunks) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">{chunks}</code> })}</p>,
                                    <p key="approve">{t("approve")}</p>,
                                ]}</Steps>
                                <More title={t("tokenInstead")}>
                                    <p>{t.rich("tokenInsteadBody", { link: tokensLink })}</p>
                                    <CopyBlock label={t("command")} value={claudeCodeTokenCommand(url, yourToken)} />
                                </More>
                            </>
                        )}
                        {app === "codex" && (
                            <>
                                <Steps>{[
                                    <div key="run" className="space-y-3"><p>{t("codex.run")}</p><CopyBlock label={t("command")} value={codexCommand(url)} /></div>,
                                    <div key="sign" className="space-y-3"><p>{t("codex.sign")}</p><CopyBlock label={t("command")} value={CODEX_LOGIN} /></div>,
                                    <p key="approve">{t("approve")}</p>,
                                ]}</Steps>
                                <More title={t("tokenInstead")}>
                                    <p>{t.rich("codex.token", { link: tokensLink, code: (chunks) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">{chunks}</code> })}</p>
                                    <CopyBlock label={t("command")} value={codexTokenCommand(url)} />
                                </More>
                            </>
                        )}
                        {app === "other" && (
                            <>
                                <Steps>{[
                                    <div key="paste" className="space-y-3"><p>{t("other.paste")}</p>{address}</div>,
                                    <p key="approve">{t("approve")}</p>,
                                ]}</Steps>
                                <More title={t("tokenInstead")}>
                                    <p>{t.rich("other.token", { link: tokensLink })}</p>
                                    <CopyBlock label={t("header")} value={authHeader(yourToken)} />
                                </More>
                            </>
                        )}
                    </Swap>
                </div>
            </article>

            <article className="emperor-panel rounded-2xl p-4 sm:p-6">
                <h2 className="text-base font-semibold text-foreground">{t("connectedTitle")}</h2>
                <p className="mt-1 text-sm leading-6 text-muted-foreground">{t("connectedIntro")}</p>
                {connected.length === 0 ? (
                    <p className="mt-4 rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">{t("none")}</p>
                ) : (
                    <ul className="mt-3 divide-y divide-border">
                        {connected.map((token) => (
                            <li key={token.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                                <div className="min-w-0">
                                    <p className="truncate text-sm font-medium text-foreground">{appNameOf(token.name)}</p>
                                    <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                                        {[
                                            token.createdBy ? t("connectedBy", { name: token.createdBy }) : null,
                                            token.lastUsedAt ? t("lastUsed", { when: format.dateTime(new Date(token.lastUsedAt), { dateStyle: "medium", timeStyle: "short" }) }) : t("neverUsed"),
                                        ].filter(Boolean).join(" · ")}
                                    </p>
                                </div>
                                <Button variant="outline" size="sm" className="min-h-11" onClick={() => onDisconnect(token.id)} disabled={disconnectingId === token.id}>
                                    {disconnectingId === token.id ? t("disconnecting") : confirmingId === token.id ? t("confirmDisconnect") : t("disconnect")}
                                </Button>
                            </li>
                        ))}
                    </ul>
                )}
            </article>
        </section>
    );
}
