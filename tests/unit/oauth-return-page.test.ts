import test from "node:test";
import assert from "node:assert/strict";
import { oauthReturnPage } from "../../src/lib/oauth-return-page";

test("after Approve the person goes back to the app without a redirect the form policy would block", async () => {
    const url = new URL("https://chatgpt.com/connector/oauth/abc?code=c1");
    url.searchParams.set("state", `a&b"'><script>alert(1)</script>`);
    const res = oauthReturnPage(url, { title: `Going back to <b>"X"</b>`, link: "Continue", lang: "en" });
    assert.equal(res.status, 200, "not a redirect");
    assert.equal(res.headers.get("location"), null);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    const html = await res.text();
    assert.ok(!html.includes("<script>") && !html.includes("<b>"), "names and state cannot add markup");
    const target = html.match(/http-equiv="refresh" content="0;url=([^"]+)"/)?.[1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
    assert.equal(target, url.toString());
});
