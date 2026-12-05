import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeNoteBody, mobileKnowledge, mobileNoteDetail, plainPreview, slugifyNoteName, splitFrontmatter } from "../../src/lib/mobile-library";

const base = { name: "n", resourceType: "knowledge_base", path: "", configText: "", updatedAt: "2026-12-01T10:00:00Z" };

test("credentials never reach the phone; notes sort newest first and scopes carry labels and counts", () => {
    const result = mobileKnowledge([
        { ...base, id: "a", name: "brief", path: "Clients/Harbor", scopeType: "customer", scopeId: "c1", updatedAt: "2026-12-01T10:00:00Z" },
        { ...base, id: "b", name: "rules", resourceType: "business-rules", path: "Company", scopeType: "company", updatedAt: "2026-12-03T10:00:00Z" },
        { ...base, id: "c", name: "stripe", resourceType: "credentials", path: "Company", configText: "account: acme" },
        { ...base, id: "d", name: "login", resourceType: "credential" },
        { ...base, id: "e", name: "pricing", path: "Clients", scopeType: "company", updatedAt: "2026-12-02T10:00:00Z" },
    ], { c1: "Harbor Dental" });
    assert.deepEqual(result.notes.map((n) => n.id), ["b", "e", "a"]);
    assert.deepEqual(result.scopes.map((s) => [s.label, s.count]), [["Company", 2], ["Harbor Dental", 1]]);
});

test("front matter becomes properties, never part of the preview or the shown body", () => {
    const text = "---\nscope: company\ntype: sop\nstatus: draft\ntags:\n  - onboarding\n  - \"clients\"\n---\n\n# Harbor Dental\n\nTwo **clinics**, see [the site](https://example.com).\n";
    const split = splitFrontmatter(text);
    assert.deepEqual(split.properties, { scope: "company", type: "sop", status: "draft", tags: ["onboarding", "clients"] });
    assert.ok(split.body.startsWith("# Harbor Dental"));
    const [note] = mobileKnowledge([{ ...base, id: "a", displayName: "Harbor brief", configText: text }]).notes;
    assert.equal(note.title, "Harbor brief");
    assert.deepEqual(note.properties, { kind: "sop", status: "draft", tags: ["onboarding", "clients"] });
    assert.equal(note.summary, "Harbor Dental Two clinics, see the site.");
    assert.equal("body" in note, false);
    assert.ok(mobileNoteDetail({ ...base, id: "a", configText: text }).body.startsWith("# Harbor Dental"));
    assert.deepEqual(splitFrontmatter("no header").properties, {});
    assert.equal(plainPreview(""), "");
});

test("editing on the phone keeps the note's front matter", () => {
    const original = "---\ntype: sop\n---\n\n# Old\n";
    assert.equal(mergeNoteBody(original, "# New\n\nBody"), "---\ntype: sop\n---\n\n# New\n\nBody");
    assert.equal(mergeNoteBody("# Plain", "# Edited"), "# Edited");
    assert.equal(slugifyNoteName("Señal de Éxito — Q4!"), "senal-de-exito-q4");
    assert.equal(slugifyNoteName("!!!"), "note");
});
