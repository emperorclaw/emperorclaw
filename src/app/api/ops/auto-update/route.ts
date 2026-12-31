import { NextRequest, NextResponse } from "next/server";
import { humanActor, recordAudit } from "@/lib/audit";
import { getCompanyId } from "@/lib/auth";
import { autoUpdateStatus, saveAutoUpdateSettings } from "@/lib/auto-update";
import { parseAutoUpdateSettings } from "@/lib/auto-update-policy";
import { requirePlatformAdminSession } from "@/lib/platform-admin";

export const dynamic = "force-dynamic";

const forbidden = () => NextResponse.json({ error: "Forbidden" }, { status: 403 });

export async function GET() {
    if (!await requirePlatformAdminSession()) return forbidden();
    return NextResponse.json(await autoUpdateStatus());
}

export async function PUT(req: NextRequest) {
    const admin = await requirePlatformAdminSession();
    if (!admin) return forbidden();
    const settings = parseAutoUpdateSettings(await req.json().catch(() => null));
    if (!settings) return NextResponse.json({ error: "Expected enabled (boolean) and hourUtc (0-23)" }, { status: 400 });
    await saveAutoUpdateSettings(settings);
    const companyId = await getCompanyId();
    if (companyId) {
        await recordAudit({
            companyId, actor: humanActor(admin.id), action: "company.settings_changed", target: { type: "company", id: companyId },
            after: { autoUpdate: settings.enabled, autoUpdateHourUtc: settings.hourUtc }, meta: { setting: "instance" },
        });
    }
    return NextResponse.json(await autoUpdateStatus());
}
