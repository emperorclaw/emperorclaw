// HTTP glue for lib/records.ts: one error mapping for every /api route.
import { NextResponse } from "next/server";
import { RecordRefusedError, recordErrorStatus } from "@/lib/records";

export function recordErrorResponse(error: unknown): NextResponse {
    const status = recordErrorStatus(error);
    if (status === 500) {
        console.error("records route failed:", error);
        return NextResponse.json({ error: "Something went wrong" }, { status });
    }
    const message = error instanceof Error ? error.message : String(error);
    const details = error instanceof RecordRefusedError ? error.details : undefined;
    return NextResponse.json({ error: message, ...(details ?? {}) }, { status });
}

/** where=<json> query parameter (the app's filter bar), or undefined. */
export function parseJsonParam(value: string | null): unknown {
    if (!value) return undefined;
    try {
        return JSON.parse(value);
    } catch {
        return "__invalid__";
    }
}
