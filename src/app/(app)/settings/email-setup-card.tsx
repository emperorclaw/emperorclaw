"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { IconMailCog, IconCircleCheck } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type State = { configured: boolean; source: "settings" | "environment" | null; host: string; port: number; user: string; from: string; hasPassword: boolean; canStoreSecrets: boolean };
type Form = { host: string; port: string; user: string; password: string; from: string };

/** Common services, so nobody has to look up a host name. */
const PROVIDERS = [
    { id: "gmail", host: "smtp.gmail.com", port: "465" },
    { id: "microsoft", host: "smtp.office365.com", port: "587" },
    { id: "resend", host: "smtp.resend.com", port: "465", user: "resend" },
    { id: "brevo", host: "smtp-relay.brevo.com", port: "587" },
    { id: "postmark", host: "smtp.postmarkapp.com", port: "587" },
] as const;
const PROBLEMS = ["host", "port", "from", "password", "secret", "auth", "connect", "rejected", "rate"] as const;

/** Settings → Notifications (whoever runs this installation): the mail server every email is sent from. */
export function EmailSetupCard({ onChanged }: { onChanged: () => void }) {
    const t = useTranslations("settings.emailSetup");
    const tc = useTranslations("common");
    const [state, setState] = useState<State | null>(null);
    const [form, setForm] = useState<Form | null>(null);
    const [failed, setFailed] = useState(false);
    const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
    const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
    const [confirming, setConfirming] = useState(false);

    const formOf = (s: State): Form => ({ host: s.host, port: String(s.port), user: s.user, password: "", from: s.from });
    const load = useCallback(async () => {
        setFailed(false);
        try {
            const res = await fetch("/api/instance/email", { cache: "no-store" });
            if (!res.ok) throw new Error("load");
            const next = await res.json() as State;
            setState(next);
            if (!next.configured) setForm(formOf(next));
        } catch { setFailed(true); }
    }, []);
    useEffect(() => { void load(); }, [load]);

    const call = async (kind: "save" | "test" | "remove", init: RequestInit): Promise<Record<string, unknown> | null> => {
        setBusy(kind);
        setMessage(null);
        try {
            const res = await fetch("/api/instance/email", { headers: { "Content-Type": "application/json" }, ...init });
            const data = await res.json().catch(() => ({})) as Record<string, unknown>;
            if (res.ok) return data;
            const problem = PROBLEMS.find((p) => p === data.code);
            setMessage({ ok: false, text: problem ? t(`problems.${problem}`) : t("problems.rejected") });
        } catch {
            setMessage({ ok: false, text: t("problems.unreachable") });
        } finally { setBusy(null); }
        return null;
    };
    const save = async (event: React.FormEvent) => {
        event.preventDefault();
        if (!form || busy) return;
        const next = await call("save", { method: "PUT", body: JSON.stringify({ ...form, port: Number(form.port) }) }) as State | null;
        if (!next) return;
        setState(next);
        setForm(null);
        setMessage({ ok: true, text: t("saved") });
        onChanged();
    };
    const test = async () => {
        const sent = await call("test", { method: "POST" });
        if (sent) setMessage({ ok: true, text: t("testSent", { email: String(sent.to ?? "") }) });
    };
    const remove = async () => {
        const next = await call("remove", { method: "DELETE" }) as State | null;
        setConfirming(false);
        if (!next) return;
        setState(next);
        setForm(next.configured ? null : formOf(next));
        onChanged();
    };
    const set = (patch: Partial<Form>) => setForm((current) => (current ? { ...current, ...patch } : current));
    const provider = form ? PROVIDERS.find((p) => p.host === form.host) : undefined;

    return (
        <article id="email-setup" className="emperor-panel scroll-mt-6 rounded-2xl p-4 sm:p-6">
            <div className="flex items-start gap-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-cyan-400/25 bg-cyan-400/10 text-primary"><IconMailCog className="h-4 w-4" aria-hidden /></span>
                <div className="min-w-0 flex-1">
                    <h2 className="text-base font-semibold text-foreground">{t("title")}</h2>
                    <p className="text-xs leading-5 text-muted-foreground">{t("intro")}</p>
                </div>
            </div>
            {failed && <p role="alert" className="mt-4 text-sm text-destructive">{t("loadFailed")} <button type="button" onClick={() => void load()} className="min-h-11 px-2 underline">{tc("retry")}</button></p>}
            {!state && !failed && <div className="mt-4 h-24 animate-pulse rounded-xl bg-muted/50" />}

            {state && !form && (
                <div className="mt-4 space-y-4">
                    <div className="flex items-start gap-3 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.07] p-3.5">
                        <IconCircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
                        <div className="min-w-0 text-sm">
                            <p className="break-words font-medium text-foreground">{t("sendsFrom", { from: state.from })}</p>
                            <p className="mt-0.5 break-words text-xs leading-5 text-muted-foreground">{state.source === "environment" ? t("fromServer", { host: state.host }) : t("through", { host: state.host })}</p>
                        </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                        <Button type="button" className="min-h-11" onClick={() => void test()} disabled={busy !== null}>{busy === "test" ? t("testing") : t("test")}</Button>
                        <Button type="button" variant="outline" className="min-h-11" onClick={() => { setForm(formOf(state)); setMessage(null); }} disabled={busy !== null}>{t("change")}</Button>
                        {state.source === "settings" && (confirming
                            ? <Button type="button" variant="destructive" className="min-h-11" onClick={() => void remove()} disabled={busy !== null}>{t("confirmRemove")}</Button>
                            : <Button type="button" variant="ghost" className="min-h-11" onClick={() => setConfirming(true)} disabled={busy !== null}>{tc("remove")}</Button>)}
                    </div>
                </div>
            )}

            {state && form && (
                <form className="mt-4 space-y-4" onSubmit={(event) => void save(event)}>
                    <div>
                        <p className="mb-2 text-xs font-medium text-muted-foreground">{t("service")}</p>
                        <div className="flex flex-wrap gap-1.5">
                            {PROVIDERS.map((p) => (
                                <button key={p.id} type="button" aria-pressed={provider?.id === p.id} onClick={() => set({ host: p.host, port: p.port, ...("user" in p ? { user: p.user } : {}) })}
                                    className={cn("min-h-11 rounded-full border px-3.5 text-sm transition-colors md:min-h-9", provider?.id === p.id ? "border-cyan-400/50 bg-cyan-400/10 text-foreground" : "border-border text-muted-foreground hover:border-input hover:text-foreground")}>{t(`providers.${p.id}`)}</button>
                            ))}
                        </div>
                        {provider?.id === "gmail" && <p className="ec-appear mt-2 text-xs leading-5 text-muted-foreground">{t("gmailHint")}</p>}
                    </div>
                    <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
                        <label className="block space-y-1.5"><span className="text-sm font-medium text-foreground">{t("host")}</span><Input required value={form.host} onChange={(e) => set({ host: e.target.value })} autoCapitalize="none" spellCheck={false} /></label>
                        <label className="block space-y-1.5"><span className="text-sm font-medium text-foreground">{t("port")}</span><Input required inputMode="numeric" value={form.port} onChange={(e) => set({ port: e.target.value })} /></label>
                    </div>
                    <div className="grid gap-4 @min-[640px]:grid-cols-2">
                        <label className="block space-y-1.5"><span className="text-sm font-medium text-foreground">{t("user")}</span><Input value={form.user} onChange={(e) => set({ user: e.target.value })} autoComplete="off" autoCapitalize="none" spellCheck={false} /></label>
                        <label className="block space-y-1.5"><span className="text-sm font-medium text-foreground">{t("password")}</span><Input type="password" value={form.password} onChange={(e) => set({ password: e.target.value })} autoComplete="new-password" placeholder={state.hasPassword ? t("passwordKept") : undefined} /></label>
                    </div>
                    <label className="block space-y-1.5">
                        <span className="text-sm font-medium text-foreground">{t("from")}</span>
                        <Input required value={form.from} onChange={(e) => set({ from: e.target.value })} placeholder={t("fromExample")} autoCapitalize="none" spellCheck={false} />
                        <span className="block text-xs leading-5 text-muted-foreground">{t("fromHint")}</span>
                    </label>
                    {!state.canStoreSecrets && <p className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs leading-5 text-amber-800 dark:text-amber-200">{t("problems.secret")}</p>}
                    <div className="flex flex-wrap gap-2">
                        <Button type="submit" className="min-h-11" disabled={busy !== null || !form.host.trim() || !form.from.trim() || !state.canStoreSecrets}>{busy === "save" ? t("checking") : t("save")}</Button>
                        {state.configured && <Button type="button" variant="ghost" className="min-h-11" onClick={() => { setForm(null); setMessage(null); }} disabled={busy !== null}>{tc("cancel")}</Button>}
                    </div>
                </form>
            )}
            {message && <p role={message.ok ? "status" : "alert"} className={cn("ec-appear mt-3 text-sm leading-6", message.ok ? "text-emerald-700 dark:text-emerald-400" : "text-destructive")}>{message.text}</p>}
        </article>
    );
}
