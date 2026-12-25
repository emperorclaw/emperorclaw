import { test } from "node:test";
import assert from "node:assert/strict";
import { BUSINESS_TYPES, MAX_WIZARD_AGENTS, TEAM_TEMPLATES, planTeam, suggestedTeams, teamPlanProblem } from "../../src/lib/onboarding-shared";
import { agentRoleTemplates, getAgentTemplate } from "../../src/lib/agent-templates";
import { draftDoctrine, draftRole } from "../../src/lib/custom-agent";

const base = { includeBoss: true, extraRoles: [], removedRoles: [], names: {} };

test("every team role and business suggestion points at something real", () => {
    const roles = new Set(agentRoleTemplates.map((t) => t.id));
    for (const t of TEAM_TEMPLATES) for (const r of t.roles) assert.ok(roles.has(r), `${t.id} uses unknown role ${r}`);
    const teams = new Set(TEAM_TEMPLATES.map((t) => t.id));
    for (const b of BUSINESS_TYPES) for (const t of b.teams) assert.ok(teams.has(t), `${b.id} suggests unknown team ${t}`);
});

test("a development team is a Boss and a developer who tests its own work", () => {
    const plan = planTeam({ ...base, teams: ["development"] });
    assert.deepEqual(plan.agents.map((a) => a.name), ["Boss", "Builder"]);
    assert.equal(plan.groups.length, 1);
    assert.equal(plan.groups[0].title, "Development team");
    assert.deepEqual(plan.groups[0].roles, ["boss", "developer"]);
});

test("teams combine; a shared role is one agent in both groups", () => {
    const plan = planTeam({ ...base, teams: ["marketing", "outreach"] });
    assert.equal(plan.agents.filter((a) => a.templateId === "content").length, 1, "one Writer");
    const groups = Object.fromEntries(plan.groups.map((g) => [g.teamId, g.roles]));
    assert.ok(groups.marketing.includes("content") && groups.outreach.includes("content"));
    assert.ok(plan.groups.every((g) => g.roles[0] === "boss"), "the Boss joins every group");
});

test("names, removals, and extras shape the plan; groups need a specialist", () => {
    const plan = planTeam({ teams: ["support"], includeBoss: true, extraRoles: ["analyst"], removedRoles: ["support"], names: { boss: "Ana" } });
    assert.deepEqual(plan.agents.map((a) => a.name), ["Ana", "Analyst"]);
    assert.equal(plan.groups.length, 0, "a team without its specialists gets no group");
    const noBoss = planTeam({ ...base, includeBoss: false, teams: ["finance"] });
    assert.deepEqual(noBoss.groups[0].roles, ["accountant", "analyst"]);
});

test("the plan is checked before anything is created", () => {
    assert.match(teamPlanProblem(planTeam({ ...base, includeBoss: false, teams: [] }))!, /at least one/);
    assert.match(teamPlanProblem(planTeam({ ...base, teams: ["development"], extraRoles: ["qa"], names: { qa: "builder" } }))!, /same name/);
    assert.match(teamPlanProblem(planTeam({ ...base, teams: ["development"], names: { developer: "  " } }))!, /needs a name/);
    const all = planTeam({ ...base, teams: TEAM_TEMPLATES.map((t) => t.id) });
    assert.ok(all.agents.length <= MAX_WIZARD_AGENTS + 1);
    assert.equal(teamPlanProblem(planTeam({ ...base, teams: ["development"] })), null);
    assert.deepEqual(suggestedTeams("software"), ["development"]);
    assert.deepEqual(suggestedTeams("unknown"), []);
});

test("agents you describe join the plan, and the chat of the team you put them in", () => {
    const plan = planTeam({ ...base, teams: ["development"], customs: [{ id: "custom-1", name: "Nora", teamId: "development" }, { id: "custom-2", name: "Leo" }] });
    assert.deepEqual(plan.agents.map((a) => a.name), ["Boss", "Builder", "Nora", "Leo"]);
    assert.deepEqual(plan.groups[0].roles, ["boss", "developer", "custom-1"]);
    assert.match(teamPlanProblem(planTeam({ ...base, teams: [], customs: [{ id: "custom-1", name: "boss" }] }))!, /same name/);
});

test("an untouched suggestion keeps its template; edits are added to it, first", () => {
    const developer = getAgentTemplate("developer")!;
    assert.equal(draftDoctrine({ templateId: "developer", name: "Builder" })["AGENTS.md"], developer.agents);
    const edited = { templateId: "developer", name: "Ada", role: "iOS engineer", brief: "Build our iPhone app in Swift." };
    const files = draftDoctrine(edited);
    assert.equal(draftRole(edited), "iOS engineer");
    assert.ok(files["AGENTS.md"].startsWith("## Your job in this company"));
    assert.ok(files["AGENTS.md"].includes("Build our iPhone app in Swift.") && files["AGENTS.md"].endsWith(developer.agents));
    assert.match(files["IDENTITY.md"], /^Name: Ada\nRole: iOS engineer\n/);
    assert.equal(files["IDENTITY.md"].match(/^Role:/gm)!.length, 1);
});

test("an agent of your own gets a full set of instructions from its description", () => {
    const files = draftDoctrine({ templateId: "custom-1", name: "Nora", role: "Event planner", brief: "Plan our meetups and find venues." });
    assert.deepEqual(Object.keys(files), ["SOUL.md", "AGENTS.md", "BOOTSTRAP.md", "IDENTITY.md"]);
    assert.ok(files["AGENTS.md"].includes("Plan our meetups and find venues."));
    assert.ok(files["AGENTS.md"].includes("without approval"));
    assert.equal(files["IDENTITY.md"], "Name: Nora\nRole: Event planner");
});
