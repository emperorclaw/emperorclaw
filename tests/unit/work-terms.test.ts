import { test } from "node:test";
import assert from "node:assert/strict";
import en from "../../messages/en.json";
import zh from "../../messages/zh-CN.json";
import { WORK_TERM_KEYS, withWorkTerms } from "../../src/i18n/work-terms";
import { ALL_MODULES_ON, workTerms } from "../../src/lib/modules";

const at = (tree: unknown, key: string) => key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], tree);

test("every message that names a client exists in both languages and changes for a product company", () => {
    for (const [name, messages, word] of [["en", en, /client/i], ["zh-CN", zh, /客户/]] as const) {
        const product = withWorkTerms(messages, "product");
        for (const key of WORK_TERM_KEYS) {
            assert.equal(typeof at(messages, key), "string", `${name} ${key}`);
            assert.match(at(messages, key) as string, word, `${name} ${key}`);
            assert.doesNotMatch(at(product, key) as string, word, `${name} ${key}`);
        }
        assert.equal(withWorkTerms(messages, "client"), messages);
        assert.match(at(messages, WORK_TERM_KEYS[0]) as string, word, "the shared messages stay as they are");
    }
});

test("the words follow which of the two a company uses", () => {
    const use = (customers: boolean, products: boolean) => workTerms({ ...ALL_MODULES_ON, customers, products });
    assert.equal(use(true, false), "client");
    assert.equal(use(false, true), "product");
    assert.equal(use(true, true), "both");
});
