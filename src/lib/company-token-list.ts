import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { agents, companyTokens, users } from "@/db/schema";
import { serializeCompanyToken } from "@/lib/mcp";

/** A company's live tokens, newest first, with who made each and which agent it belongs to. Callers check the admin role. */
export async function listCompanyTokens(companyId: string) {
    const rows = await db.select({
        token: companyTokens,
        agentName: agents.name,
        agentDeletedAt: agents.deletedAt,
        creatorName: users.displayName,
        creatorEmail: users.email,
    }).from(companyTokens)
        .leftJoin(agents, and(eq(agents.id, companyTokens.agentId), eq(agents.companyId, companyId)))
        .leftJoin(users, eq(users.id, companyTokens.createdByUserId))
        .where(and(eq(companyTokens.companyId, companyId), isNull(companyTokens.revokedAt)))
        .orderBy(desc(companyTokens.createdAt));
    return rows.map((row) => ({
        ...serializeCompanyToken(row.token),
        agentName: row.agentName,
        agentRemoved: row.agentDeletedAt !== null,
        createdBy: row.creatorName?.trim() || row.creatorEmail || null,
    }));
}
