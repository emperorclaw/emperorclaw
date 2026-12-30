import { NextResponse } from "next/server";
import type { VerifyMcpTokenResult } from "./mcp";

/** The JSON error response for a failed verifyMcpToken; keeps the status and optional code. */
export function mcpAuthErrorResponse(auth: VerifyMcpTokenResult): NextResponse {
    if (!auth.error) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    return NextResponse.json({ error: auth.error, ...(auth.code ? { code: auth.code } : {}) }, { status: auth.status ?? 401 });
}
