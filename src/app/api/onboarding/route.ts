import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { users } from "@/db/schema";
import { getValidatedServerSession } from "@/lib/auth";

type OnboardingStatus = "completed" | "dismissed" | "resume";

function isOnboardingStatus(value: unknown): value is OnboardingStatus {
    return value === "completed" || value === "dismissed" || value === "resume";
}

export async function PATCH(req: NextRequest) {
    const session = await getValidatedServerSession();
    const userId = session?.user?.id;
    if (!session || !userId) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    try {
        const body = await req.json();
        const status = body.status;
        if (!isOnboardingStatus(status)) {
            return NextResponse.json({ error: "status must be completed, dismissed or resume" }, { status: 400 });
        }

        const now = new Date();
        // "resume" opens setup again after "Set up later" or an unfinished run.
        const update =
            status === "completed"
                ? { onboardingCompletedAt: now }
                : status === "dismissed"
                    ? { onboardingDismissedAt: now }
                    : { onboardingCompletedAt: null, onboardingDismissedAt: null };

        const [user] = await db
            .update(users)
            .set(update)
            .where(eq(users.id, userId))
            .returning({
                onboardingCompletedAt: users.onboardingCompletedAt,
                onboardingDismissedAt: users.onboardingDismissedAt,
            });

        return NextResponse.json({ user });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : "Internal Server Error";
        return NextResponse.json({ error: message }, { status: 500 });
    }
}
