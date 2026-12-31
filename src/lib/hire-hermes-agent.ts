import fs from "fs";
import { inheritedHiringAccess, reserveHermesHiringProfile, retainedHermesHiringResult, HermesHiringError } from "@/lib/hermes-hiring-profile";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { agents } from "@/db/schema";
import { DOCKER_SOCKET, isDocker } from "@/lib/docker";
import { mintAgentSetupToken, provisionHermesContainer, recordRuntimeSetup, revokeAgentSetupTokens } from "@/lib/hermes-provisioning";
import { hermesSafeName } from "@/lib/hermes-names";
import { recordAudit, SYSTEM_ACTOR, type AuditActor } from "@/lib/audit";

/** Hire an isolated worker without exposing the source worker's credentials. */
export async function hireHermesAgent(input: {
    companyId: string;
    name: string;
    role?: string;
    sourceAgentId: string;
    doctrineJson?: Record<string, string>;
    requestId?: string;
    /** Who can use it: 'inherit' copies the source's access; 'caller' leaves it to whoever hires (the dashboard asks the person). */
    accessFrom: "inherit" | "caller";
    /** Who hired it, for the activity log. */
    actor?: AuditActor;
}) {
    if (!isDocker() || !fs.existsSync(DOCKER_SOCKET)) throw new HermesHiringError("Local Hermes hiring requires Docker with its socket mounted");
    const name = input.name.trim();
    if (!name || name.length > 200) throw new HermesHiringError("Agent name must contain 1–200 characters");
    const [source] = await db.select().from(agents).where(and(
        eq(agents.id, input.sourceAgentId), eq(agents.companyId, input.companyId),
        eq(agents.provider, "hermes"), isNull(agents.deletedAt),
    )).limit(1);
    if (!source?.llmApiKeyEncrypted || !source.llmProvider) throw new HermesHiringError("Choose a Hermes agent with a stored LLM key and provider");
    const role = input.role?.trim() || "operator";
    const reserved = await reserveHermesHiringProfile({
        companyId: input.companyId, name, role, provider: "hermes", deploymentMode: "local",
        llmProvider: source.llmProvider, llmModel: source.llmModel,
        llmApiKeyEncrypted: source.llmApiKeyEncrypted, llmApiKeyVersion: source.llmApiKeyVersion,
        scopeJson: source.scopeJson,
        doctrineJson: input.doctrineJson ?? {}, status: "offline",
    }, input.requestId, input.accessFrom === "inherit" ? await inheritedHiringAccess(source) : null);
    const { agent } = reserved;
    if (!reserved.created) return retainedHermesHiringResult(agent);
    const safeName = hermesSafeName(name);
    try {
        const { rawToken, tokenHash } = await mintAgentSetupToken(input.companyId, safeName, agent.id);
        const result = await provisionHermesContainer({ agent, apiToken: rawToken, safeName, role });
        if (result.success) {
            await db.update(agents).set({ containerId: result.containerId, containerName: result.containerName }).where(eq(agents.id, agent.id));
        } else {
            // No container holds this token; a retry from Agents mints a new one.
            await revokeAgentSetupTokens(agent.id, { onlyTokenHash: tokenHash }).catch(() => 0);
        }
        await recordRuntimeSetup(agent.id, result).catch(() => undefined);
        await recordAudit({ companyId: input.companyId, actor: input.actor ?? SYSTEM_ACTOR, action: "agent.created", target: { type: "agent", id: agent.id }, after: agent });
        return { agentId: agent.id, name, access: agent.access, success: result.success, message: result.message, outputs: result.outputs };
    } catch (error) {
        return { agentId: agent.id, name, access: agent.access, success: false, message: error instanceof HermesHiringError ? error.message : "Profile created, but runtime setup could not finish. Retry this runtime from Agents.", outputs: [] };
    }
}
