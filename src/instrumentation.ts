/**
 * Fail fast on a misconfigured install with one readable message instead of
 * a stack trace from whichever module happens to touch the missing var first.
 */
function assertEnv() {
    const required = ["POSTGRES_CONNECTION_STRING", "NEXTAUTH_SECRET"];
    const missing = required.filter((name) => !process.env[name]);
    if (missing.length > 0) {
        throw new Error(
            `Missing required environment variable(s): ${missing.join(", ")}. ` +
            `Copy .env.example to .env and fill in the values (see README Quick Start).`
        );
    }
    if (!process.env.EMPEROR_CLAW_MASTER_KEY) {
        console.warn(
            "[startup] EMPEROR_CLAW_MASTER_KEY is not set — integration secrets will not be " +
            "encrypted at rest. Generate one with: openssl rand -hex 32"
        );
    }
}

export async function register() {
    if (process.env.NEXT_RUNTIME === 'nodejs') {
        assertEnv();
        const { startWatchdog } = await import('./lib/watchdog');
        const { startLifecycleMonitor } = await import('./lib/lifecycle');
        startWatchdog();
        startLifecycleMonitor();
        // Managed Hermes runtimes follow the app's release: the new server
        // recreates out-of-date containers in the background after boot.
        const { startManagedHermesReconciler, startHermesImagePrefetch, startAgentNetworkBoot } = await import('./lib/hermes-provisioning');
        // Attach the app to the agents network immediately, before any reconcile delay.
        startAgentNetworkBoot();
        // Remove updater helper containers that already finished a swap.
        const { cleanupFinishedUpdaters } = await import('./lib/self-update/start');
        void cleanupFinishedUpdaters().catch(() => {});
        startManagedHermesReconciler();
        // Download the runtime image now, so the first hire does not wait on it.
        startHermesImagePrefetch();
        const { startAutoUpdateScheduler } = await import('./lib/auto-update');
        startAutoUpdateScheduler();
        // Schema management lives in Drizzle migrations (npm run db:migrate);
        // the former runtime DDL was folded into migration 0023.
    }
}
