const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * The page that takes someone back to the app they approved (or refused).
 *
 * A redirect cannot do it: the consent form posts to Emperor, and with the
 * `form-action 'self'` policy (next.config.ts) Chrome blocks a form whose
 * response redirects to another site. A page that moves on by itself is a
 * navigation of its own, so the policy stays strict and the app still gets
 * its answer. `url` has passed validateRedirectUri: https, or http on this
 * computer, never another scheme.
 */
export function oauthReturnPage(url: URL, copy: { title: string; link: string; lang: string }): Response {
    const href = escapeHtml(url.toString());
    const html = `<!doctype html>
<html lang="${escapeHtml(copy.lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0;url=${href}">
<title>${escapeHtml(copy.title)}</title>
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#f4f4f5;font:16px/1.5 system-ui,-apple-system,sans-serif;text-align:center}
h1{font-size:18px;font-weight:600;margin:0 0 8px}
a{display:inline-flex;min-height:44px;align-items:center;color:#38bdf8}
</style>
</head>
<body><main><h1>${escapeHtml(copy.title)}</h1><a href="${href}">${escapeHtml(copy.link)}</a></main></body>
</html>`;
    return new Response(html, {
        status: 200,
        headers: {
            "Content-Type": "text/html; charset=utf-8",
            // The address carries the one-use sign-in code.
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
        },
    });
}
