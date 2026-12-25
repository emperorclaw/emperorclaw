import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { checkWebhookTarget, pinnedPost, type LookupAll } from "../../src/lib/llm-endpoint-policy";

const lookupTo = (...addresses: string[]): LookupAll => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
const noLookup: LookupAll = async () => { throw new Error("lookup must not run for this host"); };
const failingLookup: LookupAll = async () => { throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }); };

test("webhook targets: loopback, private, metadata, own services and http are refused", async () => {
    const refused = [
        "http://hooks.example.test/x", // plain http, even for a public host
        "http://localhost:3000/x",
        "http://127.0.0.1:3000/api/health",
        "https://127.0.0.1/x",
        "https://localhost/x",
        "https://10.0.0.5/hook",
        "https://192.168.1.20/hook",
        "https://172.16.0.1/hook",
        "https://100.64.0.1/hook",
        "https://169.254.169.254/latest/meta-data/",
        "https://[::1]/hook",
        "https://[fd00::1]/hook",
        "https://metadata.google.internal/computeMetadata/v1/",
        "https://postgres:5432/hook",
        "https://app:3000/hook",
        "https://host.docker.internal/hook",
        "not a url",
    ];
    for (const url of refused) {
        const result = await checkWebhookTarget(url, { lookup: noLookup });
        assert.equal(result.ok, false, url);
        if (!result.ok) assert.match(result.error, /https|public internet address|valid URL/, `${url}: ${result.error}`);
    }
});

test("webhook targets: a name resolving to a private address is refused, an unresolved name too", async () => {
    for (const address of ["127.0.0.1", "10.0.0.7", "192.168.0.10", "169.254.169.254", "::1", "fd12::1"]) {
        const result = await checkWebhookTarget("https://hooks.example.test/x", { lookup: lookupTo(address) });
        assert.equal(result.ok, false, address);
        if (!result.ok) assert.match(result.error, /public internet address/);
    }
    // one private answer among several still refuses the whole name
    const mixed = await checkWebhookTarget("https://hooks.example.test/x", { lookup: lookupTo("93.184.216.34", "10.0.0.7") });
    assert.equal(mixed.ok, false, "mixed answers");
    const unresolved = await checkWebhookTarget("https://hooks.example.test/x", { lookup: failingLookup });
    assert.equal(unresolved.ok, false, "unresolved");
});

test("webhook targets: public https hosts are accepted with the addresses they resolved to", async () => {
    const literal = await checkWebhookTarget("https://8.8.8.8/hook", { lookup: noLookup });
    assert.equal(literal.ok, true);
    if (literal.ok) assert.deepEqual(literal.addresses, [{ address: "8.8.8.8", family: 4 }]);

    const named = await checkWebhookTarget("https://hooks.example.test/x", { lookup: lookupTo("93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946") });
    assert.equal(named.ok, true);
    if (named.ok) {
        assert.equal(named.hostname, "hooks.example.test");
        assert.equal(named.addresses.length, 2);
        assert.equal(named.url.toString(), "https://hooks.example.test/x");
    }
});

test("pinnedPost connects to the pinned address, keeps the URL host as Host, and follows no redirect", async () => {
    const seen: { method?: string; url?: string; host?: string; body: string }[] = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            seen.push({ method: req.method, url: req.url, host: req.headers.host, body: Buffer.concat(chunks).toString("utf8") });
            if (req.url === "/redirect") {
                res.writeHead(302, { Location: "http://127.0.0.1/" });
                res.end();
                return;
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end('{"ok":true}');
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        const port = (server.address() as AddressInfo).port;
        const ok = await pinnedPost(`http://hooks.example.test:${port}/hook`, { address: "127.0.0.1", family: 4 }, { "Content-Type": "application/json" }, '{"event":"test"}', 5000);
        assert.deepEqual(ok, { status: 200, body: '{"ok":true}' });
        assert.equal(seen.length, 1);
        assert.equal(seen[0].method, "POST");
        assert.equal(seen[0].url, "/hook");
        assert.equal(seen[0].host, `hooks.example.test:${port}`, "the URL host is kept as Host, not the pinned IP");
        assert.equal(seen[0].body, '{"event":"test"}');

        const redirected = await pinnedPost(`http://hooks.example.test:${port}/redirect`, { address: "127.0.0.1", family: 4 }, { "Content-Type": "application/json" }, "{}", 5000);
        assert.equal(redirected.status, 302, "a redirect is reported, never followed");
        assert.equal(seen.length, 2, "no second request");
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});
