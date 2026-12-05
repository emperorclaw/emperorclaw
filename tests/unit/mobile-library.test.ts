import { test } from "node:test";
import assert from "node:assert/strict";
import { mobileKnowledge, mobileNoteDetail, plainPreview } from "../../src/lib/mobile-library";

const base = { name: "n", resourceType: "knowledge_base", path: "", configText: "", updatedAt: "2026-12-01T10:00:00Z" };

test("credentials never reach the phone; notes sort newest first with folder counts", () => {
    const result = mobileKnowledge([
        { ...base, id: "a", name: "brief", path: "Clients/Harbor", updatedAt: "2026-12-01T10:00:00Z" },
        { ...base, id: "b", name: "rules", resourceType: "business-rules", path: "Company", updatedAt: "2026-12-03T10:00:00Z" },
        { ...base, id: "c", name: "stripe", resourceType: "credentials", path: "Company", configText: "account: acme" },
        { ...base, id: "d", name: "login", resourceType: "credential" },
        { ...base, id: "e", name: "pricing", path: "Clients", updatedAt: "2026-12-02T10:00:00Z" },
    ]);
    assert.deepEqual(result.notes.map((n) => n.id), ["b", "e", "a"]);
    assert.deepEqual(result.folders, [{ name: "Clients", count: 2 }, { name: "Company", count: 1 }]);
});

test("the list carries a short plain preview, the detail carries the body", () => {
    const body = "---\nsummary: x\n---\n# Harbor Dental\n\nTwo **clinics**, see [the site](https://example.com).\n\n```js\nignored()\n```\n" + "word ".repeat(200);
    const [note] = mobileKnowledge([{ ...base, id: "a", displayName: "Harbor brief", configText: body }]).notes;
    assert.equal(note.title, "Harbor brief");
    assert.ok(note.summary.startsWith("Harbor Dental Two clinics, see the site."));
    assert.ok(note.summary.length <= 220);
    assert.equal("body" in note, false);
    assert.equal(mobileNoteDetail({ ...base, id: "a", configText: body }).body, body);
    assert.equal(plainPreview(""), "");
});
