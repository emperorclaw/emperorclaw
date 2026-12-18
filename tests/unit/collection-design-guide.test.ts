import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COLLECTION_DESIGN_GUIDE } from "@/lib/collection-design-guide";
import { FIELD_TYPES } from "@/lib/record-schema";
import { emperorManualSectionsFor, getEmperorManualSection } from "@/lib/emperor-manual";
import { MODULE_KEYS } from "@/lib/modules";

const SKILL = join(process.cwd(), "clawhub/emperor-collections/SKILL.md");

test("the emperor-collections skill carries the manual's collections section word for word", () => {
    assert.ok(readFileSync(SKILL, "utf8").includes(COLLECTION_DESIGN_GUIDE), "regenerate clawhub/emperor-collections/SKILL.md from lib/collection-design-guide.ts");
    assert.equal(getEmperorManualSection("collections")?.body, COLLECTION_DESIGN_GUIDE);
});

test("the guide only names field types that exist", () => {
    const named = [...COLLECTION_DESIGN_GUIDE.matchAll(/\b(text|longtext|number|currency|percent|date|datetime|boolean|select|multiselect|stage|email|url|phone|person|record|customer|project|checkbox|user)\b(?= (?:for|field|with))/g)].map((m) => m[1]);
    for (const type of named) assert.ok((FIELD_TYPES as readonly string[]).includes(type), `${type} is not a field type`);
});

test("the collections section leaves the manual with the collections module", () => {
    const off = Object.fromEntries(MODULE_KEYS.map((k) => [k, k !== "collections"])) as never;
    assert.equal(emperorManualSectionsFor(off).some((s) => s.id === "collections"), false);
    const on = Object.fromEntries(MODULE_KEYS.map((k) => [k, true])) as never;
    assert.equal(emperorManualSectionsFor(on).some((s) => s.id === "collections"), true);
});
