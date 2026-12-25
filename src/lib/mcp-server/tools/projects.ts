import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { listProjectsForCompany, getProjectForCompany, createProjectForCompany, updateProjectForCompany } from "@/lib/projects-crud";
import { jsonResult, errorResult } from "../result";
import { ALSO_ABOUT_MAX, assertAgentMayMove, loadAlsoAbout, setAlsoAbout } from "@/lib/areas";
import { assertMcpMayReachAgent, mcpAccessForAgent, mcpMayUseCustomer, mcpMayUseProject, withVisibleHome } from "@/lib/mcp-access";
import { mcpActor } from "@/lib/audit";

export function registerProjectTools(server: McpServer, companyId: string, callerAgentId?: string | null, tokenId: string | null = null, operatorUserId: string | null = null) {
    // Every project tool runs under the bound agent's data scope (lib/mcp-access.ts).
    const access = () => mcpAccessForAgent(companyId, callerAgentId ?? null);
    const areaCaller = (scope: Awaited<ReturnType<typeof mcpAccessForAgent>>) => ({ kind: "agent" as const, access: scope, actor: mcpActor(callerAgentId, tokenId, operatorUserId) });
    const requireProject = async (projectId: string) => {
        if (!mcpMayUseProject(await access(), projectId)) throw new Error(`Project ${projectId} not found`);
    };
    server.registerTool("list_projects", {
        title: "List Projects",
        description: "List projects for this company, most recently created first.",
        inputSchema: {
            status: z.string().optional().describe("Filter by status, e.g. 'active', 'paused', 'completed'"),
            areaId: z.string().uuid().optional().describe("Only projects of this client, product or other area: filed under it or also about it"),
            limit: z.number().int().min(1).max(500).optional(),
        },
    }, async ({ status, areaId, limit }) => {
        try {
            const scope = await access();
            if (areaId && !mcpMayUseCustomer(scope, areaId)) throw new Error("Area not found");
            const rows = await listProjectsForCompany({ companyId, status, limit, areaId, projectIdFilter: scope.allowedProjectIds });
            const about = await loadAlsoAbout(companyId, areaCaller(scope), rows.map((p) => p.id));
            return jsonResult({ projects: rows.map((p) => ({ ...withVisibleHome(scope, p), alsoAbout: about.get(p.id) ?? [] })) });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("get_project", {
        title: "Get Project",
        description: "Get a single project's full detail, including its linked customer.",
        inputSchema: {
            projectId: z.string(),
        },
    }, async ({ projectId }) => {
        try {
            const scope = await access();
            const project = mcpMayUseProject(scope, projectId) ? await getProjectForCompany(companyId, projectId) : null;
            if (!project) return errorResult(new Error(`Project ${projectId} not found`));
            return jsonResult({ project: { ...withVisibleHome(scope, project), alsoAbout: (await loadAlsoAbout(companyId, areaCaller(scope), [projectId])).get(projectId) ?? [] } });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("create_project", {
        title: "Create Project",
        description: "Create a new project. A project groups tasks under a shared outcome and optional workflow rules. Reuse an existing project when the work serves the same outcome. `goal` is the short name people see on the board; put what the project is for in `description`.",
        inputSchema: {
            goal: z.string().min(1).describe("Project name shown on the board: 2-6 words, at most 60 characters, no dashes or explanations (\"Harbor Dental website relaunch\"). Longer names are split automatically and the rest is saved as a project note."),
            description: z.string().optional().describe("What the project is for, in one or two plain sentences: client, outcome, scope. Saved as a project note every agent on the project sees."),
            customerId: z.string().optional().describe("The project's home: the client, product or other area it is for (an id from list_areas). It decides who can see the project."),
            alsoAbout: z.array(z.string()).max(ALSO_ABOUT_MAX).optional().describe("Other areas it concerns: adds their notes to the work, never access"),
            leadAgentId: z.string().optional(),
            requireApprovalForDone: z.boolean().optional(),
            maxActiveAgents: z.number().int().min(1).optional(),
        },
    }, async ({ goal, description, customerId, alsoAbout, leadAgentId, requireApprovalForDone, maxActiveAgents }) => {
        try {
            if (customerId && !mcpMayUseCustomer(await access(), customerId)) throw new Error(`Customer ${customerId} not found`);
            await assertMcpMayReachAgent(companyId, await access(), leadAgentId);
            const project = await createProjectForCompany({ companyId, goal, description, createdByAgentId: callerAgentId ?? null, customerId, leadAgentId, requireApprovalForDone, maxActiveAgents, actor: mcpActor(callerAgentId, tokenId, operatorUserId) });
            const about = alsoAbout ? await setAlsoAbout(companyId, areaCaller(await access()), project.id, alsoAbout) : [];
            return jsonResult({ message: "Project created", project: { ...project, alsoAbout: about } });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("update_project", {
        title: "Update Project",
        description: "Update a project's name, status, or lead. Provide only the fields you want to change. To shorten an overlong name, pass a short `goal` and move the explanation to `description`.",
        inputSchema: {
            projectId: z.string(),
            goal: z.string().optional().describe("New short name: 2-6 words, at most 60 characters"),
            description: z.string().optional().describe("What the project is for; saved as a project note"),
            status: z.enum(["active", "paused", "killed", "completed"]).optional(),
            leadAgentId: z.string().optional(),
            customerId: z.string().nullable().optional().describe("Move it to another home area, or null for the whole company"),
            alsoAbout: z.array(z.string()).max(ALSO_ABOUT_MAX).optional().describe("Replaces the other areas it concerns"),
        },
    }, async ({ projectId, goal, description, status, leadAgentId, customerId, alsoAbout }) => {
        try {
            await requireProject(projectId);
            await assertMcpMayReachAgent(companyId, await access(), leadAgentId);
            if (customerId !== undefined) await assertAgentMayMove(companyId, await access(), projectId, customerId);
            const project = await updateProjectForCompany({ companyId, projectId, goal, description, createdByAgentId: callerAgentId ?? null, status, leadAgentId, customerId, actor: mcpActor(callerAgentId, tokenId, operatorUserId) });
            const about = alsoAbout ? await setAlsoAbout(companyId, areaCaller(await access()), projectId, alsoAbout) : undefined;
            return jsonResult({ message: "Project updated", project: about ? { ...project, alsoAbout: about } : project });
        } catch (e) {
            return errorResult(e);
        }
    });
}
