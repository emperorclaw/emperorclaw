import { withAuth } from "next-auth/middleware";

/**
 * Middleware — binary auth only.
 *
 * Strategy:
 * - `withAuth` ensures the user is logged in for all protected routes.
 * - Role enforcement happens at the API-route level via `requireRole()` from
 *   `src/lib/roles.ts`. The middleware does NOT check roles — it only gates
 *   on authentication.
 * - Public endpoints (validate-invite, auth APIs, setup, downloads) are
 *   excluded from the matcher so unauthenticated users can reach them.
 * - MCP / webhook endpoints use Bearer-token auth and are also excluded.
 */

export default withAuth({
    pages: {
        signIn: "/login",
    },
});

export const config = {
    // Protected: all app routes (dashboard, settings, projects, etc.) and
    // internal API routes that require authentication. Role gating inside
    // each route handler handles 401 vs 403 distinction.
    //
    // Excluded (public, unauthenticated):
    //   /                    — landing page
    //   /api/auth/*          — signup, login, validate-invite, password reset
    //   /api/mobile/v1/*    — native device-token auth (every private route checks it)
    //   /api/mcp/*           — MCP Bearer-token auth
    //   /mcp                 — real MCP protocol server, MCP Bearer-token auth (see src/app/mcp/route.ts)
    //   /api/oauth/register  — RFC 7591 dynamic client registration (no session yet)
    //   /api/oauth/token     — RFC 6749 token exchange, called server-to-server (no session)
    //   /.well-known/*       — RFC 8414/9728 OAuth discovery metadata
    //   (/authorize and /api/oauth/authorize deliberately stay PROTECTED —
    //   the consent step needs a real logged-in user, see src/app/authorize/page.tsx)
    //   /api/webhook/*       — webhook endpoints
    //   /api/skills/*        — public skill registry
    //   /api/docs/*          — public documentation API
    //   /api/health          — unauthenticated liveness/readiness probe
    //   /api/version         — public version info (update banner)
    //   /docs/*              — documentation pages
    //   /login, /signup, /forgot-password, /reset-password — auth pages
    //   /setup, /install.*   — setup scripts
    //   /downloads/*         — public downloads
    //   /firmware/*          — Throne Display firmware images (public, no secrets; the
    //                          trailing slash keeps e.g. /firmwareX protected)
    //   /api/avatars/*       — agent avatar drawings (no metadata) for external clients
    //   /api/runtime-hosts/pair — a runtime host trades a one-time pairing code for its
    //                          host token (code auth, rate limited; see the route)
    //   /_next/*, favicon    — Next.js internals
    matcher: ["/((?!$|api/auth|api/mobile/v1/|api/mcp|api/oauth/register|api/oauth/token|\\.well-known|api/webhook|api/skills|api/docs|api/updates|api/health|api/version|api/avatars/|api/runtime-hosts/pair$|docs|_next/static|_next/image|favicon.ico|login|signup|forgot-password|reset-password|setup|install\\.sh|install\\.ps1|downloads|firmware/|emperor-claw-os|crown\\.png|mcp$).*)"],
};
