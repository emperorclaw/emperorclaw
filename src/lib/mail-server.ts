import nodemailer, { type Transporter } from "nodemailer";
import { getInstanceSettings, removeInstanceSetting, setInstanceSetting } from "@/lib/instance";
import { decryptSecretPayload, encryptSecretPayload } from "@/lib/secrets";

/**
 * The mail server this installation sends from. Settings → Notifications sets
 * it (the password is stored encrypted); without that, the SMTP_* environment
 * variables apply, as before.
 */

export const MAIL_SETTING_KEY = "smtp_config";
const VERIFY_TIMEOUT_MS = 12_000;

export type MailServer = { host: string; port: number; user: string; pass: string; from: string };
type StoredMailServer = Omit<MailServer, "pass"> & { encryptedPass: string | null };
export type MailServerSource = "settings" | "environment";

function fromEnvironment(): MailServer | null {
    const { SMTP_HOST: host, SMTP_USER: user, SMTP_PASS: pass, SMTP_FROM: from } = process.env;
    if (!host || !user || !pass || !from) return null;
    return { host, port: parseInt(process.env.SMTP_PORT || "587", 10), user, pass, from };
}

function isStored(value: unknown): value is StoredMailServer {
    const v = value as StoredMailServer | null;
    return Boolean(v && typeof v === "object" && typeof v.host === "string" && v.host && typeof v.from === "string" && Number.isInteger(v.port));
}

/** The server in use and where it is set, or null when email is off. */
export async function currentMailServer(): Promise<{ server: MailServer; source: MailServerSource } | null> {
    try {
        const stored = (await getInstanceSettings())[MAIL_SETTING_KEY];
        if (isStored(stored)) {
            const pass = stored.encryptedPass ? String(decryptSecretPayload(stored.encryptedPass)) : "";
            return { server: { host: stored.host, port: stored.port, user: stored.user ?? "", from: stored.from, pass }, source: "settings" };
        }
    } catch (error) {
        // A changed master key or an unreadable row: fall back to the environment rather than stop sending.
        console.error("[mail] stored mail server could not be read:", error instanceof Error ? error.message : error);
    }
    const server = fromEnvironment();
    return server ? { server, source: "environment" } : null;
}

export function mailTransport(server: MailServer): Transporter {
    return nodemailer.createTransport({
        host: server.host,
        port: server.port,
        secure: server.port === 465,
        ...(server.user ? { auth: { user: server.user, pass: server.pass } } : {}),
        connectionTimeout: VERIFY_TIMEOUT_MS,
        greetingTimeout: VERIFY_TIMEOUT_MS,
        socketTimeout: 30_000,
    });
}

export type MailServerProblem = "host" | "port" | "from" | "password" | "secret" | "auth" | "connect" | "rejected";

const ADDRESS = /^[^\s<>@"]+@[^\s<>@"]+$/;

/** Check what a person typed. A blank password keeps the stored one, but only for the same server and account. */
export function readMailServerInput(body: Record<string, unknown>, stored: MailServer | null): { server: MailServer } | { problem: MailServerProblem } {
    const text = (value: unknown, max = 255) => (typeof value === "string" ? value.trim().slice(0, max) : "");
    const host = text(body.host).toLowerCase();
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host)) return { problem: "host" };
    const port = Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { problem: "port" };
    const from = text(body.from, 320);
    const named = /^([^<>\r\n]*)<([^<>]+)>$/.exec(from);
    if (/[\r\n]/.test(String(body.from ?? "")) || !ADDRESS.test((named ? named[2] : from).trim())) return { problem: "from" };
    const user = text(body.user);
    let pass = typeof body.password === "string" ? body.password : "";
    if (!pass && user) {
        // Never hand a saved password to a server or account it was not given for.
        if (!stored || stored.host !== host || stored.user !== user) return { problem: "password" };
        pass = stored.pass;
    }
    return { server: { host, port, user, pass: user ? pass : "", from } };
}

/** Sign in to the mail server once, so a typo shows now and not when someone waits for a reset link. */
export async function checkMailServer(server: MailServer): Promise<MailServerProblem | null> {
    const transport = mailTransport(server);
    try {
        await transport.verify();
        return null;
    } catch (error) {
        return mailProblem(error);
    } finally {
        transport.close();
    }
}

export function mailProblem(error: unknown): MailServerProblem {
    const code = (error as { code?: string } | null)?.code ?? "";
    if (code === "EAUTH") return "auth";
    return ["ECONNECTION", "ETIMEDOUT", "EDNS", "ESOCKET", "ECONNREFUSED", "ENOTFOUND", "ETLS"].includes(code) ? "connect" : "rejected";
}

export async function saveMailServer(server: MailServer): Promise<"secret" | null> {
    const encrypted = server.pass ? encryptSecretPayload(server.pass) : null;
    if (server.pass && !encrypted) return "secret";
    const row: StoredMailServer = { host: server.host, port: server.port, user: server.user, from: server.from, encryptedPass: encrypted?.encryptedSecret ?? null };
    await setInstanceSetting(MAIL_SETTING_KEY, row);
    return null;
}

export async function forgetMailServer(): Promise<void> {
    await removeInstanceSetting(MAIL_SETTING_KEY);
}
