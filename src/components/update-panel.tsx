"use client";

import { useState, useEffect } from "react";
import { IconRefresh, IconLoader2, IconCircleCheck, IconAlertTriangle } from "@tabler/icons-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { RichText } from "@/components/rich-text";

type LastUpdate = {
    id: string;
    status: "running" | "succeeded" | "rolled-back" | "failed";
    fromVersion: string;
    toVersion: string;
    step: string;
    message: string;
    startedAt: string;
    finishedAt: string | null;
    automatic: boolean;
};

type UpdateOutcome = "succeeded" | "rolled-back" | "failed";

type VersionInfo = {
    current: string;
    latest: string;
    updateAvailable: boolean;
    changelog: string | null;
    mode?: "docker" | "bare-metal";
    error?: string;
    lastUpdate?: LastUpdate | null;
};

type UpdateStep = {
    step: string;
    status: "running" | "ok" | "error";
    output: string;
};

/** The runtime's name: never translated. */
const DOCKER = "Docker";
const POLL_INTERVAL_MS = 5000;
const POLL_MAX_MS = 12 * 60 * 1000;
const UPDATE_STEPS = new Set(["git-fetch", "npm-install", "db-migrate", "npm-build", "copy-static", "pm2-restart", "find-container", "inspect-container", "resolve-image", "check-updater", "backup-db", "digest-before", "digest-after", "version-guard", "pull-image", "already-up-to-date", "launch-helper", "create-container", "stop-old", "start-new", "docker-socket"]);

export function UpdatePanel() {
    const t = useTranslations("updatePanel");
    const [version, setVersion] = useState<VersionInfo | null>(null);
    const [checking, setChecking] = useState(false);
    const [updating, setUpdating] = useState(false);
    const [steps, setSteps] = useState<UpdateStep[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [confirming, setConfirming] = useState(false);
    const [polling, setPolling] = useState(false);
    const [outcome, setOutcome] = useState<UpdateOutcome | null>(null);

    // GitHub adds a bare compare link; on its own it tells people nothing.
    const releaseNotes = (version?.changelog ?? "").replace(/^\s*\*\*Full Changelog\*\*:.*$/gim, "").trim();

    const checkVersion = async () => {
        setChecking(true);
        setError(null);
        try {
            const res = await fetch("/api/ops/update");
            const data = await res.json();
            setVersion(data);
        } catch {
            setError(t("checkFailed"));
        } finally {
            setChecking(false);
        }
    };

    useEffect(() => {
        checkVersion();
    }, []);

    useEffect(() => {
        if (!polling) return;
        let cancelled = false;
        const startedAt = Date.now();
        let timer: ReturnType<typeof setTimeout> | undefined;

        const poll = async () => {
            if (cancelled) return;
            try {
                const res = await fetch("/api/ops/update");
                if (res.ok) {
                    const data = await res.json() as VersionInfo;
                    if (cancelled) return;
                    const status = data.lastUpdate?.status;
                    if (status === "succeeded" || status === "rolled-back" || status === "failed") {
                        setOutcome(status);
                        setPolling(false);
                        return;
                    }
                }
            } catch {
                // The app is restarting; keep polling until the deadline.
            }
            if (Date.now() - startedAt >= POLL_MAX_MS) {
                setOutcome("failed");
                setPolling(false);
                return;
            }
            timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
        };

        timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
        return () => {
            cancelled = true;
            if (timer) clearTimeout(timer);
        };
    }, [polling]);

    const handleUpdate = async () => {
        setConfirming(false);
        setUpdating(true);
        setSteps([]);
        setError(null);
        setOutcome(null);

        try {
            const res = await fetch("/api/ops/update", { method: "POST" });
            const data = await res.json();

            if (data.started) {
                setSteps(data.steps || []);
                setPolling(true);
            } else if (data.success) {
                setSteps(data.steps || []);
                // Reload version after update
                setTimeout(() => checkVersion(), 3000);
            } else {
                setSteps(data.steps || []);
                setError(t("failed"));
            }
        } catch {
            setError(t("requestFailed"));
            setTimeout(() => checkVersion(), 5000);
        } finally {
            setUpdating(false);
        }
    };

    const stepLabel = (step: string) => (UPDATE_STEPS.has(step) ? t(`steps.${step as "git-fetch"}`) : step);

    const isDocker = version?.mode === "docker";

    return (
        <div className="rounded-xl border border-border bg-card p-5">
            <div className="flex items-center justify-between mb-3">
                <div>
                    <h3 className="text-sm font-semibold text-foreground">{t("title")}</h3>
                    <p className="text-xs text-muted-foreground mt-0.5">
                        {version
                            ? version.updateAvailable
                                ? t("available", { current: version.current, latest: version.latest })
                                : t("upToDate", { current: version.current })
                            : t("checking")}
                        {isDocker && (
                            <span className="text-zinc-600 ml-1">{`· ${DOCKER}`}</span>
                        )}
                    </p>
                </div>
                <div className="flex items-center gap-2">
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={checkVersion}
                        disabled={checking || updating || polling}
                        className="min-h-9 text-xs"
                    >
                        <IconRefresh className={`h-3 w-3 ${checking ? "animate-spin" : ""}`} />
                        {t("check")}
                    </Button>
                    {version?.updateAvailable && (
                        <Button
                            size="sm"
                            onClick={() => setConfirming(true)}
                            disabled={updating || polling}
                            className="min-h-9 text-xs"
                        >
                            {updating ? (
                                <IconLoader2 className="h-3 w-3 animate-spin" />
                            ) : (
                                t("update")
                            )}
                        </Button>
                    )}
                </div>
            </div>

            {/* Changelog */}
            {releaseNotes && (
                <div className="mb-3 max-h-48 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900/50 p-3">
                    <RichText content={releaseNotes} collapsedHeight={400} className="text-xs text-zinc-400" />
                </div>
            )}

            {/* Update steps */}
            {steps.length > 0 && (
                <div className="space-y-1">
                    {steps.map((s) => (
                        <div key={s.step} className="flex items-center gap-2 text-xs">
                            {s.status === "running" && <IconLoader2 className="h-3 w-3 text-cyan-400 animate-spin" />}
                            {s.status === "ok" && <IconCircleCheck className="h-3 w-3 text-emerald-400" />}
                            {s.status === "error" && <IconAlertTriangle className="h-3 w-3 text-rose-400" />}
                            <span className={s.status === "error" ? "text-rose-400" : "text-zinc-400"}>
                                {stepLabel(s.step)}
                            </span>
                            {s.output && s.status === "error" && (
                                <span className="text-[10px] text-rose-500 truncate max-w-[200px]">{s.output.slice(0, 80)}</span>
                            )}
                        </div>
                    ))}
                </div>
            )}

            {outcome && (
                <p className={`text-xs mt-2 ${outcome === "succeeded" ? "text-emerald-400" : outcome === "rolled-back" ? "text-amber-400" : "text-rose-400"}`}>
                    {outcome === "succeeded" ? t("updateSucceeded") : outcome === "rolled-back" ? t("updateRolledBack") : t("updateFailed")}
                </p>
            )}

            {polling && !outcome && (
                <p className="text-xs text-muted-foreground mt-2 flex items-center gap-1">
                    <IconLoader2 className="h-3 w-3 animate-spin" />
                    {t("updateInProgress")}
                </p>
            )}

            {error && (
                <p className="text-xs text-rose-400 mt-2">{error}</p>
            )}

            <ConfirmDialog open={confirming} title={t("confirmTitle")}
                description={t("confirm", { current: version?.current ?? "", latest: version?.latest ?? "" })}
                confirmLabel={t("update")} onConfirm={() => void handleUpdate()} onCancel={() => setConfirming(false)} />
        </div>
    );
}
