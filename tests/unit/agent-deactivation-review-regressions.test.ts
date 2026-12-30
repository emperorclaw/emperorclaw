import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.join(__dirname, "..", "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

test("the task drawer keeps a deactivated current owner as a disabled option", () => {
    const source = read("src/app/(app)/projects/board/task-drawer.tsx");
    assert.match(source, /deactivatedOwner\s*&&\s*<option value=\{`agent:\$\{deactivatedOwner\.id\}`\} disabled>/);
    assert.match(source, /deactivatedOwner\.name/);
});

test("provisioning re-reads the operating state before and after startContainer", () => {
    const source = read("src/lib/hermes-provisioning.ts");
    const beforeStart = source.indexOf("const readState = async ()");
    const start = source.indexOf("await startContainer(containerId);", beforeStart);
    const stopAfter = source.indexOf("if ((await readState()) === \"deactivated\")", start);
    assert.ok(beforeStart > 0 && start > beforeStart && stopAfter > start, "state is re-read before and after startContainer");
    assert.match(source.slice(beforeStart, start), /=== "deactivated"[\s\S]*removeContainer\(containerId/);
    assert.match(source.slice(stopAfter, stopAfter + 500), /stopContainer\(containerId/);
});

test("the managed-runtime reconciler stops a running container of a deactivated agent", () => {
    const source = read("src/lib/hermes-provisioning.ts");
    const start = source.indexOf("export async function reconcileManagedHermesRuntimes");
    const body = source.slice(start, source.indexOf("/**", start + 10));
    assert.match(body, /agent\.operatingState === "deactivated"/);
    assert.match(body, /State\?\.Running === true[\s\S]*stopContainer\(agent\.containerId/);
    assert.ok(!/ne\(agents\.operatingState, "deactivated"\)/.test(body), "deactivated agents are inspected, not filtered out");
});
