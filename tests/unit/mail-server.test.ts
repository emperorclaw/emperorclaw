import { test } from "node:test";
import assert from "node:assert/strict";
import { mailProblem, readMailServerInput } from "../../src/lib/mail-server";

const good = { host: "smtp.example.com", port: 587, user: "me", password: "pw", from: "Acme <hello@acme.com>" };
const stored = { host: "smtp.example.com", port: 587, user: "me", pass: "kept", from: "hello@acme.com" };
const problem = (patch: Record<string, unknown>, saved: typeof stored | null = null) => {
    const result = readMailServerInput({ ...good, ...patch }, saved);
    return "problem" in result ? result.problem : null;
};

test("mail server details are checked before anything is contacted", () => {
    assert.equal(problem({}), null);
    assert.equal(problem({ host: "http://x/y" }), "host");
    assert.equal(problem({ host: "" }), "host");
    assert.equal(problem({ port: 0 }), "port");
    assert.equal(problem({ from: "nobody" }), "from");
    assert.equal(problem({ from: "a@b.co\r\nBcc: x@y.z" }), "from");
    assert.equal(problem({ user: "", password: "" }), null, "a relay without sign-in is fine");
});

test("a saved password is only reused for the server and account it was given for", () => {
    const kept = readMailServerInput({ ...good, password: "" }, stored);
    assert.ok("server" in kept && kept.server.pass === "kept");
    assert.equal(problem({ password: "" }), "password");
    assert.equal(problem({ password: "", host: "smtp.evil.test" }, stored), "password");
    assert.equal(problem({ password: "", user: "other" }, stored), "password");
});

test("mail errors become something a person can act on", () => {
    assert.equal(mailProblem({ code: "EAUTH" }), "auth");
    assert.equal(mailProblem({ code: "ETIMEDOUT" }), "connect");
    assert.equal(mailProblem(new Error("no")), "rejected");
});
