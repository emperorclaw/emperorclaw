import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken, hasRequiredCompanyTokenScope } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { db } from "@/db";
import { users, companyMembers } from "@/db/schema";
import { eq, and } from "drizzle-orm";

// GET /api/mcp/users — list company members for agent lookup
export async function GET(req: NextRequest) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const companyId = auth.companyToken!.companyId;
    const { searchParams } = new URL(req.url);
    const userId = searchParams.get("id");

    // Listing every member (with emails) is a directory dump; keep it behind the
    // privileged scope. Targeted single-user lookups stay available.
    if (!userId && !hasRequiredCompanyTokenScope(auth.companyToken!.scope, "mcp_danger")) {
        return NextResponse.json({ error: "Listing all members requires an mcp_danger token" }, { status: 403 });
    }

    // Single user lookup
    if (userId) {
        const [member] = await db
            .select({
                id: users.id,
                membershipId: companyMembers.id,
                email: users.email,
                displayName: users.displayName,
                roleTitle: users.roleTitle,
                instanceRole: users.instanceRole,
                companyRole: companyMembers.role,
            })
            .from(users)
            .innerJoin(companyMembers, and(
                eq(companyMembers.userId, users.id),
                eq(companyMembers.companyId, companyId),
            ))
            .where(eq(users.id, userId))
            .limit(1);

        if (!member) {
            return NextResponse.json({ error: "User not found" }, { status: 404 });
        }
        return NextResponse.json({ ok: true, user: member });
    }

    // List all company members
    const allMembers = await db
        .select({
            id: users.id,
            membershipId: companyMembers.id,
            email: users.email,
            displayName: users.displayName,
            roleTitle: users.roleTitle,
            instanceRole: users.instanceRole,
            companyRole: companyMembers.role,
        })
        .from(users)
        .innerJoin(companyMembers, and(
            eq(companyMembers.userId, users.id),
            eq(companyMembers.companyId, companyId),
        ))
        .orderBy(users.displayName);

    return NextResponse.json({
        ok: true,
        users: allMembers.map(u => ({
            id: u.id,
            membershipId: u.membershipId,
            email: u.email,
            displayName: u.displayName,
            roleTitle: u.roleTitle,
            role: u.companyRole,
            instanceRole: u.instanceRole,
        })),
    });
}
