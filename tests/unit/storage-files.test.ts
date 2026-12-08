import { test } from "node:test";
import assert from "node:assert/strict";
import { guessContentType, isTextContent, normalizeFolderPath, publicArtifact } from "../../src/lib/storage-files";

test("folder paths are normalized segment by segment; empty means the root", () => {
    assert.equal(normalizeFolderPath("Clients/ Acme /Reports/"), "Clients/Acme/Reports");
    assert.equal(normalizeFolderPath("//a///b"), "a/b");
    assert.equal(normalizeFolderPath("/"), "");
    assert.equal(normalizeFolderPath(""), "");
    assert.equal(normalizeFolderPath("a\\b/c"), "a-b/c");
});

test("text files are read as text, binaries are not", () => {
    assert.equal(isTextContent("text/markdown"), true);
    assert.equal(isTextContent("application/json; charset=utf-8"), true);
    assert.equal(isTextContent("application/octet-stream", "notes.md"), true);
    assert.equal(isTextContent("application/pdf", "report.pdf"), false);
    assert.equal(isTextContent("image/png", "photo.png"), false);
});

test("content types are guessed from the extension", () => {
    assert.equal(guessContentType("Q3 Report.PDF"), "application/pdf");
    assert.equal(guessContentType("data.csv"), "text/csv");
    assert.equal(guessContentType("no-extension"), "application/octet-stream");
});

test("a file's public shape never carries its backing storage key or URL", () => {
    const shape = publicArtifact({
        id: "00000000-0000-0000-0000-000000000001", storageKey: "companies/x/artifacts/a.txt", storageUrl: "https://cdn.example/a.txt",
        metadataJson: {}, sha256: "AB", sizeBytes: 2,
    } as unknown as Parameters<typeof publicArtifact>[0]);
    assert.equal("storageKey" in shape, false);
    assert.equal("storageUrl" in shape, false);
    assert.equal(shape.shareUrl, "emperor://artifact/00000000-0000-0000-0000-000000000001");
});
