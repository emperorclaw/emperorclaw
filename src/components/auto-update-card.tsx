"use client";

import { useEffect, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { toast } from "sonner";
import { Select } from "@/components/ui/select";
import { SettingsSwitch } from "@/components/ui/settings-switch";
import type { AutoUpdateBlocker } from "@/lib/auto-update-policy";

type Status = {
    enabled: boolean;
    hourUtc: number;
    available: boolean;
    reason: AutoUpdateBlocker | null;
    lastUpdate: { status: "running" | "succeeded" | "rolled-back" | "failed"; fromVersion: string; toVersion: string; finishedAt: string | null } | null;
    defaultDbPassword: boolean;
};

const RAW = "https://raw.githubusercontent.com/emperorclaw/emperorclaw/main/scripts/rotate-db-password";
/** Downloads the script first: an installation older than it does not have the file. */
const ROTATE_COMMANDS = `# Linux/macOS
curl -fsSL ${RAW}.sh -o scripts/rotate-db-password.sh && bash scripts/rotate-db-password.sh

# Windows PowerShell
iwr ${RAW}.ps1 -OutFile scripts\\rotate-db-password.ps1; .\\scripts\\rotate-db-password.ps1`;

/** The 24 UTC hours with their time on this device, in local order. */
function localHours(): { hourUtc: number; time: Date }[] {
    return Array.from({ length: 24 }, (_, hourUtc) => {
        const time = new Date();
        time.setUTCHours(hourUtc, 0, 0, 0);
        return { hourUtc, time };
    }).sort((a, b) => a.time.getHours() - b.time.getHours());
}

/** Automatic updates for a Docker installation. Shows nothing to people who cannot change it. */
export function AutoUpdateCard() {
    const t = useTranslations("autoUpdate");
    const format = useFormatter();
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const [status, setStatus] = useState<Status | null>(null);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        let cancelled = false;
        fetch("/api/ops/auto-update")
            .then(async (res) => { if (res.ok && !cancelled) setStatus(await res.json() as Status); })
            .catch(() => { /* the card stays hidden */ });
        return () => { cancelled = true; };
    }, []);

    if (!status) return null;

    const save = async (change: Partial<Pick<Status, "enabled" | "hourUtc">>) => {
        setSaving(true);
        try {
            const res = await fetch("/api/ops/auto-update", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ enabled: change.enabled ?? status.enabled, hourUtc: change.hourUtc ?? status.hourUtc }),
            });
            if (!res.ok) throw new Error();
            setStatus(await res.json() as Status);
        } catch {
            toast.error(t("saveFailed"));
        } finally {
            setSaving(false);
        }
    };

    const last = status.lastUpdate;
    return (
        <section className="emperor-panel rounded-2xl p-4 sm:p-5">
            <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                    <h3 className="text-sm font-semibold text-foreground">{t("title")}</h3>
                    <p className="mt-1 max-w-prose text-sm text-muted-foreground">{t("description")}</p>
                </div>
                <SettingsSwitch checked={status.enabled && status.available} label={t("title")}
                    disabled={saving || !status.available} onChange={(enabled) => void save({ enabled })} />
            </div>

            {status.reason && <p className="mt-3 text-sm text-muted-foreground">{t(`unavailable.${status.reason}`)}</p>}

            {status.enabled && status.available && (
                <label className="mt-4 flex flex-wrap items-center gap-3 text-sm text-foreground">
                    <span>{t("hour")}</span>
                    <Select className="w-32" aria-label={t("hour")} value={String(status.hourUtc)} disabled={saving}
                        onChange={(event) => void save({ hourUtc: Number(event.target.value) })}>
                        {localHours().map(({ hourUtc, time }) => (
                            <option key={hourUtc} value={hourUtc}>{format.dateTime(time, { hour: "2-digit", minute: "2-digit", timeZone })}</option>
                        ))}
                    </Select>
                </label>
            )}

            {last && last.status !== "running" && (
                <p className="mt-4 text-sm text-muted-foreground">
                    {t(`last.${last.status}`, { from: last.fromVersion, to: last.toVersion })}
                    {last.finishedAt && ` ${format.dateTime(new Date(last.finishedAt), { dateStyle: "medium", timeStyle: "short", timeZone })}`}
                </p>
            )}

            {status.defaultDbPassword && (
                <div className="mt-4 border-t border-border pt-4">
                    <p className="text-sm font-medium text-foreground">{t("password.title")}</p>
                    <p className="mt-1 max-w-prose text-sm text-muted-foreground">{t("password.description")}</p>
                    <pre className="mt-2 overflow-x-auto rounded-lg bg-muted p-3 text-xs text-foreground">{ROTATE_COMMANDS}</pre>
                </div>
            )}
        </section>
    );
}
