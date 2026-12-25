"use client";

import { AccountSecurity } from "./account-security";
import { MfaSetting } from "./mfa-setting";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";
import { IconDeviceMobile, IconLanguage, IconUsers } from "@tabler/icons-react";
import type { Locale } from "@/i18n/config";
import { Select } from "@/components/ui/select";
import Link from "next/link";

/** Settings → Your profile: name, role and the person's language. */
export function ProfileTab({ identity, displayName, setDisplayName, roleTitle, setRoleTitle, onSave, saving, onLoad, loaded, error, onRetry, locale, onLocaleChange }: {
    identity: { email: string; emailVerifiedAt: string | null; createdAt: string; role: string | null } | null;
    displayName: string;
    setDisplayName: (v: string) => void;
    roleTitle: string;
    setRoleTitle: (v: string) => void;
    onSave: () => void;
    saving: boolean;
    onLoad: () => void;
    loaded: boolean;
    error: boolean;
    onRetry: () => void;
    /** The saved preference: a locale, or null for "Automatic". */
    locale: Locale | null;
    onLocaleChange: (locale: Locale | null) => void;
}) {
    const t = useTranslations("settings.profile");
    const a = useTranslations("account");
    const format = useFormatter();
    useEffect(() => { if (!loaded) onLoad(); }, [loaded, onLoad]);
    return (
        <AccountSecurity
            aside={<MfaSetting />}
            main={<>
            <section id="your-profile" className="emperor-panel scroll-mt-6 rounded-2xl p-4 sm:p-6">
                <h2 className="flex items-center text-lg font-semibold text-foreground mb-4">
                    <IconUsers className="mr-2 h-5 w-5 text-primary" /> {t("title")}
                </h2>
                <p className="text-sm text-muted-foreground mb-6">{t("intro")}</p>
                {error && <p role="alert" className="mb-4 text-sm text-destructive">{t("loadError")} <button type="button" onClick={onRetry} className="min-h-11 underline">{t("retry")}</button></p>}
                {!loaded && !error && <p role="status" className="mb-4 text-sm text-muted-foreground">{t("loading")}</p>}
                {identity && <dl className="mb-6 grid gap-x-6 gap-y-3 rounded-xl border border-border bg-muted/30 p-4 text-sm @min-[420px]:grid-cols-2">
                    <div className="@min-[420px]:col-span-2"><dt className="text-muted-foreground">{a("email")}</dt><dd className="mt-1 break-all font-medium">{identity.email}</dd><dd className="mt-1 text-xs text-muted-foreground">{a(identity.emailVerifiedAt ? "verified" : "unverified")}</dd></div>
                    <div><dt className="text-muted-foreground">{a("accessRole")}</dt><dd className="mt-1">{identity.role ? ({ owner: a("roles.owner"), admin: a("roles.admin"), member: a("roles.member"), viewer: a("roles.viewer"), instance_admin: a("roles.instance_admin") } as Record<string, string>)[identity.role] || a("roles.member") : a("noWorkspace")}</dd></div>
                    <div><dt className="text-muted-foreground">{a("createdAt")}</dt><dd className="mt-1">{format.dateTime(new Date(identity.createdAt), { dateStyle: "medium" })}</dd></div>
                </dl>}
                <div className="grid gap-4 @min-[560px]:grid-cols-2">
                    <label className="block">
                        <span className="text-sm font-medium text-foreground">{t("displayName")}</span>
                        <input maxLength={120} autoComplete="name" disabled={!loaded} value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder={t("displayNamePlaceholder")} className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2.5 text-sm text-foreground outline-none focus:border-cyan-400" />
                    </label>
                    <label className="block">
                        <span className="text-sm font-medium text-foreground">{t("roleTitle")}</span>
                        <input maxLength={120} autoComplete="organization-title" disabled={!loaded} value={roleTitle} onChange={(e) => setRoleTitle(e.target.value)} placeholder={t("roleTitlePlaceholder")} className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2.5 text-sm text-foreground outline-none focus:border-cyan-400" />
                        <p className="mt-1 text-xs text-muted-foreground">{t("roleTitleHint")}</p>
                    </label>
                    <button onClick={onSave} disabled={saving || !loaded} className="min-h-11 cursor-pointer justify-self-start rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed transition-colors">
                        {saving ? t("saving") : t("save")}
                    </button>
                </div>
            </section>
            <LanguageSetting locale={locale} disabled={!loaded} onChange={onLocaleChange} />
            <section id="mobile-app" className="emperor-panel flex scroll-mt-6 flex-wrap items-center justify-between gap-4 rounded-2xl p-4 sm:p-6">
                <div className="min-w-0 flex-1 basis-56">
                    <h2 className="flex items-center text-lg font-semibold text-foreground"><IconDeviceMobile className="mr-2 h-5 w-5 text-primary" aria-hidden /> {t("mobileTitle")}</h2>
                    <p className="mt-1 text-sm text-muted-foreground">{t("mobileIntro")}</p>
                </div>
                <Link href="/mobile/connect" className="inline-flex min-h-11 items-center rounded-xl border border-border px-4 py-2 text-sm font-medium transition-colors hover:bg-accent">{t("mobileApps")}</Link>
            </section>
            </>}
        />
    );
}

const AUTOMATIC = "auto";

/**
 * The person's language: English, Simplified Chinese, or Automatic (the
 * browser's language). Saved on the account (users.locale) and mirrored in
 * the NEXT_LOCALE cookie by the API, then the page re-renders in place.
 */
function LanguageSetting({ locale, disabled, onChange }: { locale: Locale | null; disabled: boolean; onChange: (locale: Locale | null) => void }) {
    const t = useTranslations("settings.language");
    const tNames = useTranslations("settings.languageNames");
    const router = useRouter();
    const [saving, setSaving] = useState(false);

    const save = async (value: string) => {
        const next = value === AUTOMATIC ? null : (value as Locale);
        setSaving(true);
        try {
            const res = await fetch("/api/user/profile", {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ locale: next }),
            });
            if (!res.ok) throw new Error("locale");
            onChange(next);
            router.refresh();
            toast.success(t("saved"));
        } catch {
            toast.error(t("saveFailed"));
        } finally {
            setSaving(false);
        }
    };

    return (
        <section id="language" className="emperor-panel scroll-mt-6 rounded-2xl p-4 sm:p-6">
            <h2 className="mb-2 flex items-center text-lg font-semibold text-foreground">
                <IconLanguage className="mr-2 h-5 w-5 text-primary" aria-hidden /> {t("title")}
            </h2>
            <p className="mb-4 text-sm text-muted-foreground">{t("description")}</p>
            <label className="block">
                <span className="text-sm font-medium text-foreground">{t("label")}</span>
                <Select
                    value={locale ?? AUTOMATIC}
                    disabled={disabled || saving}
                    onChange={(event) => void save(event.target.value)}
                    className="mt-1 min-h-11 w-full rounded-xl border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-ring disabled:opacity-50"
                >
                    <option value={AUTOMATIC}>{t("automatic")}</option>
                    <option value="en" lang="en">{tNames("en")}</option>
                    <option value="zh-CN" lang="zh-CN">{tNames("zhCN")}</option>
                </Select>
            </label>
        </section>
    );
}
