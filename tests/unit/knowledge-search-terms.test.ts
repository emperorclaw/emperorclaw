import assert from "node:assert/strict";
import { test } from "node:test";
import { searchTokenAttempts, tokenizeSearchTerms } from "../../src/lib/knowledge-search";

test("a multi-word query becomes its words, not one phrase", () => {
  assert.deepEqual(tokenizeSearchTerms("lease_owner claim lease_until"), [
    "lease_owner",
    "claim",
    "lease_until",
  ]);
});

test("stopwords and single characters do not become search tokens", () => {
  assert.deepEqual(tokenizeSearchTerms("can I book a demo of the system"), [
    "book",
    "demo",
    "system",
  ]);
});

test("english and spanish stopwords are dropped, accented words stay whole for folding", () => {
  assert.deepEqual(tokenizeSearchTerms("cadena de aprobaci\u00f3n admins fallback"), [
    "cadena",
    "aprobaci\u00f3n",
    "admins",
    "fallback",
  ]);
});

test("tokens are de-duplicated and capped", () => {
  const tokens = tokenizeSearchTerms("dedupe dedupe actionType tarjeta uno dos tres cuatro cinco seis siete");
  assert.equal(tokens[0], "dedupe");
  assert.equal(tokens.filter((t) => t === "dedupe").length, 1);
  assert.equal(tokens.length, 8);
});

test("a query with nothing searchable yields no attempts, so the caller keeps its old behaviour", () => {
  assert.deepEqual(tokenizeSearchTerms("a of the"), []);
  assert.deepEqual(searchTokenAttempts("a of the"), []);
});

test("one token is tried once; a sentence is tried whole, then relaxed to its first half", () => {
  assert.deepEqual(searchTokenAttempts("lease_owner"), [["lease_owner"]]);
  assert.deepEqual(searchTokenAttempts("approvers routing admin click approvalSettingsJson"), [
    ["approvers", "routing", "admin", "click", "approvalsettingsjson"],
    ["approvers", "routing", "admin"],
  ]);
});
