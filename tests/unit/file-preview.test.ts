import test from "node:test";
import assert from "node:assert/strict";
import { fileIdFromHref, previewKind, quickLookAttrs } from "../../src/lib/file-preview";

const ID = "3f2b8c1e-5d4a-4b7e-9c1f-2a3b4c5d6e7f";

test("fileIdFromHref: every way a file is linked opens it in place", () => {
    for (const href of [
        `emperor://artifact/${ID}`,
        `/artifacts?artifact=${ID}`,
        `/artifacts?folder=x&artifact=${ID.toUpperCase()}`,
        `/artifacts/${ID}`,
        `/api/ui/artifacts/${ID}/download`,
        `/api/ui/artifacts/${ID}/download?disposition=inline`,
        `https://brain.example.com/artifacts?artifact=${ID}`,
    ]) assert.equal(fileIdFromHref(href, "https://brain.example.com"), ID, href);
});

test("fileIdFromHref: other links, other hosts and editors are not files", () => {
    for (const href of [
        "/artifacts", `/artifacts/${ID}/edit`, `/projects/${ID}`, "https://example.com", "", null,
        `/artifacts?artifact=not-a-uuid`,
    ]) assert.equal(fileIdFromHref(href, "https://brain.example.com"), null, String(href));
    assert.equal(fileIdFromHref(`https://evil.example.net/artifacts?artifact=${ID}`, "https://brain.example.com"), null);
});

test("previewKind: by type, then by extension; SVG never renders", () => {
    assert.equal(previewKind({ contentType: "image/png" }), "image");
    assert.equal(previewKind({ name: "Photo.JPG" }), "image");
    assert.equal(previewKind({ contentType: "image/svg+xml", name: "logo.svg" }), "none");
    assert.equal(previewKind({ contentType: "video/quicktime" }), "video");
    assert.equal(previewKind({ contentType: "audio/mpeg" }), "audio");
    assert.equal(previewKind({ contentType: "application/pdf" }), "pdf");
    assert.equal(previewKind({ contentType: "text/markdown; charset=utf-8" }), "markdown");
    assert.equal(previewKind({ name: "data.json", contentType: "application/octet-stream" }), "json");
    assert.equal(previewKind({ name: "leads.csv" }), "csv");
    assert.equal(previewKind({ name: "Budget.xlsx" }), "xlsx");
    assert.equal(previewKind({ name: "Proposal.docx" }), "docx");
    assert.equal(previewKind({ name: "notes.txt" }), "text");
    assert.equal(previewKind({ name: "archive.zip", contentType: "application/zip" }), "none");
});

test("quickLookAttrs: id always, the rest only when known", () => {
    assert.deepEqual(quickLookAttrs({ id: ID }), { "data-file-id": ID });
    assert.deepEqual(quickLookAttrs({ id: ID, name: "a.pdf", contentType: "application/pdf", sizeBytes: 10 }),
        { "data-file-id": ID, "data-file-name": "a.pdf", "data-file-type": "application/pdf", "data-file-size": "10" });
});
