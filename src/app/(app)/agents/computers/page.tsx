import { redirect } from "next/navigation";
import { AuthError, requireRole } from "@/lib/roles";
import { ComputersClient } from "./computers-client";

export const dynamic = "force-dynamic";

/** The computers agents run on, next to the agents themselves (owners and admins). */
export default async function ComputersPage() {
    try {
        await requireRole("admin")();
    } catch (error) {
        if (error instanceof AuthError) redirect(error.statusCode === 401 ? "/login" : "/agents");
        throw error;
    }
    return <ComputersClient />;
}
