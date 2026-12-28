import { AppSidebar } from "@/components/app-sidebar";
import { HtmlLang } from "@/components/html-lang";
import { AutoRefresh } from "@/components/auto-refresh";
import { InteractiveTour } from "@/components/interactive-tour";
import { MobileTabBar } from "@/components/mobile-tab-bar";
import { CommandPalette } from "@/components/command-palette";
import { UpdateBanner } from "@/components/update-banner";
import { getCompanyId } from "@/lib/auth";
import { getPlatformAdminSession } from "@/lib/platform-admin";
import { getCurrentUserEffectiveRole } from "@/lib/roles";
import { workTerms } from "@/lib/modules";
import { companyWords } from "@/i18n/work-terms";
import { listAreaTypes } from "@/lib/areas";
import { requireCompanyAccess } from "@/lib/company-access";
import { listCollectionNames, memberRecordCaller } from "@/lib/records";
import { collectionGroup } from "@/lib/packs";
import { pathEnabled } from "@/lib/modules";
import { loadCompanyModules } from "@/lib/modules-server";
import { ModulesProvider } from "@/components/modules-provider";
import { getLocale, getNow, getTimeZone } from "next-intl/server";
import { AppIntlProvider } from "@/components/app-intl-provider";
import { MotionProvider } from "@/components/motion-provider";
import { QuickLookProvider } from "@/components/files/quick-look";
import { localeNeedsSync } from "@/i18n/request";
import { appVersion } from "@/lib/app-version";
import { ScrollReset } from "@/components/scroll-reset";

export default async function AppLayout({
    children,
}: Readonly<{
    children: React.ReactNode;
}>) {
    const companyId = await getCompanyId();
    const platformAdmin = await getPlatformAdminSession();
    const roleCtx = companyId ? await getCurrentUserEffectiveRole().catch(() => null) : null;
    const isCompanyAdmin = Boolean(roleCtx && ["instance_admin", "owner", "admin"].includes(roleCtx.role));
    // Viewers read only: no New task / Hire shortcuts.
    const canAct = !roleCtx || roleCtx.role !== "viewer";
    const isPlatformAdmin = platformAdmin?.isPlatformAdmin === true;
    // Only the locale, zone and clock go to the client: messages load from a cached
    // per-locale chunk, so the 15 s refresh never re-sends them.
    const [locale, timeZone, now, syncLocale] = await Promise.all([getLocale(), getTimeZone(), getNow(), localeNeedsSync()]);
    const intl = { locale, timeZone, now, syncLocale };
    // The root layout is static (lang="en"); set the real language before first paint.
    const langScript = <HtmlLang locale={locale} />;

    if (!companyId) {
        return <AppIntlProvider {...intl}>{langScript}{children}</AppIntlProvider>;
    }
    const [modules, types] = await Promise.all([loadCompanyModules(companyId), listAreaTypes(companyId)]);
    // The Collections submenu: only what this person may open, and nothing while the module is off.
    const member = pathEnabled("/collections", modules) ? await requireCompanyAccess("viewer").catch(() => null) : null;
    const collections = member
        ? (await listCollectionNames(member.companyId, memberRecordCaller(member))).map((c) => ({ key: c.key, name: c.pluralName, group: collectionGroup(c) }))
        : [];
    const areaTypes = types.map(({ key, name, pluralName, named }) => ({ key, name, pluralName, named }));

    return (
        <AppIntlProvider {...intl} terms={companyWords(areaTypes, workTerms(modules), locale)}>
            {langScript}
            <MotionProvider>
            <QuickLookProvider>
            <div className="emperor-app-shell flex h-dvh flex-col overflow-hidden md:flex-row">
                <AutoRefresh intervalMs={15000} />
                <ScrollReset />
                <InteractiveTour modules={modules} canAct={canAct} isCompanyAdmin={isCompanyAdmin} />
                <AppSidebar isPlatformAdmin={isPlatformAdmin} isCompanyAdmin={isCompanyAdmin} canAct={canAct} appVersion={appVersion()} modules={modules} areaTypes={areaTypes} collections={collections} />
                <CommandPalette access={{ isCompanyAdmin, isPlatformAdmin, modules, areaTypes, collections }} canAct={canAct} instanceAdmin={roleCtx?.role === "instance_admin"} />
                <main className="emperor-main flex-1 min-h-0 min-w-0 overflow-x-hidden overflow-y-auto w-full px-3 py-4 pb-8 sm:px-5 sm:py-5 md:pb-16 lg:px-8">
                    <div className="emperor-page-frame">
                        <UpdateBanner />
                        <ModulesProvider modules={modules}>{children}</ModulesProvider>
                    </div>
                </main>
                <MobileTabBar modules={modules} />
            </div>
            </QuickLookProvider>
            </MotionProvider>
        </AppIntlProvider>
    );
}
