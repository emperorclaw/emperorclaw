import type { WorkTerms } from "@/lib/modules";

/**
 * A company that builds products reads "Product" where an agency reads
 * "Client": the records are the same, so only the words change. These are the
 * messages that name them; everything else (billing a client, say) keeps its words.
 */
export const WORK_TERM_KEYS = [
    "projects.header.noCustomer", "projects.projectsList.customer",
    "projects.board.allCustomers", "projects.board.customerCount", "projects.board.noCustomer", "projects.board.searchCustomers",
    "tasks.page.customer", "inbox.row.customer", "inbox.empty.searchScope", "timeline.allCustomers", "timeline.detail.customer",
    "views.scopeEmpty", "views.scope.client", "views.visibility.everyoneClient", "views.list.noClientProjects",
    "agents.scope.dataScopeHint", "agents.scope.lockedOut", "agents.scope.customers", "agents.scope.noCustomers",
    "settings.members.restrictedExplain", "settings.members.noneSelected", "settings.members.noCustomersSelected", "settings.members.visibleCustomers", "settings.members.noCustomers",
    "access.resource.description", "access.resource.onlyAdmins", "access.resource.pickOrInvite",
    "artifacts.selectScopeFirst", "artifacts.description", "artifacts.allCustomers", "artifacts.empty.searchDescription", "artifacts.fields.customer",
    "artifacts.fields.companyNoCustomer", "artifacts.fields.selectCustomer", "artifacts.uploadDialog.description",
    "costs.tabs.customer", "costs.columns.customer", "costs.emptyRestricted", "costs.description",
    "pipelines.scope.customer", "resources.scopes.customer", "resources.unknownCustomer",
    "shell.palette.inputLabel", "shell.palette.groups.customers", "shell.palette.types.customer", "search.description", "search.emptyDescription",
    "collections.record.linkTypes.customer", "collections.record.searchCustomers", "collections.record.addCustomer", "collections.record.customerAdded", "collections.record.customerFailed", "collections.fieldTypes.customer",
    "activity.sentences.customer.restored", "activity.sentences.customer.access_changed",
    "activity.targets.customer", "activity.sentences.customer.created", "activity.sentences.customer.updated", "activity.sentences.customer.deleted", "activity.words.someResource",
] as const;

/** The company's own words for what it works on. */
export type WorkWords = { one: string; many: string };
export type CompanyWords = WorkTerms | WorkWords;

const lower = (text: string) => /^[A-Z][^A-Z]*$/.test(text) ? text.toLowerCase() : text;

/** Swap "client" for another word, keeping case, plural and "a"/"an" right. Chinese has one form. */
function swapWord(text: string, words: WorkWords & { zh?: string }, from: "client" | "product" = "client"): string {
    const Cap = from === "client" ? "Client" : "Product";
    const one = lower(words.one);
    const article = /^[aeiou]/i.test(one) ? "an" : "a";
    return text
        .replace(new RegExp(`\\b(A|a) ${from}\\b(?!')`, "g"), (_, a: string) => `${a === "A" ? article[0].toUpperCase() + article.slice(1) : article} ${one}`)
        .replace(new RegExp(`\\b${Cap}s\\b`, "g"), () => words.many).replace(new RegExp(`\\b${from}s\\b`, "g"), () => lower(words.many))
        .replace(new RegExp(`\\b${Cap}\\b`, "g"), () => words.one).replace(new RegExp(`\\b${from}\\b`, "g"), () => one)
        .replace(from === "client" ? /客户/g : /产品/g, () => words.zh ?? words.one);
}

const BUILT_IN_WORDS: Record<Exclude<WorkTerms, "client">, WorkWords & { zh: string }> = {
    product: { one: "Product", many: "Products", zh: "产品" },
    both: { one: "Client or product", many: "Clients and products", zh: "客户或产品" },
};

/**
 * The words for this company's types: null keeps the usual ones. Two types
 * read "Client or location"; more than two would not fit a label, so they read
 * "Work area".
 */
export function companyWords(types: readonly { key: string; name: string; pluralName: string; named: boolean }[], terms: WorkTerms, locale: string): CompanyWords {
    if (types.length === 0 || types.every((t) => !t.named)) return terms;
    const zh = locale.startsWith("zh");
    const builtIn: Record<string, string> = { client: "客户", product: "产品" };
    const one = (t: typeof types[number]) => zh && !t.named ? builtIn[t.key] ?? t.name : t.name;
    const many = (t: typeof types[number]) => zh && !t.named ? builtIn[t.key] ?? t.pluralName : t.pluralName;
    if (types.length === 1) return { one: one(types[0]), many: many(types[0]) };
    if (types.length === 2) return { one: `${one(types[0])}${zh ? "或" : " or "}${lower(one(types[1]))}`, many: `${many(types[0])}${zh ? "和" : " and "}${lower(many(types[1]))}` };
    return zh ? { one: "工作领域", many: "工作领域" } : { one: "Work area", many: "Work areas" };
}

type Tree = { [key: string]: string | Tree };
const cache = new WeakMap<object, Map<string, unknown>>();
/** Vocabularies kept per language; the server renders many companies. */
const CACHE_MAX = 50;

function cached<T>(messages: object, key: string, build: () => T): T {
    const built = cache.get(messages) ?? new Map<string, unknown>();
    cache.set(messages, built);
    if (!built.has(key)) {
        if (built.size >= CACHE_MAX) built.clear();
        built.set(key, build());
    }
    return built.get(key) as T;
}

/** The messages with this company's words. Built once per language and vocabulary. */
export function withWorkTerms<T extends object>(messages: T, terms: CompanyWords): T {
    if (terms === "client") return messages;
    const words = typeof terms === "string" ? BUILT_IN_WORDS[terms] : terms;
    return cached(messages, `terms:${words.one}:${words.many}`, () => {
        const out: Tree = { ...(messages as unknown as Tree) };
        const copied = new Set<string>();
        for (const key of WORK_TERM_KEYS) {
            const path = key.split(".");
            let node = out;
            path.slice(0, -1).forEach((part, i) => {
                const at = path.slice(0, i + 1).join(".");
                // Copy each branch once, so the shared messages stay as they are.
                if (!copied.has(at)) { node[part] = { ...(node[part] as Tree) }; copied.add(at); }
                node = node[part] as Tree;
            });
            const leaf = path[path.length - 1];
            if (typeof node[leaf] === "string") node[leaf] = swapWord(node[leaf] as string, words);
        }
        return out as unknown as T;
    });
}

/** The client (or product) page's messages in the words of one type. */
export function withTypeWords<T extends object>(messages: T, namespace: "customers" | "products", words: WorkWords): T {
    return cached(messages, `type:${namespace}:${words.one}:${words.many}`, () => {
        const from = namespace === "products" ? "product" : "client";
        const swap = (node: string | Tree): string | Tree => typeof node === "string" ? swapWord(node, words, from) : Object.fromEntries(Object.entries(node).map(([k, v]) => [k, swap(v)]));
        return { ...messages, [namespace]: swap((messages as unknown as Tree)[namespace]) } as T;
    });
}
