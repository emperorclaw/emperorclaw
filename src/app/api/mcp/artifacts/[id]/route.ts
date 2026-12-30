import { NextRequest, NextResponse } from "next/server";
import { verifyMcpToken, checkIdempotency, saveIdempotencyResponse } from "@/lib/mcp";
import { mcpAuthErrorResponse } from "@/lib/mcp-auth-response";
import { db } from "@/db";
import { artifacts } from "@/db/schema";
import { eq, and, isNull } from "drizzle-orm";
import { mcpMayUseRecord, mcpRouteAccess } from "@/lib/mcp-access";
import { AGENT_PRIVATE_UPLOAD_READ_ONLY, agentArtifactAccess } from "@/lib/artifact-visibility-server";

export async function DELETE(
    req: NextRequest,
    context: RouteContext<"/api/mcp/artifacts/[id]">
) {
    const auth = await verifyMcpToken(req);
    if (auth.error) {
        return mcpAuthErrorResponse(auth);
    }

    const companyId = auth.companyToken!.companyId;
    const { id: artifactId } = await context.params;
    const endpoint = `/api/mcp/artifacts/${artifactId}`;

    const { requestHash, cachedResponse, error, status } = await checkIdempotency(req, companyId, endpoint);
    if (error) return NextResponse.json({ error }, { status });
    if (cachedResponse) return NextResponse.json(cachedResponse);

    try {
        const [existing] = await db.select().from(artifacts).where(
            and(eq(artifacts.id, artifactId), eq(artifacts.companyId, companyId), isNull(artifacts.deletedAt))
        ).limit(1);

        if (!existing) {
            return NextResponse.json({ error: "Artifact not found or already deleted." }, { status: 404 });
        }

        let agentId: unknown;
        try {
            agentId = (await req.json())?.agentId;
        } catch {
            // No body — DELETE typically has none, treat as unscoped caller.
        }
        const scoped = await mcpRouteAccess(companyId, auth.companyToken!, agentId);
        if (scoped.response) return scoped.response;
        if (!mcpMayUseRecord(scoped.access, existing)) {
            return NextResponse.json({ error: "Artifact is outside this agent's scope" }, { status: 403 });
        }
        // Agents never change a person's private upload (lib/artifact-visibility.ts).
        const fileAccess = await agentArtifactAccess(companyId, scoped.access.agentId, existing);
        if (fileAccess === "none") {
            return NextResponse.json({ error: "Artifact not found or already deleted." }, { status: 404 });
        }
        if (fileAccess !== "write") return NextResponse.json({ error: AGENT_PRIVATE_UPLOAD_READ_ONLY }, { status: 403 });

        const [deleted] = await db.update(artifacts).set({
            deletedAt: new Date(),
        }).where(eq(artifacts.id, artifactId)).returning();

        const res = { message: `Artifact ${artifactId} deleted successfully`, artifact: deleted };
        await saveIdempotencyResponse(companyId, endpoint, requestHash!, res);
        return NextResponse.json(res, { status: 200 });

    } catch (err) {
        console.error(`Error deleting artifact ${artifactId}:`, err);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
