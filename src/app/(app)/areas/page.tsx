import { and, eq } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { db } from "@/db";
import { customers } from "@/db/schema";
import { areaHref } from "@/lib/area-links";
import { requireRole } from "@/lib/roles";
import { memberMaySeeCustomer } from "@/lib/member-scope";

export const dynamic = "force-dynamic";

/** Links that only know an id (the audit log, a record) land here and go to the right page. */
export default async function AreaLinkPage({ searchParams }: { searchParams: Promise<{ open?: string }> }) {
    const { open } = await searchParams;
    const guard = await requireRole("viewer")().catch(() => null);
    if (!guard) redirect("/login");
    if (!open || !/^[0-9a-f-]{36}$/i.test(open) || !memberMaySeeCustomer(guard.scope, open)) notFound();
    const [row] = await db.select({ id: customers.id, kind: customers.kind }).from(customers).where(and(eq(customers.companyId, guard.companyId), eq(customers.id, open))).limit(1);
    if (!row) notFound();
    redirect(areaHref(row));
}
