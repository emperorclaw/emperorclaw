// A person's current role in one company, looked up by id: for connections that
// act as a person without a browser session (an MCP token someone minted).
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { companyMembers, users } from "@/db/schema";
import { getEffectiveRole, type CompanyRole, type InstanceRole, type Role } from "@/lib/role-matrix";

/** Null when the person is not (or no longer) a member of the company. */
export async function companyPersonRole(companyId: string, userId: string): Promise<Role | null> {
    const [row] = await db.select({ instanceRole: users.instanceRole, role: companyMembers.role })
        .from(companyMembers).innerJoin(users, eq(users.id, companyMembers.userId))
        .where(and(eq(companyMembers.companyId, companyId), eq(companyMembers.userId, userId), isNull(users.deletedAt))).limit(1);
    if (!row) return null;
    return getEffectiveRole((row.instanceRole as InstanceRole) ?? "member", row.role as CompanyRole);
}
