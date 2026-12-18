/**
 * Run one MCP tool in-process, exactly as an MCP client calling it would: the
 * same server build, so the same action permissions (gateToolsByActionPolicy),
 * module switches, input validation and access rules apply. The REST twins of
 * the collection tools (/api/mcp/records/<tool>, used by the Hermes plugin)
 * go through here so REST can never be a way around an "ask first".
 */
import { buildMcpServer } from "@/lib/mcp-server";

export type InProcessToolResult = { isError: boolean; text: string; json: unknown };

export async function callMcpToolInProcess(companyId: string, agentId: string | null, tokenId: string | null, name: string, args: Record<string, unknown>): Promise<InProcessToolResult> {
    const [{ Client }, { InMemoryTransport }] = await Promise.all([
        import("@modelcontextprotocol/sdk/client/index.js"),
        import("@modelcontextprotocol/sdk/inMemory.js"),
    ]);
    const server = await buildMcpServer(companyId, agentId, tokenId, null);
    const client = new Client({ name: "emperor-rest", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
        const result = await client.callTool({ name, arguments: args });
        const text = ((result.content as { type: string; text?: string }[] | undefined) ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
        let json: unknown = null;
        try { json = JSON.parse(text); } catch { json = { message: text }; }
        return { isError: Boolean(result.isError), text, json };
    } finally {
        await client.close().catch(() => undefined);
        await server.close().catch(() => undefined);
    }
}
