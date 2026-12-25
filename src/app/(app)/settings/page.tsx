import { getValidatedServerSession } from "@/lib/auth";
import { db } from "@/db";
import { companyMembers, users } from "@/db/schema";
import { eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { Suspense } from "react";
import SettingsClient from "./settings-client";
import { listCompanyTokens } from "@/lib/company-token-list";
import { movedSettingsTab } from "@/lib/settings-navigation";
import { getPlatformAdminSession } from "@/lib/platform-admin";
import { loadCompanyModules } from "@/lib/modules-server";

export const dynamic = "force-dynamic";

/** Read per request (the page is force-dynamic). */
const renderedAt = () => Date.now();

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
    // People and the steps for connecting your own agent live elsewhere now; keep old links working.
    const moved = movedSettingsTab((await searchParams).tab);
    if (moved) redirect(moved);
    const session = await getValidatedServerSession();
    const sessionUserId = session?.user?.id;
    if (!sessionUserId) {
        redirect("/login");
    }

    const [membership] = await db.select().from(companyMembers)
        .where(eq(companyMembers.userId, sessionUserId))
        .limit(1);

    if (!membership) {
        return <div className="p-8 text-muted-foreground">{(await getTranslations("settings"))("companyNotFound")}</div>;
    }

    // Get instance role
    const [userRecord] = await db
        .select({ instanceRole: users.instanceRole })
        .from(users)
        .where(eq(users.id, sessionUserId))
        .limit(1);

    const isAdmin = userRecord?.instanceRole === "instance_admin" || ["owner", "admin"].includes(membership.role);
    const tokens = isAdmin ? await listCompanyTokens(membership.companyId) : [];

    return (
        <Suspense fallback={<div className="p-8"><div className="mx-auto h-8 w-8 animate-spin rounded-full border-2 border-cyan-400/30 border-t-cyan-400" /></div>}>
            <SettingsClient
                initialTokens={tokens}
                now={renderedAt()}
                companyRole={membership.role}
                instanceRole={userRecord?.instanceRole ?? "member"}
                isPlatformAdmin={(await getPlatformAdminSession())?.isPlatformAdmin === true}
                modules={await loadCompanyModules(membership.companyId)}
            />
        </Suspense>
    );
}
