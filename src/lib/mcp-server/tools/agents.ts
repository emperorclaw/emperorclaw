import { hireHermesAgent } from "@/lib/hire-hermes-agent";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { listAgentsForCompany, getAgentForCompany, createAgentForCompany, updateAgentForCompany } from "@/lib/agents-crud";
import { jsonResult, errorResult } from "../result";
import { mcpAccessForAgent, mcpAgentUpdateDenial, mcpMayReachAgent } from "@/lib/mcp-access";
import { computeCompanyHealth } from "@/lib/agent-health";
import { mcpActor } from "@/lib/audit";
import { NAME_MAX } from "@/lib/input-limits";
import { resolveAgentId } from "@/lib/mcp";
import { organizationForAgent } from "@/lib/organization";

export function registerAgentTools(server: McpServer, companyId: string, callerAgentId?: string | null, tokenId: string | null = null, operatorUserId: string | null = null) {
    server.registerTool("get_agent_health", {
        title: "Get Agent Health",
        description: "Health of every agent over the last 7 days: unanswered and failed messages, median response time, retries, open/overdue/done tasks, cost, and a status (healthy, attention, down, idle) with reasons. Read the reasons before acting: an agent is `down` when it is offline, but also when its LLM provider is out of credits (reason first: 'LLM provider out of credits'), which only an owner/admin topping up the provider fixes; messaging or reassigning to it will not. Includes the messages that need attention. Use it to check on the team before reporting status or reassigning work.",
        inputSchema: {
            agentId: z.string().optional().describe("Limit to one agent (id)"),
        },
    }, async ({ agentId }) => {
        try {
            const reach = (await mcpAccessForAgent(companyId, callerAgentId ?? null)).allowedAgentIds;
            if (agentId && reach && !reach.has(agentId)) throw new Error(`Agent ${agentId} not found`);
            const health = await computeCompanyHealth(companyId, agentId ? { agentIds: [agentId] } : reach ? { agentIds: [...reach] } : {});
            return jsonResult(health);
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("get_organization", {
        title: "Get Organization",
        description: "The org chart and your place in it: your manager for each team (managers), your directReports, peers, chainOfCommand up to the company leader (then the humans), the teams you belong to, and a compact tree of the whole company (tree). Use the task's team to pick which manager to report done or blocked work to. A reporting line guides coordination; it never grants permission, and you may still ask anyone you can reach.",
        inputSchema: {
            agentId: z.string().optional().describe("Whose place to show (operator connections only; an agent-bound connection always gets its own)"),
        },
    }, async ({ agentId }) => {
        try {
            const subject = callerAgentId ?? (agentId ? await resolveAgentId(companyId, agentId) : null);
            return jsonResult(await organizationForAgent(companyId, subject));
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("list_agents", {
        title: "List Agents",
        description: "List agents registered for this company, most recently created first.",
        inputSchema: {
            limit: z.number().int().min(1).max(500).optional().describe("Max agents to return (default 100, max 500)"),
        },
    }, async ({ limit }) => {
        try {
            const agents = await listAgentsForCompany({ companyId, limit, agentIdFilter: (await mcpAccessForAgent(companyId, callerAgentId ?? null)).allowedAgentIds });
            return jsonResult({ agents });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("get_agent", {
        title: "Get Agent",
        description: "Get a single agent's full record by id.",
        inputSchema: {
            agentId: z.string().describe("The agent's UUID"),
        },
    }, async ({ agentId }) => {
        try {
            const agent = mcpMayReachAgent(await mcpAccessForAgent(companyId, callerAgentId ?? null), agentId) ? await getAgentForCompany(companyId, agentId) : null;
            if (!agent) return errorResult(new Error(`Agent ${agentId} not found`));
            return jsonResult({ agent });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("create_agent", {
        title: "Create Agent",
        description: "Add an agent to this company. To get a running agent, pass deploymentMode=local and sourceAgentId: Emperor creates a Hermes worker in its own container, with its own volume and token. Without deploymentMode=local this only registers a record and nothing runs. The new agent inherits the source's model and data scope but not who can use it: it is open to everyone in the company, so do not use a source whose access is not 'everyone'. An agent's own token cannot call this. Do not build the container or a Hermes profile by hand, and do not put several agents in one container: they could read each other's files. Use this to add a new AI worker to the roster — not for the human operator's own account.",
        inputSchema: {
            deploymentMode: z.enum(["remote", "local"]).optional(),
            sourceAgentId: z.string().uuid().optional().describe("Hermes agent whose stored LLM configuration to reuse for local hiring; credentials stay server-side"),
            doctrineJson: z.record(z.string(), z.string()).optional(),
            name: z.string().min(1).max(NAME_MAX).describe("Agent display name"),
            role: z.string().optional().describe("Agent role, e.g. 'operator', 'QA', 'Growth'"),
            skillsJson: z.array(z.unknown()).optional().describe("List of skill identifiers this agent has"),
            llmProvider: z.string().optional().describe("LLM provider, e.g. 'openai', 'anthropic'"),
            llmModel: z.string().optional().describe("Specific model id, e.g. 'gpt-4o-mini'"),
        },
    }, async ({ name, role, skillsJson, llmProvider, llmModel, deploymentMode, sourceAgentId, doctrineJson }) => {
        try {
            // Agents never create agents (a new agent would be unscoped, with owner-only settings).
            if (callerAgentId) throw new Error("Access denied: agents cannot create agents");
            if (deploymentMode === "local") {
                sourceAgentId = callerAgentId || sourceAgentId;
                if (!sourceAgentId) throw new Error("sourceAgentId is required for local Hermes hiring");
                return jsonResult(await hireHermesAgent({ companyId, name, role, sourceAgentId, doctrineJson, actor: mcpActor(callerAgentId, tokenId, operatorUserId) }));
            }
            const agent = await createAgentForCompany({ companyId, name, role, skillsJson, llmProvider, llmModel, actorType: "mcp", actor: mcpActor(callerAgentId, tokenId, operatorUserId) });
            return jsonResult({ message: "Agent registered", agent });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("update_agent", {
        title: "Update Agent",
        description: "Update an existing agent's role, skills, or LLM configuration. Provide only the fields you want to change.",
        inputSchema: {
            agentId: z.string().describe("The agent's UUID"),
            name: z.string().max(NAME_MAX).optional(),
            role: z.string().optional(),
            skillsJson: z.array(z.unknown()).optional(),
            llmProvider: z.string().optional(),
            llmModel: z.string().optional(),
        },
    }, async ({ agentId, name, role, skillsJson, llmProvider, llmModel }) => {
        try {
            // A bound connection may only update its own agent, and never its model.
            const denial = await mcpAgentUpdateDenial(companyId, { agentId: callerAgentId ?? null }, agentId, { llmProvider, llmModel });
            if (denial) throw new Error(denial);
            const agent = await updateAgentForCompany({ companyId, agentId, name, role, skillsJson, llmProvider, llmModel, actor: mcpActor(callerAgentId, tokenId, operatorUserId) });
            return jsonResult({ message: "Agent updated", agent });
        } catch (e) {
            return errorResult(e);
        }
    });
}
