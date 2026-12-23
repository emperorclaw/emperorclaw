import { NextResponse } from "next/server";
import { companyRouteAccess } from "@/lib/company-access";
import { listPacks } from "@/lib/packs";

export async function GET() {
    const access = await companyRouteAccess("viewer", { module: "collections" });
    if (access.response) return access.response;
    const packs = await listPacks(access.ctx.companyId);
    return NextResponse.json({ packs: packs.map(({ key, version, name, description, tagline, installedVersion, collectionKeys, views }) => ({ key, version, name, description, tagline: tagline ?? null, installedVersion, collectionKeys, viewCount: views?.length ?? 0 })) });
}
