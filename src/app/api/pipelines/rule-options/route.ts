export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { listAreaTypes } from "@/lib/areas";
import { ruleLists } from "@/lib/automation-rules";
import { companyRouteAccess } from "@/lib/company-access";
import { getScopedAgentIds, isRestrictedMember } from "@/lib/member-scope";
import { memberRecordCaller, recordPageNames } from "@/lib/records";

/** What the "New automation" form can offer this person: lists with their dates and stages, who can do it, and types of area. */
export async function GET() {
    const access = await companyRouteAccess("member", { module: "automations" });
    if (access.response) return access.response;
    const { ctx } = access;
    const [lists, types, names] = await Promise.all([
        ruleLists(ctx.companyId, memberRecordCaller(ctx)),
        listAreaTypes(ctx.companyId),
        recordPageNames(ctx.companyId, ctx, null, []),
    ]);
    const agentIds = getScopedAgentIds(ctx.scope);
    const restricted = isRestrictedMember(ctx.scope);
    return NextResponse.json({
        lists: lists.map((list) => ({
            key: list.key, name: list.name, pluralName: list.pluralName,
            dates: list.fields.filter((f) => f.type === "date" && !f.hidden).map((f) => ({ key: f.key, label: f.label })),
            stages: list.fields.find((f) => f.key === list.stageField)?.options?.map((o) => ({ value: o.value, label: o.label })) ?? [],
        })),
        types: types.map(({ key, name, pluralName, named }) => ({ key, name, pluralName, named })),
        areas: names.customers,
        people: names.people.filter((p) => p.type === "agent" ? !agentIds || agentIds.includes(p.id) : !restricted || p.id === ctx.userId),
        areaRequired: restricted,
    });
}
