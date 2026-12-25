"use client";

import { useCallback, useEffect, useState } from "react";
import { IconBell, IconCheck, IconMail } from "@tabler/icons-react";
import { useTranslations } from "next-intl";
import { EmailSetupCard } from "./email-setup-card";
import { TeamChannelCard } from "./team-channel-card";
import { cn } from "@/lib/utils";
import { SettingsSwitch as Toggle } from "@/components/ui/settings-switch";

type Kind = { kind: string; label: string };
/**
 * Everything about being told: your own email choices, the company's Slack or
 * Discord channel (admins), and the mail server it all is sent from (whoever runs the installation).
 * Everything always reaches the in-app inbox (the bell in the sidebar).
 */
export function NotificationSettingsTab({ isAdmin, instanceAdmin }: { isAdmin: boolean; instanceAdmin: boolean }) {
    const t = useTranslations("settings.notifications");
    const tc = useTranslations("common");
    const [kinds, setKinds] = useState<Kind[]>([]);
    const [emailKinds, setEmailKinds] = useState<string[]>([]);
    const [emailConfigured, setEmailConfigured] = useState(true);
    const [savedPrefs, setSavedPrefs] = useState(false);
    const [savingPrefs, setSavingPrefs] = useState(false);
    const [prefsLoaded, setPrefsLoaded] = useState(false);
    const [prefsError, setPrefsError] = useState<string | null>(null);


    const loadPrefs = useCallback(async () => {
        setPrefsError(null);
        try {
            const res = await fetch("/api/notifications/preferences");
            if (!res.ok) throw new Error("load");
            const data = await res.json();
            setKinds(data.kinds);
            setEmailKinds(data.emailKinds);
            setEmailConfigured(data.emailConfigured);
            setPrefsLoaded(true);
        } catch {
            setPrefsError(t("prefsLoadFailed"));
        }
    }, [t]);
    useEffect(() => { void loadPrefs(); }, [loadPrefs]);

    const savePrefs = async (next: string[]) => {
        if (!prefsLoaded || savingPrefs) return;
        const previous = emailKinds;
        setSavingPrefs(true);
        setSavedPrefs(false);
        setPrefsError(null);
        setEmailKinds(next);
        try {
            const res = await fetch("/api/notifications/preferences", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ emailKinds: next }) });
            if (!res.ok) throw new Error("save");
            setSavedPrefs(true);
            setTimeout(() => setSavedPrefs(false), 1500);
        } catch {
            setEmailKinds(previous);
            setPrefsError(t("prefsSaveFailed"));
        } finally {
            setSavingPrefs(false);
        }
    };

    return (
        <section id="notifications" className={cn("grid items-start gap-5", isAdmin && "@min-[860px]:grid-cols-2")}>
            <article id="email-alerts" className="@container scroll-mt-6 emperor-panel rounded-2xl p-4 sm:rounded-2xl sm:p-6">
                <div className="flex items-center gap-3">
                    <span className="grid h-9 w-9 place-items-center rounded-xl border border-cyan-400/25 bg-cyan-400/10 text-primary"><IconMail className="h-4 w-4" /></span>
                    <div className="min-w-0 flex-1">
                        <h2 className="text-base font-semibold text-foreground">{t("emailTitle")}</h2>
                        <p className="text-xs text-muted-foreground">{t.rich("emailIntro", { bell: () => <IconBell className="inline h-3 w-3" /> })}</p>
                    </div>
                    {savedPrefs && <span className="inline-flex items-center gap-1 text-xs text-emerald-700 dark:text-emerald-400"><IconCheck className="h-3.5 w-3.5" />{t("saved")}</span>}
                </div>
                {!prefsLoaded && !prefsError && <p role="status" className="mt-4 text-sm text-muted-foreground">{t("loadingPrefs")}</p>}
                {prefsError && <p role="alert" className="mt-4 text-sm text-destructive">{prefsError} {!prefsLoaded && <button type="button" onClick={() => void loadPrefs()} className="min-h-11 px-2 underline">{tc("retry")}</button>}</p>}
                {!emailConfigured && (
                    <p className="mt-4 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                        {instanceAdmin ? t.rich("emailOffAdmin", { setup: (chunks) => <a href="#email-setup" className="font-medium underline">{chunks}</a> }) : t("emailNotConfigured")}
                    </p>
                )}
                <ul className="mt-4 divide-y divide-border @min-[580px]:grid @min-[580px]:grid-cols-2 @min-[580px]:gap-x-10 @min-[580px]:divide-y-0">
                    {kinds.map(({ kind, label }) => (
                        <li key={kind} className="flex items-center justify-between gap-3 py-2.5">
                            <span className="text-sm text-foreground">{label}</span>
                            <Toggle
                                label={label}
                                disabled={savingPrefs || !prefsLoaded}
                                checked={emailKinds.includes(kind)}
                                onChange={(on) => void savePrefs(on ? [...emailKinds, kind] : emailKinds.filter((k) => k !== kind))}
                            />
                        </li>
                    ))}
                </ul>
            </article>
            {isAdmin && (
                <div className="@container min-w-0 space-y-5">
                    {instanceAdmin && <EmailSetupCard onChanged={() => void loadPrefs()} />}
                    <TeamChannelCard />
                </div>
            )}
        </section>
    );
}
