import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import en from "../../messages/en.json";
import zh from "../../messages/zh-CN.json";
import { SETTINGS_SEARCH_ENTRIES, matchSettings, settingsDestinations } from "../../src/lib/settings-search";
import { ALL_MODULES_ON } from "../../src/lib/modules";

const owner = { isAdmin: true, instanceAdmin: true, modules: ALL_MODULES_ON };
const member = { isAdmin: false, instanceAdmin: false, modules: ALL_MODULES_ON };
const items = (messages: typeof en) => SETTINGS_SEARCH_ENTRIES.map((e) => ({ id: e.id, ...messages.settings.search.entries[e.id] }));
const first = (q: string, messages: typeof en = en) => matchSettings(q, items(messages))[0]?.id;

test("settings search finds things by the words people use", () => {
    assert.equal(first("smtp"), "emailSetup");
    assert.equal(first("2fa"), "twoStep");
    assert.equal(first("discord"), "teamChannel");
    assert.equal(first("PASSW"), "password");
    assert.equal(first("saas"), "clientsProducts");
    assert.equal(first("connect claude"), "claude");
    assert.equal(first("密码", zh as typeof en), "password");
    assert.deepEqual(matchSettings("  ", items(en)), []);
    assert.deepEqual(matchSettings("zebra", items(en)), []);
});

test("nobody is offered a setting they cannot open", () => {
    const ids = (access: typeof owner) => settingsDestinations(access).flatMap((d) => (d.kind === "entry" ? [d.id] : []));
    assert.equal(ids(owner).length, SETTINGS_SEARCH_ENTRIES.length);
    for (const id of ["emailSetup", "teamChannel", "companyInfo", "token", "computers", "invite"] as const) assert.ok(!ids(member).includes(id), id);
    assert.ok(ids(member).includes("emailAlerts"));
    assert.ok(!ids({ ...owner, instanceAdmin: false }).includes("emailSetup"));
});

test("every result that names a card has that card on screen", () => {
    const root = path.join(__dirname, "..", "..");
    const source = execFileSync("grep", ["-rhoE", 'id="[a-z-]+"', path.join(root, "src/app/(app)/settings")], { encoding: "utf8" });
    for (const entry of SETTINGS_SEARCH_ENTRIES) if ("at" in entry) assert.ok(source.includes(`id="${entry.at}"`), entry.at);
});
