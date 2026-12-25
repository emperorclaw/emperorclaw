"use client";

import { useCallback, useEffect, useState } from "react";
import { IconSettings } from "@tabler/icons-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { PageHeader } from "@/components/page-header";
import { SampleDataCard } from "@/components/sample-client";
import { Button } from "@/components/ui/button";
import { SegmentPill, Swap, useTabDirection } from "@/components/ui/motion";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { UpdateSettingsTab } from "@/components/update-settings-tab";
import { NotificationSettingsTab } from "./notification-settings-tab";
import { RoutineSettingsTab } from "./routine-settings-tab";
import { DirectChatSettingsTab } from "./direct-chat-settings-tab";
import { DisplaysTab } from "./displays-tab";
import { ModulesSettingsTab } from "./modules-settings-tab";
import { ApprovalSettingsTab } from "./approval-settings-tab";
import { SettingsSearch } from "./settings-search";
import { ProfileTab } from "./profile-tab";
import { ApiTokensTab } from "./api-tokens-tab";
import { ConnectedAppsTab } from "./connected-apps-tab";
import { GeneralSettingsTab } from "./general-settings-tab";
import type { SettingsToken } from "./settings-token";
import { tokenKind } from "@/lib/token-kind";
import type { ModuleState } from "@/lib/modules";
import { Select } from "@/components/ui/select";

import { ModelPricingPanel } from "@/components/model-pricing-panel";
import { resolveSettingsTab, settingsItemKey, settingsSections, type SettingsTab } from "@/lib/settings-navigation";
import type { Locale } from "@/i18n/config";

export default function SettingsClient({
    initialTokens,
    now,
    companyRole,
    instanceRole,
    isPlatformAdmin = false,
    modules,
}: {
    initialTokens: SettingsToken[];
    /** When the server rendered the page. */
    now: number;
    companyRole: string;
    instanceRole: string;
    /** Ops (runtimes, errors, users across companies) lives here now, not in the main menu. */
    isPlatformAdmin?: boolean;
    /** Tabs that belong to a module (Displays) hide while it is off. */
    modules?: ModuleState;
}) {
    const tSettings = useTranslations("settings");
    const t = useTranslations("settings");
    const searchParams = useSearchParams();
    const router = useRouter();
    const pathname = usePathname();
    const [tokens, setTokens] = useState(initialTokens);
    const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null);
    const [confirmingRevokeId, setConfirmingRevokeId] = useState<string | null>(null);
    const [profileDisplayName, setProfileDisplayName] = useState("");
    const [profileRoleTitle, setProfileRoleTitle] = useState("");
    const [profileIdentity, setProfileIdentity] = useState<{ email: string; emailVerifiedAt: string | null; createdAt: string; role: string | null } | null>(null);
    const [profileLocale, setProfileLocale] = useState<Locale | null>(null);
    const [savingProfile, setSavingProfile] = useState(false);
    const [profileLoaded, setProfileLoaded] = useState(false);
    const [profileLoading, setProfileLoading] = useState(false);
    const [profileError, setProfileError] = useState(false);
    // Same guard as token creation (POST /api/settings/tokens requires admin).
    const isAdmin = instanceRole === "instance_admin" || companyRole === "owner" || companyRole === "admin";

    const sections = settingsSections({isAdmin,instanceAdmin:instanceRole === 'instance_admin',modules});
    const activeTab = resolveSettingsTab(searchParams.get('tab'),{isAdmin,instanceAdmin:instanceRole === 'instance_admin',modules});
    const currentSection = sections.flatMap(section => section.items).find(item => item.id === activeTab)!;
    const sectionDirection = useTabDirection(activeTab, sections.flatMap(section => section.items.map(item => item.id)));
    const access = {isAdmin,instanceAdmin:instanceRole === 'instance_admin',modules};
    // A link to one card (#email-setup) brings it into view once its tab has drawn it.
    useEffect(() => {
        let timer = 0;
        let clear = 0;
        const reveal = () => {
            window.clearInterval(timer);
            const id = decodeURIComponent(window.location.hash.slice(1));
            if (!id) return;
            let tries = 0;
            timer = window.setInterval(() => {
                const card = document.getElementById(id);
                if (!card && ++tries < 40) return;
                window.clearInterval(timer);
                if (!card) return;
                card.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
                card.dataset.found = '';
                clear = window.setTimeout(() => { delete card.dataset.found; }, 1800);
            }, 60);
        };
        reveal();
        window.addEventListener('hashchange', reveal);
        return () => { window.removeEventListener('hashchange', reveal); window.clearInterval(timer); window.clearTimeout(clear); };
    }, [searchParams]);
    const setActiveTab = (tab:SettingsTab) => {
        const params = new URLSearchParams(searchParams.toString()); params.set('tab',tab);
        router.push(`${pathname}?${params}`,{scroll:false});
    };

    const loadProfile = async (retry = false) => {
        if (profileLoaded || profileLoading || (profileError && !retry)) return;
        setProfileLoading(true); setProfileError(false);
        try {
            const res = await fetch("/api/user/profile");
            if (!res.ok) throw new Error("profile");
            if (res.ok) {
                const data = await res.json();
                setProfileDisplayName(data.displayName || "");
                setProfileRoleTitle(data.roleTitle || "");
                setProfileLocale(data.locale ?? null);
                setProfileIdentity({ email: data.email, emailVerifiedAt: data.emailVerifiedAt, createdAt: data.createdAt, role: data.role });
            }
        } catch { setProfileError(true); return; }
        finally { setProfileLoading(false); }
        setProfileLoaded(true);
    };

    const saveProfile = async () => {
        if (savingProfile) return;
        setSavingProfile(true);
        try {
            const res = await fetch("/api/user/profile", {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ displayName: profileDisplayName, roleTitle: profileRoleTitle }),
            });
            if (!res.ok) throw new Error("Failed");
            window.dispatchEvent(new Event("account-profile-updated"));
            toast.success(tSettings("profile.updated"));
        } catch {
            toast.error(tSettings("profile.saveFailed"));
        } finally {
            setSavingProfile(false);
        }
    };

    // Signing in from Claude or ChatGPT adds a token from outside this page.
    const refreshTokens = useCallback(async () => {
        try {
            const res = await fetch("/api/settings/tokens", { cache: "no-store" });
            if (res.ok) setTokens((await res.json()).tokens);
        } catch {
            // Keep the list as it was; the next visit reads it again.
        }
    }, []);

    const handleRevokeToken = async (tokenId: string) => {
        if (revokingTokenId) return;

        // Require confirmation for revoke (irreversible)
        if (confirmingRevokeId !== tokenId) {
            setConfirmingRevokeId(tokenId);
            setTimeout(() => setConfirmingRevokeId(null), 4000);
            return;
        }
        setConfirmingRevokeId(null);

        setRevokingTokenId(tokenId);
        const revoked = tokens.find((token) => token.id === tokenId);
        const isApp = revoked !== undefined && tokenKind(revoked) === "app";

        try {
            const res = await fetch(`/api/settings/tokens/${tokenId}`, {
                method: "DELETE",
            });

            if (res.ok) {
                setTokens((prev) => prev.filter((token) => token.id !== tokenId));
                toast.success(isApp ? t("apps.disconnected") : t("tokens.revoked"));
            } else {
                console.error("Failed to revoke token");
                toast.error(isApp ? t("apps.disconnectFailed") : t("tokens.revokeFailed"));
            }
        } catch (error) {
            console.error(error);
            toast.error(isApp ? t("apps.disconnectFailed") : t("tokens.revokeFailed"));
        } finally {
            setRevokingTokenId(null);
        }
    };

    return (
        <div className="mx-auto min-w-0 max-w-[1440px] @container space-y-6">
            <PageHeader title={t("page.title")} description={t("page.description")} />
            {isAdmin && <SampleDataCard />}
            <div className="grid min-w-0 gap-x-6 gap-y-4 @min-[640px]:grid-cols-[190px_minmax(0,1fr)] @min-[1000px]:grid-cols-[220px_minmax(0,1fr)] @min-[1000px]:gap-8">
                <aside className="relative z-20 min-w-0 space-y-4 @min-[640px]:sticky @min-[640px]:top-0 @min-[640px]:max-h-[calc(100dvh-3rem)] @min-[640px]:self-start @min-[640px]:space-y-5">
                    <SettingsSearch access={access} />
                    <label className="block space-y-2 @min-[640px]:hidden"><span className="text-sm font-medium">{t("page.section")}</span><Select aria-label={t("page.section")} value={activeTab} onChange={event => setActiveTab(event.target.value as SettingsTab)} className="min-h-11 w-full rounded-xl border border-border bg-card px-3 text-base">{sections.map(section => <optgroup key={section.id} label={tSettings(`sections.${section.id}`)}>{section.items.map(item => <option key={item.id} value={item.id}>{tSettings(`items.${settingsItemKey(item.id)}`)}</option>)}</optgroup>)}</Select></label>
                    <nav aria-label={t("page.sections")} className="hidden max-h-[calc(100dvh-7.5rem)] space-y-4 overflow-y-auto pb-6 @min-[640px]:block">
                        {sections.map(section => <div key={section.id}><p className="mb-1.5 flex items-center gap-3 px-3 text-[11px] font-bold uppercase tracking-[0.16em] text-muted-foreground"><span>{tSettings(`sections.${section.id}`)}</span><span aria-hidden="true" className="h-px flex-1 bg-border" /></p><div className="space-y-0.5">{section.items.map(item => <Link key={item.id} href={`${pathname}?tab=${item.id}`} scroll={false} aria-current={activeTab === item.id ? 'page' : undefined} className={cn('relative isolate flex min-h-11 items-center rounded-xl px-3 py-1.5 md:min-h-9 text-sm font-medium leading-5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',activeTab === item.id ? 'text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground')}>{activeTab === item.id && <SegmentPill layoutId="settings-section" radius={12} className="bg-primary/10" />}{tSettings(`items.${settingsItemKey(item.id)}`)}</Link>)}</div></div>)}
                        {isPlatformAdmin && <Link href="/ops" className="flex min-h-11 items-center rounded-xl border-t border-border px-3 text-sm text-muted-foreground hover:text-foreground">{t("page.platformOps")}</Link>}
                    </nav>
                </aside>
                <div className="min-w-0" aria-label={tSettings(`items.${settingsItemKey(currentSection.id)}`)}>
                    <Swap id={activeTab} direction={sectionDirection}>
                    <div className="@container space-y-5">
                    <p className="text-sm leading-6 text-muted-foreground">{tSettings(`items.${settingsItemKey(currentSection.id)}Description`)}</p>
            {activeTab === "profile" && (
                <ProfileTab
                    identity={profileIdentity}
                    displayName={profileDisplayName}
                    setDisplayName={setProfileDisplayName}
                    roleTitle={profileRoleTitle}
                    setRoleTitle={setProfileRoleTitle}
                    onSave={saveProfile}
                    saving={savingProfile}
                    onLoad={loadProfile}
                    loaded={profileLoaded}
                    error={profileError}
                    onRetry={() => void loadProfile(true)}
                    locale={profileLocale}
                    onLocaleChange={setProfileLocale}
                />
            )}

            {activeTab === "routines" && (
                <RoutineSettingsTab isAdmin={isAdmin} />
            )}

            {activeTab === "direct-chats" && isAdmin && (
                <DirectChatSettingsTab isAdmin={isAdmin} />
            )}

            {activeTab === "modules" && isAdmin && (
                <ModulesSettingsTab isAdmin={isAdmin} />
            )}

            {activeTab === "approvals" && isAdmin && (
                <ApprovalSettingsTab />
            )}

            {activeTab === "notifications" && (
                <NotificationSettingsTab isAdmin={isAdmin} instanceAdmin={instanceRole === "instance_admin"} />
            )}

            {activeTab === "general" && isAdmin && <GeneralSettingsTab />}

            {activeTab === "apps" && isAdmin && (
                <ConnectedAppsTab
                    tokens={tokens}
                    onRefresh={refreshTokens}
                    onDisconnect={handleRevokeToken}
                    disconnectingId={revokingTokenId}
                    confirmingId={confirmingRevokeId}
                />
            )}

            {activeTab === "tokens" && isAdmin && (
                <ApiTokensTab
                    tokens={tokens}
                    setTokens={setTokens}
                    canLeaseSecrets={instanceRole === "instance_admin" || companyRole === "owner"}
                    onRevoke={handleRevokeToken}
                    revokingId={revokingTokenId}
                    confirmingId={confirmingRevokeId}
                    now={now}
                />
            )}

            {activeTab === "displays" && isAdmin && (
                <DisplaysTab
                    tokens={tokens}
                    onTokenCreated={(token) => setTokens((prev) => [{ expiresAt: "", ...token }, ...prev])}
                    onTokenRemoved={(id) => setTokens((prev) => prev.filter((token) => token.id !== id))}
                    onRevoke={handleRevokeToken}
                    revokingTokenId={revokingTokenId}
                    confirmingRevokeId={confirmingRevokeId}
                />
            )}

            {activeTab === "updates" && <UpdateSettingsTab />}

            {activeTab === "pricing" && isAdmin && <ModelPricingPanel canEdit={isPlatformAdmin} />}

            {activeTab === "instance" && instanceRole === "instance_admin" && (
                <InstanceSettingsTab />
            )}

                    </div>
                    </Swap>
                </div>
            </div>
        </div>
    );
}

function InstanceSettingsTab() {
    const t = useTranslations("settings.instance");
    const tc = useTranslations("common");
    const [registrationMode, setRegistrationMode] = useState<string | null>(null);
    const [instanceName, setInstanceName] = useState("");
    const [loaded, setLoaded] = useState(false);
    const [saving, setSaving] = useState(false);
    const [savingName, setSavingName] = useState(false);

    // Load current settings
    useEffect(() => {
        if (loaded) return;
        setLoaded(true);
        fetch("/api/instance/settings")
            .then((r) => r.json())
            .then((data) => {
                setRegistrationMode(data.settings?.registration_mode ?? "invite-only");
                setInstanceName(data.settings?.instance_name ?? "");
            })
            .catch(() => setRegistrationMode("invite-only"));
    }, [loaded]);

    const handleToggle = async () => {
        if (saving || !registrationMode) return;
        const newMode = registrationMode === "invite-only" ? "open" : "invite-only";
        setSaving(true);
        try {
            const res = await fetch("/api/instance/settings", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ settings: { registration_mode: newMode } }),
            });
            if (res.ok) {
                setRegistrationMode(newMode);
                toast.success(newMode === "open" ? t("nowOpen") : t("nowInviteOnly"));
            } else {
                toast.error(t("modeFailed"));
            }
        } catch {
            toast.error(t("modeFailed"));
        } finally {
            setSaving(false);
        }
    };

    const handleSaveName = async () => {
        if (savingName) return;
        setSavingName(true);
        try {
            const res = await fetch("/api/instance/settings", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ settings: { instance_name: instanceName } }),
            });
            if (res.ok) {
                toast.success(t("nameUpdated"));
            } else {
                toast.error(t("nameFailed"));
            }
        } catch {
            toast.error(t("nameFailed"));
        } finally {
            setSavingName(false);
        }
    };

    return (
        <section className="space-y-4">
            <div className="emperor-panel rounded-2xl sm:rounded-2xl p-4 sm:p-6">
                <h2 className="flex items-center text-lg font-semibold text-foreground">
                    <IconSettings className="mr-2 h-5 w-5 text-primary" /> {t("title")}
                </h2>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">
                    {t("intro")}
                </p>

                <div className="mt-6 grid gap-4 @min-[760px]:grid-cols-2">
                    <div className="flex items-center justify-between gap-4 rounded-xl border border-border bg-muted/30 p-4">
                        <div>
                            <h3 className="font-medium text-foreground">{t("registrationMode")}</h3>
                            <p className="mt-1 text-sm text-muted-foreground">
                                {registrationMode === "open"
                                    ? t("openHint")
                                    : t("inviteOnlyHint")}
                            </p>
                        </div>
                        <Button
                            variant="outline"
                            size="sm"
                            onClick={handleToggle}
                            disabled={saving || !registrationMode}
                            className={cn(
                                "min-w-[100px]",
                                registrationMode === "open" && "border-emerald-500/30 text-emerald-300"
                            )}
                        >
                            {saving ? tc("saving") : registrationMode === "open" ? t("open") : t("inviteOnly")}
                        </Button>
                    </div>

                    <div className="rounded-xl border border-border bg-muted/30 p-4">
                        <h3 className="font-medium text-foreground">{t("name")}</h3>
                        <p className="mt-1 text-sm text-muted-foreground">{t("nameHint")}</p>
                        <div className="mt-3 flex gap-2">
                            <Input
                                type="text"
                                placeholder={t("namePlaceholder")}
                                value={instanceName}
                                onChange={(e) => setInstanceName(e.target.value)}
                                className="flex-1"
                            />
                            <Button
                                variant="outline"
                                size="sm"
                                onClick={handleSaveName}
                                disabled={savingName}
                            >
                                {savingName ? tc("saving") : tc("save")}
                            </Button>
                        </div>
                    </div>
                </div>
            </div>
        </section>
    );
}
