/**
 * Records next to notes in an agent's knowledge search: "Deal: Acme website
 * retainer · Negotiation — get_record <id>". Shared by the search_knowledge
 * MCP tool and GET /api/mcp/knowledge/search (Hermes), so both find the same
 * things. Nothing while the Collections module is off; only records this
 * agent may see (scope and collection access lists).
 */
import { mcpActor } from "@/lib/audit";
import { mcpAccessForAgent } from "@/lib/mcp-access";
import { loadCompanyModules } from "@/lib/modules-server";
import { searchRecordsForCaller, type RecordCaller } from "@/lib/records";

export async function recordLinesForKnowledgeSearch(companyId: string, agentId: string | null, tokenId: string | null, operatorUserId: string | null, query: string): Promise<string[]> {
    if (!query.trim() || !(await loadCompanyModules(companyId)).collections) return [];
    const caller: RecordCaller = { kind: "agent", access: await mcpAccessForAgent(companyId, agentId), actor: mcpActor(agentId, tokenId, operatorUserId), channel: "rest", tokenId };
    const hits = await searchRecordsForCaller(companyId, caller, query, 5).catch(() => []);
    return hits.map((h) => `${h.collectionName}: ${h.title}${h.stage ? ` · ${h.stage}` : ""} — get_record ${h.id}`);
}
