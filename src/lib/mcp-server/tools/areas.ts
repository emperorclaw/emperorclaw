import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ALSO_ABOUT_MAX, archiveAreaType, createArea, defineAreaType, getArea, listAreas, listAreaTypes, updateArea, type AreaCaller } from "@/lib/areas";
import { mcpActor } from "@/lib/audit";
import { mcpAccessForAgent } from "@/lib/mcp-access";
import { buildWorkContext } from "@/lib/work-context";
import { errorResult, jsonResult } from "../result";

/**
 * Areas: what the company organizes its work around (clients, its own apps,
 * locations...). Neutral names on purpose: the company picks the words. The
 * older customerId fields elsewhere are area ids.
 */
export function registerAreaTools(server: McpServer, companyId: string, callerAgentId?: string | null, tokenId: string | null = null, operatorUserId: string | null = null) {
    const caller = async (): Promise<AreaCaller> => ({ kind: "agent", access: await mcpAccessForAgent(companyId, callerAgentId ?? null), actor: mcpActor(callerAgentId, tokenId, operatorUserId) });

    server.registerTool("get_work_context", {
        title: "Get Work Context",
        description: "What to know before you start: call it with the task you are about to work on (or a project or area). Returns what the work is filed under, what it is also about, the notes to read first (with their text) and the titles of every other note written about it, to open with get_knowledge_note.",
        inputSchema: {
            taskId: z.string().uuid().optional(),
            projectId: z.string().uuid().optional(),
            areaId: z.string().uuid().optional().describe("A client, product or other area (the same id as customerId elsewhere)"),
        },
    }, async ({ taskId, projectId, areaId }) => {
        try {
            if ([taskId, projectId, areaId].filter(Boolean).length !== 1) throw new Error("Give exactly one of taskId, projectId or areaId");
            const context = await buildWorkContext(companyId, (await caller() as { access: Awaited<ReturnType<typeof mcpAccessForAgent>> }).access, { taskId, projectId, areaId });
            if (!context) throw new Error("Not found");
            return jsonResult({ context });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("list_areas", {
        title: "List Areas",
        description: "List what this company organizes its work around: its clients, products or whatever it named (see types in the answer). Use an area's id as customerId when creating projects, notes or records.",
        inputSchema: {
            type: z.string().optional().describe("Only one type, by key or name, e.g. \"client\""),
            search: z.string().optional().describe("Part of the name"),
            includeArchived: z.boolean().optional(),
            limit: z.number().int().min(1).max(500).optional(),
        },
    }, async (args) => {
        try {
            const [types, areas] = await Promise.all([listAreaTypes(companyId), listAreas(companyId, await caller(), args)]);
            return jsonResult({ types: types.map(({ key, name, pluralName }) => ({ key, name, pluralName })), areas });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("get_area", {
        title: "Get Area",
        description: "One client, product or other area: what it is about, its projects (home: true = filed under it, false = also about it) and how many notes, files and records it has.",
        inputSchema: { areaId: z.string() },
    }, async ({ areaId }) => {
        try {
            return jsonResult({ area: await getArea(companyId, await caller(), areaId) });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("create_area", {
        title: "Create Area",
        description: "Add a client, product or other area. Check list_areas first; do not add one per project or per task: an area is something the company keeps working for or on.",
        inputSchema: {
            type: z.string().optional().describe("Type key or name from list_areas; may be left out when the company has only one"),
            name: z.string(),
            about: z.string().optional().describe("Who or what it is and what everyone working on it must know, a few sentences. Saved as its About note in the Knowledge Base"),
        },
    }, async (args) => {
        try {
            return jsonResult({ message: "Created", area: await createArea(companyId, await caller(), args) });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("update_area", {
        title: "Update Area",
        description: "Rename an area, change its type or rewrite its About text. Only a person can change who has access.",
        inputSchema: {
            areaId: z.string(),
            name: z.string().optional(),
            type: z.string().optional(),
            about: z.string().optional().describe("Replaces the whole About text: read it with get_area first"),
        },
    }, async ({ areaId, ...args }) => {
        try {
            return jsonResult({ message: "Updated", area: await updateArea(companyId, await caller(), areaId, args) });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("archive_area", {
        title: "Archive Area",
        description: "Hide an area that is no longer worked on, or bring it back with archived: false. Its projects, files and records are kept.",
        inputSchema: { areaId: z.string(), archived: z.boolean().optional() },
    }, async ({ areaId, archived }) => {
        try {
            return jsonResult({ message: archived === false ? "Restored" : "Archived", area: await updateArea(companyId, await caller(), areaId, { archived: archived !== false }) });
        } catch (e) {
            return errorResult(e);
        }
    });

    server.registerTool("define_area_type", {
        title: "Define Area Type",
        description: [
            "Add a type of area in the company's own words (Locations, Cases, Services), or rename one by its key.",
            "This changes how the company is organized, so by default a person approves it first.",
            "Only for things that need their own projects, files or instructions. Anything that is just rows with fields (invoices, holidays, stock) is a collection: use define_collection.",
            `A project has one home area and can be also about up to ${ALSO_ABOUT_MAX} others.`,
        ].join(" "),
        inputSchema: {
            key: z.string().optional().describe("Of the type to change; leave out for a new one"),
            name: z.string().optional().describe("Singular, e.g. \"Location\""),
            pluralName: z.string().optional().describe("e.g. \"Locations\""),
            defaultAccess: z.enum(["everyone", "only"]).optional().describe("\"only\": each new one starts private to the people, teams and agents chosen for it"),
            archived: z.literal(true).optional().describe("Remove the type (it must have no active areas)"),
        },
    }, async ({ archived, ...args }) => {
        try {
            if (archived) {
                await archiveAreaType(companyId, await caller(), String(args.key ?? ""));
                return jsonResult({ message: "Removed" });
            }
            return jsonResult({ message: "Saved", type: await defineAreaType(companyId, await caller(), args) });
        } catch (e) {
            return errorResult(e);
        }
    });
}
