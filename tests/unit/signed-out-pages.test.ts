import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");

/** The proxy sends a signed-out visitor to /login for every path its matcher catches. */
test("every page meant for signed-out people opens without a session", () => {
    const source = readFileSync(path.join(root, "src/proxy.ts"), "utf8");
    const pattern = source.match(/matcher: \["(.+)"\]/)?.[1];
    assert.ok(pattern, "the proxy matcher is readable");
    const guarded = new RegExp(`^${JSON.parse(`"${pattern}"`)}$`);
    for (const page of ["/login", "/signup", "/forgot-password", "/reset-password"]) {
        assert.equal(guarded.test(page), false, `${page} must be public`);
    }
    for (const page of ["/inbox", "/settings", "/ops", "/projects"]) {
        assert.equal(guarded.test(page), true, `${page} must need a session`);
    }
});

/**
 * In a single-table select Drizzle prints `${companies.id}` as a bare "id", which a subquery
 * reads as its own table's id: every count came out 0. The outer column is written by name.
 */
test("Operations subqueries name the outer table", () => {
    const dir = path.join(root, "src/app/(app)/ops");
    for (const entry of readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())) {
        const source = readFileSync(path.join(dir, entry.name, "page.tsx"), "utf8");
        for (const [query] of source.matchAll(/`\(\s*select[\s\S]*?`/g)) {
            assert.doesNotMatch(query, /\$\{\w+\.\w+\}/, `${entry.name}: ${query.slice(0, 80)}`);
        }
    }
});
