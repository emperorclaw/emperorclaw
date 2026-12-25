import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { users } from "@/db/schema";
import { humanActor, recordAudit } from "@/lib/audit";
import { emailLocale } from "@/i18n/server-translator";
import { getTestEmail } from "@/lib/email";
import { isSelfHosted } from "@/lib/instance";
import { checkMailServer, currentMailServer, forgetMailServer, mailProblem, mailTransport, readMailServerInput, saveMailServer, type MailServerProblem } from "@/lib/mail-server";
import { consumeRateLimit } from "@/lib/rate-limit";
import { AuthError, requireRole } from "@/lib/roles";
import { canManageSecrets } from "@/lib/secrets";

export const dynamic = "force-dynamic";

/** The mail server belongs to the installation, so only its admin sees or changes it. */
async function guard() {
    if (!isSelfHosted()) return { response: NextResponse.json({ error: "Email is managed for you on this deployment." }, { status: 403 }) };
    try {
        return { ctx: await requireRole("instance_admin")() };
    } catch (error) {
        if (error instanceof AuthError) return { response: NextResponse.json({ error: error.message }, { status: error.statusCode }) };
        throw error;
    }
}

async function state() {
    const current = await currentMailServer();
    return {
        configured: current !== null,
        source: current?.source ?? null,
        host: current?.server.host ?? "",
        port: current?.server.port ?? 587,
        user: current?.server.user ?? "",
        from: current?.server.from ?? "",
        // Whether one is saved; the password itself never leaves the server.
        hasPassword: Boolean(current?.server.pass),
        canStoreSecrets: canManageSecrets(),
    };
}

const refused = (problem: MailServerProblem) => NextResponse.json({ error: `Mail server not saved: ${problem}`, code: problem }, { status: 400 });

export async function GET() {
    const { response } = await guard();
    return response ?? NextResponse.json(await state());
}

/** Check the server by signing in to it, then save it. Nothing is saved when it does not answer. */
export async function PUT(req: NextRequest) {
    const { ctx, response } = await guard();
    if (response) return response;
    const limited = consumeRateLimit({ key: `mail-server:${ctx.userId}`, limit: 20, windowMs: 10 * 60 * 1000 });
    if (!limited.allowed) return NextResponse.json({ error: "Too many attempts. Try again in a few minutes.", code: "rate" }, { status: 429 });
    const body = await req.json().catch(() => ({}));
    const before = await currentMailServer();
    const input = readMailServerInput(body && typeof body === "object" ? body : {}, before?.server ?? null);
    if ("problem" in input) return refused(input.problem);
    if (input.server.pass && !canManageSecrets()) return refused("secret");
    const problem = await checkMailServer(input.server) ?? await saveMailServer(input.server);
    if (problem) return refused(problem);
    await recordAudit({ companyId: ctx.companyId, actor: humanActor(ctx.userId), action: "company.settings_changed", target: { type: "company", id: ctx.companyId }, after: { mailServer: input.server.host }, meta: { setting: "email" } });
    return NextResponse.json(await state());
}

export async function DELETE() {
    const { ctx, response } = await guard();
    if (response) return response;
    await forgetMailServer();
    await recordAudit({ companyId: ctx.companyId, actor: humanActor(ctx.userId), action: "company.settings_changed", target: { type: "company", id: ctx.companyId }, after: { mailServer: null }, meta: { setting: "email" } });
    return NextResponse.json(await state());
}

/** Send a test email, only ever to the person asking. */
export async function POST(req: NextRequest) {
    const { ctx, response } = await guard();
    if (response) return response;
    const limited = consumeRateLimit({ key: `mail-test:${ctx.userId}`, limit: 10, windowMs: 10 * 60 * 1000 });
    if (!limited.allowed) return NextResponse.json({ error: "Too many attempts. Try again in a few minutes.", code: "rate" }, { status: 429 });
    const current = await currentMailServer();
    if (!current) return refused("host");
    const [user] = await db.select({ email: users.email, locale: users.locale }).from(users).where(eq(users.id, ctx.userId)).limit(1);
    if (!user) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const transport = mailTransport(current.server);
    try {
        const { subject, html } = getTestEmail(emailLocale(req, user.locale ?? null));
        await transport.sendMail({ from: current.server.from, to: user.email, subject, html });
        return NextResponse.json({ ok: true, to: user.email });
    } catch (error) {
        return refused(mailProblem(error));
    } finally {
        transport.close();
    }
}
