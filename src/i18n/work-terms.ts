import type { WorkTerms } from "@/lib/modules";

/**
 * A company that builds products reads "Product" where an agency reads
 * "Client": the records are the same, so only the words change. These are the
 * messages that name them; everything else (billing a client, say) keeps its words.
 */
export const WORK_TERM_KEYS = [
    "projects.form.customer", "projects.form.noCustomer", "projects.header.noCustomer", "projects.projectsList.customer",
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
    "activity.targets.customer", "activity.sentences.customer.created", "activity.sentences.customer.updated", "activity.sentences.customer.deleted", "activity.words.someResource",
] as const;

const WORDS: Record<Exclude<WorkTerms, "client">, readonly (readonly [RegExp, string])[]> = {
    product: [[/\bClients\b/g, "Products"], [/\bclients\b/g, "products"], [/\bClient\b/g, "Product"], [/\bclient\b/g, "product"], [/客户/g, "产品"]],
    both: [[/\bClients\b/g, "Clients and products"], [/\bclients\b/g, "clients and products"], [/\bClient\b/g, "Client or product"], [/\bclient\b/g, "client or product"], [/客户/g, "客户或产品"]],
};

type Tree = { [key: string]: string | Tree };
const cache = new WeakMap<object, Partial<Record<WorkTerms, unknown>>>();

/** The messages with this company's words. Built once per language and vocabulary. */
export function withWorkTerms<T extends object>(messages: T, terms: WorkTerms): T {
    if (terms === "client") return messages;
    const cached = cache.get(messages) ?? {};
    if (!cached[terms]) {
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
            if (typeof node[leaf] === "string") node[leaf] = WORDS[terms].reduce((text, [from, to]) => text.replace(from, to), node[leaf]);
        }
        cached[terms] = out;
        cache.set(messages, cached);
    }
    return cached[terms] as T;
}
