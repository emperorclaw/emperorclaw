import { NextRequest, NextResponse } from "next/server";
import { requireRole, AuthError } from "@/lib/roles";
import { db } from "@/db";
import { companies } from "@/db/schema";
import { eq } from "drizzle-orm";
import { broadcastMcpEvent } from "@/lib/pubsub";
import { humanActor, recordAudit } from "@/lib/audit";

/** Generous: agents read a shortened version past their own limit. */
const MAX_NOTES_CHARS = 20_000;
/** The line onboarding writes (api/onboarding/profile). */
const COMPANY_LINE = /^- \*\*Company:\*\* .*$/m;

/** Rename the company and/or change what every agent reads about it. */
export async function PATCH(req: NextRequest) {
    try {
        // contextNotes is injected into every agent's MCP instructions block, so
        // letting any member edit it is a prompt-injection path into agents that
        // run with terminal/web tools. Restrict writes to admins.
        const ctx = await requireRole("admin")();
        const userId = ctx.userId;

        const body = (await req.json().catch(() => ({}))) as { name?: unknown; contextNotes?: unknown };
        const [current] = await db.select({ name: companies.name, contextNotes: companies.contextNotes })
            .from(companies).where(eq(companies.id, ctx.companyId)).limit(1);
        if (!current) return NextResponse.json({ error: "Company not found" }, { status: 404 });

        let name = current.name;
        if (body.name !== undefined) {
            name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";
            if (name.length < 2 || name.length > 120) {
                return NextResponse.json({ error: "Company name must be between 2 and 120 characters." }, { status: 400 });
            }
        }
        let contextNotes = current.contextNotes;
        if (body.contextNotes !== undefined) {
            if (body.contextNotes !== null && typeof body.contextNotes !== "string") {
                return NextResponse.json({ error: "contextNotes must be text" }, { status: 400 });
            }
            contextNotes = body.contextNotes;
            if (contextNotes && contextNotes.length > MAX_NOTES_CHARS) {
                return NextResponse.json({ error: `Company notes can be at most ${MAX_NOTES_CHARS} characters.` }, { status: 400 });
            }
        }
        // Setup wrote the name into the notes agents read: a rename must not leave the old one there.
        if (name !== current.name && contextNotes) {
            contextNotes = contextNotes.replace(COMPANY_LINE, () => `- **Company:** ${name}`);
        }

        const [updatedCompany] = await db.update(companies)
            .set({ name, contextNotes })
            .where(eq(companies.id, ctx.companyId))
            .returning();
        const changed = [
            ...(name !== current.name ? ["companyName"] : []),
            ...(body.contextNotes !== undefined ? ["contextNotes"] : []),
        ];
        for (const setting of changed) {
            await recordAudit({ companyId: ctx.companyId, actor: humanActor(userId), action: "company.settings_changed", target: { type: "company", id: ctx.companyId }, meta: { setting } });
        }

        await broadcastMcpEvent(ctx.companyId, {
            type: "company_context_updated",
            actorUserId: userId,
            company: {
                id: updatedCompany.id,
                contextNotes: updatedCompany.contextNotes,
            },
        });

        return NextResponse.json({
            message: "Company context updated",
            company: updatedCompany
        });

    } catch (error) {
        if (error instanceof AuthError) {
            return NextResponse.json({ error: error.message }, { status: error.statusCode });
        }
        console.error("Error updating company context:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}
