/** Where an area opens. Client-safe: the kind is enough. */
export const areaPageHref = (kind: string) => kind === "client" ? "/customers" : kind === "product" ? "/products" : `/areas/${encodeURIComponent(kind)}`;
export const areaHref = (area: { id: string; kind: string }) => `${areaPageHref(area.kind)}?open=${encodeURIComponent(area.id)}`;
/** When only the id is known: /areas finds its page. */
export const areaIdHref = (id: string) => `/areas?open=${encodeURIComponent(id)}`;

/** What the menu needs to know about a type of area. */
export type AreaNavType = { key: string; name: string; pluralName: string; named: boolean };
