"use client";

import Link from "next/link";
import { createClientRequestId } from "@/lib/client-request-id";
import { useRouter } from "next/navigation";
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useTranslations } from "next-intl";
import {
    IconArrowLeft, IconArrowRight, IconChevronRight, IconBook2, IconBuilding, IconCheck, IconCircleCheck, IconCpu,
    IconDeviceDesktop, IconPlugConnected, IconExternalLink, IconKey, IconLoader2, IconMessage, IconPencil, IconPlus, IconRocket, IconSparkles, IconUsersGroup, IconAlertTriangle, IconX,
} from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { HermesImageProgress } from "@/components/hermes-image-progress";
import { SampleClientOffer } from "@/components/sample-client";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { Input } from "@/components/ui/input";
import { EMPTY_WORK_SETTINGS, loadWorkSettings, saveWorkSettings, SetupWorkOptions, withLocalTimeZone, type WorkSettings } from "@/components/setup-work-step";
import { SetupAgentDialog, type EditableAgent } from "@/components/setup-agent-dialog";
import { SetupLaunchStage, type WakeState } from "@/components/setup-launch-stage";
import type { WorkTerms } from "@/lib/modules";
import { agentRoleTemplates, getAgentTemplate } from "@/lib/agent-templates";
import { draftDoctrine, draftRole, type AgentDraft } from "@/lib/custom-agent";
import { BUSINESS_TYPES, COMFORTABLE_AGENT_COUNT, DEFAULT_AGENT_NAMES, MAX_WIZARD_AGENTS, TEAM_TEMPLATES, planTeam, suggestedPacks, suggestedWork, suggestedTeams, teamPlanProblemKind, templateForBusinessType, type PlannedGroup } from "@/lib/onboarding-shared";
import { cn } from "@/lib/utils";
import { CharacterAvatar } from "@/components/character/character-avatar";
import { deriveAppearance } from "@/lib/character/model";
import { CUSTOM_LLM_PROVIDER, normalizeLlmBaseUrl } from "@/lib/llm-endpoint";
import { ConnectHostDialog } from "@/components/runtime-hosts/connect-host-dialog";

/**
 * First-run setup, modelled on an OS setup assistant: one focused screen per
 * decision, a step rail showing where you are, and nothing else on screen.
 * Company (with the packs suggested for its kind) → AI model (a key is
 * required: without it no agent can answer) → your team, shown as the
 * characters that will work here → launch, where they wake up one by one and
 * the lead agent's first job is documenting the company in the Knowledge base
 * while you watch. Without a way to start agents here, the model step offers
 * connecting a computer. Your name is asked with the team, before launch, so
 * it is saved before the org chart is built: you sit at its top, above the
 * lead agent, and agents escalate to you by name.
 */

type Step = "welcome" | "company" | "model" | "team" | "launch";
type PackRow = { key: string; name: string; description: string; tagline?: string | null; installedVersion: number | null };
type KeyState = { status: "idle" | "checking" | "ok" | "bad" | "unknown"; message: string };
type Member = { templateId: string; name: string };
type Created = { name: string; agentId: string | null; success: boolean; message: string; templateId: string; role?: string; reused?: boolean };
type AgentRow = { id: string; name: string; status: string; lastSeenAt: string | null; role?: string | null; createdAt?: string };
type DocProgress = { taskId: string; state: string; agentId: string | null; taskUrl: string; notesTouched: string[]; totalNotes: number };

// Provider names are brands (never translated); the custom endpoint's label and the hints are messages.
const PROVIDERS = [
    { id: "openrouter", copy: "openrouter", label: "OpenRouter", keyUrl: "https://openrouter.ai/keys", defaultModel: "nvidia/nemotron-3-ultra-550b-a55b:free" },
    { id: "anthropic", copy: "anthropic", label: "Anthropic", keyUrl: "https://console.anthropic.com/settings/keys", defaultModel: "claude-sonnet-5-5" },
    { id: "openai", copy: "openai", label: "OpenAI", keyUrl: "https://platform.openai.com/api-keys", defaultModel: "" },
    { id: "deepseek", copy: "deepseek", label: "DeepSeek", keyUrl: "https://platform.deepseek.com/api_keys", defaultModel: "" },
    { id: CUSTOM_LLM_PROVIDER, copy: "custom", label: null, keyUrl: "", defaultModel: "" },
] as const;

const STEPS: { id: Step; icon: typeof IconBuilding }[] = [
    { id: "welcome", icon: IconSparkles },
    { id: "company", icon: IconBuilding },
    { id: "model", icon: IconCpu },
    { id: "team", icon: IconUsersGroup },
    { id: "launch", icon: IconRocket },
];

/** A key's prefix names its provider, so pasting one picks the right card. */
const KEY_PREFIX_PROVIDERS = [["sk-or-", "openrouter"], ["sk-ant-", "anthropic"], ["sk-proj-", "openai"]] as const;

/**
 * One id per role, made before hiring. The agent is created with this id and
 * its character is drawn from it, so the faces shown here are the ones that
 * later work on Home. Ids are drawn until teammates have different colours.
 */
function reserveAgentIds(): Record<string, string> {
    const used = new Set<number>();
    return Object.fromEntries(agentRoleTemplates.map((role) => {
        let id = createClientRequestId();
        for (let tries = 0; tries < 40 && used.has(deriveAppearance(id).hue); tries++) id = createClientRequestId();
        used.add(deriveAppearance(id).hue);
        return [role.id, id];
    }));
}

/** What a runtime that could not reach Docker reports. */
const DOCKER_DOWN = /ECONNREFUSED|ENOENT|docker(d)? (daemon|is not|isn.t)|docker\.sock/i;

/** The characters that greet you: the lead in the middle. */
const WELCOME_ROLES = ["seo", "developer", "boss", "content", "support"] as const;

const subscribeNothing = () => () => {};

const STARTUP_GRACE_MS = 3 * 60 * 1000;
/** Technical examples shown as placeholders: a URL and API key prefixes, never translated. */
const CUSTOM_BASE_URL_EXAMPLE = "http://host.docker.internal:11434/v1";
const KEY_PREFIX_HINTS = { openrouter: "sk-or-v1-…", other: "sk-…" };

export function SetupWizard({ initialCompanyName, initialBusinessType = "", profileComplete, hasAgents: hasAgentsNow, offerSampleClient = false }: { initialCompanyName: string; initialBusinessType?: string; profileComplete: boolean; hasAgents: boolean; offerSampleClient?: boolean }) {
    const t = useTranslations("onboarding.wizard");
    const tBusiness = useTranslations("onboarding.businessTypes");
    const tTeams = useTranslations("agents.easySetup.teams");
    const tSetup = useTranslations("agents.easySetup");
    const tRoles = useTranslations("agents.roles.templates");
    const router = useRouter();
    // Rendered into <body>: page containers create stacking contexts that would
    // let the mobile tab bar and other fixed chrome show through the assistant.
    const inBrowser = useSyncExternalStore(subscribeNothing, () => true, () => false);
    // The mode is fixed when the wizard opens. The launch saves agents before
    // their runtimes start, and the dashboard refreshes every few seconds: a
    // live `hasAgents` flipped a running launch into the profile-only flow.
    // Agents but no profile: only the company step. Agents and a profile: a
    // launch that was interrupted (reload), resumed on the launch step.
    const [hasAgents] = useState(hasAgentsNow && !profileComplete);
    const [resumingLaunch] = useState(hasAgentsNow && profileComplete);
    const [step, setStepNow] = useState<Step>(resumingLaunch ? "launch" : "welcome");
    // Screens slide in from the side you are heading to.
    const [forward, setForward] = useState(true);
    const setStep = (next: Step) => {
        setForward(STEPS.findIndex((s) => s.id === next) >= STEPS.findIndex((s) => s.id === step));
        setStepNow(next);
    };
    const [hidden, setHidden] = useState(false);
    const [showSampleOffer] = useState(offerSampleClient);
    const [error, setError] = useState("");

    // Company
    const [companyName, setCompanyName] = useState(initialCompanyName);
    // The name given at sign-up is shown, not asked again; "Change" edits it.
    const [editingName, setEditingName] = useState(initialCompanyName.trim().length < 2);
    const [whatYouDo, setWhatYouDo] = useState("");
    const [businessType, setBusinessType] = useState<string>(initialBusinessType);
    const [website, setWebsite] = useState("");
    const [houseRules, setHouseRules] = useState("");
    const [documentIt, setDocumentIt] = useState(true);
    // Which modules the company starts with follows from its kind (Settings → Modules changes it).
    const template = templateForBusinessType(businessType);
    // Work is grouped by client, by the company's own products, or both. Suggested until the person picks.
    const [pickedWork, setPickedWork] = useState<WorkTerms | "own" | null>(null);
    const [ownWords, setOwnWords] = useState({ one: "", many: "" });
    const worksFor: WorkTerms | "own" = pickedWork ?? suggestedWork(businessType);
    const [productNames, setProductNames] = useState("");

    // Starter packs: suggested for the kind of company until the person picks.
    const [packs, setPacks] = useState<PackRow[] | null>(null);
    const [pickedPacks, setPickedPacks] = useState<string[]>(() => suggestedPacks(initialBusinessType));
    const packsTouched = useRef(false);
    const [choosingPacks, setChoosingPacks] = useState(false);
    const [installingPacks, setInstallingPacks] = useState<string | null>(null);
    const [hostOpen, setHostOpen] = useState(false);
    const [savingProfile, setSavingProfile] = useState(false);

    // Model
    const [available, setAvailable] = useState<boolean | null>(null);
    const [unavailableReason, setUnavailableReason] = useState("");
    const [provider, setProvider] = useState<string>(PROVIDERS[0].id);
    const [apiKey, setApiKey] = useState("");
    const [model, setModel] = useState<string>(PROVIDERS[0].defaultModel);
    const [baseUrl, setBaseUrl] = useState("");
    const [showModel, setShowModel] = useState(false);
    const [keyState, setKeyState] = useState<KeyState>({ status: "idle", message: "" });

    // Team: choose team templates (any mix), then confirm names.
    const [teams, setTeams] = useState<string[]>(() => suggestedTeams(initialBusinessType));
    const [includeBoss, setIncludeBoss] = useState(true);
    const [extraRoles, setExtraRoles] = useState<string[]>([]);
    const [removedRoles, setRemovedRoles] = useState<string[]>([]);
    const [names, setNames] = useState<Record<string, string>>({});
    // What the person changed about a suggested agent, by role; and the agents they described themselves.
    const [edits, setEdits] = useState<Record<string, { role?: string; brief?: string }>>({});
    const [customs, setCustoms] = useState<{ id: string; name: string; role: string; brief: string; teamId: string | null }[]>([]);
    const customCount = useRef(0);
    const [editing, setEditing] = useState<EditableAgent | "add" | null>(null);
    const teamTouched = useRef(false);
    // An agent whose team was dropped stays, outside any team chat.
    const plan = useMemo(() => planTeam({ teams, includeBoss, extraRoles, removedRoles, names, customs }), [teams, includeBoss, extraRoles, removedRoles, names, customs]);
    const team: Member[] = plan.agents;
    const [agentIds, setAgentIds] = useState(reserveAgentIds);
    const groupRequestIds = useRef(new Map<string, string>());
    const [groupBusy, setGroupBusy] = useState(false);
    const [groupsMade, setGroupsMade] = useState<{ title: string; icon: string; ok: boolean; members: string[] }[]>([]);

    // How you work: optional, saved through the Settings APIs before launch.
    const [workInitial, setWorkInitial] = useState<WorkSettings | null>(null);
    const [work, setWork] = useState<WorkSettings>(EMPTY_WORK_SETTINGS);
    // Put the person above the lead agent when the chart is first built (their saved profile has a name).
    const [placeMeOnTop, setPlaceMeOnTop] = useState(false);

    // Launch
    const [launching, setLaunching] = useState(false);
    const [created, setCreated] = useState<Created[] | null>(null);
    const [roster, setRoster] = useState<AgentRow[]>([]);
    const [launchedAt, setLaunchedAt] = useState<number | null>(null);
    const [retrying, setRetrying] = useState<string | null>(null);
    const [doc, setDoc] = useState<DocProgress | null>(null);
    const docStarted = useRef(false);
    const [, setTick] = useState(0);

    const providerInfo = PROVIDERS.find((p) => p.id === provider) ?? PROVIDERS[0];
    const providerLabel = (p: (typeof PROVIDERS)[number]) => p.label ?? tSetup("customEndpoint");
    const customEndpoint = provider === CUSTOM_LLM_PROVIDER;
    const baseUrlCheck = customEndpoint && baseUrl.trim() ? normalizeLlmBaseUrl(baseUrl) : null;
    // A custom endpoint needs its URL and model; the key is optional (local servers have none).
    const modelReady = customEndpoint ? Boolean(baseUrlCheck?.ok) && Boolean(model.trim()) : Boolean(apiKey.trim());
    const stepIndex = STEPS.findIndex((s) => s.id === step);

    const checkAvailability = useCallback(async () => {
        try {
            const res = await fetch("/api/agents/easy-setup", { cache: "no-store" });
            const data = await res.json();
            setAvailable(Boolean(data.available));
            setUnavailableReason(data.reason || "");
        } catch {
            setAvailable(false); setUnavailableReason(t("availabilityCheckFailed"));
        }
    }, [t]);
    useEffect(() => { void checkAvailability(); }, [checkAvailability]);

    // Resuming a launch after a reload: the agents already exist, so watch them
    // come online (with Retry) and hand the lead its first job, as before.
    useEffect(() => {
        if (!resumingLaunch) return;
        let cancelled = false;
        void (async () => {
            const data = await fetch("/api/agents", { cache: "no-store" }).then((r) => r.json()).catch(() => null) as { agents?: AgentRow[] } | null;
            if (cancelled || !data?.agents?.length) return;
            const rows = data.agents.map((a) => ({ ...a, templateId: agentRoleTemplates.find((t) => t.title === a.role)?.id ?? a.id }))
                .sort((a, b) => (a.templateId === "boss" ? -1 : b.templateId === "boss" ? 1 : (a.createdAt ?? "").localeCompare(b.createdAt ?? "")));
            setRoster(data.agents);
            setCreated(rows.map((a) => ({ name: a.name, agentId: a.id, success: true, message: "", templateId: a.templateId, role: a.role ?? undefined })));
            setLaunchedAt(Math.min(...rows.map((a) => (a.createdAt ? Date.parse(a.createdAt) : Date.now()))));
        })();
        return () => { cancelled = true; };
    }, [resumingLaunch]);

    // Suggest teams and packs for the kind of company, until the operator edits them.
    const pickBusinessType = (type: string) => {
        setBusinessType(type);
        if (!teamTouched.current) setTeams(suggestedTeams(type));
        if (!packsTouched.current) setPickedPacks(suggestedPacks(type));
    };

    // The pack list (names and what each adds) comes from the server.
    useEffect(() => {
        if (step !== "company" || hasAgents || packs) return;
        let cancelled = false;
        void fetch("/api/packs", { cache: "no-store" }).then((r) => (r.ok ? r.json() : { packs: [] })).then((data: { packs?: PackRow[] }) => {
            if (!cancelled) setPacks(data.packs ?? []);
        }).catch(() => { if (!cancelled) setPacks([]); });
        return () => { cancelled = true; };
    }, [step, hasAgents, packs]);

    const togglePack = (key: string) => {
        packsTouched.current = true;
        setPickedPacks((current) => (current.includes(key) ? current.filter((k) => k !== key) : [...current, key]));
    };

    // Install the picked packs one by one (each brings what it requires). A
    // failed pack never blocks setup: it can be installed later from Collections.
    const installPacks = async () => {
        const todo = (packs ?? []).filter((p) => pickedPacks.includes(p.key) && p.installedVersion === null);
        const failed: string[] = [];
        for (const pack of todo) {
            setInstallingPacks(pack.name);
            const res = await fetch(`/api/packs/${encodeURIComponent(pack.key)}`, { method: "POST" }).catch(() => null);
            if (!res?.ok) failed.push(pack.name);
        }
        setInstallingPacks(null);
        if (todo.length) setPacks(null);
        if (failed.length) setError(t("packs.failed", { names: failed.join(", ") }));
    };

    const finish = useCallback(async (status: "completed" | "dismissed") => {
        await fetch("/api/onboarding", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status }) }).catch(() => null);
    }, []);

    const setUpLater = async () => {
        await finish("dismissed");
        setHidden(true);
        router.refresh();
    };

    // ── Company ──────────────────────────────────────────────────────────────
    const companyValid = companyName.trim().length >= 2 && whatYouDo.trim().length >= 10;
    const saveCompany = async () => {
        setSavingProfile(true);
        setError("");
        try {
            const res = await fetch("/api/onboarding/profile", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ companyName, whatYouDo, businessType, website, houseRules }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || t("saveCompanyFailed"));
            if (!hasAgents) {
                // A template only sets the starting modules; it changes nothing else.
                const applied = await fetch("/api/settings/modules", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ template }) });
                if (!applied.ok) throw new Error((await applied.json().catch(() => ({}))).error || t("saveModulesFailed"));
                const grouped = await fetch("/api/settings/modules", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ modules: { customers: worksFor === "client" || worksFor === "both", products: worksFor === "product" || worksFor === "both" } }) });
                if (!grouped.ok) throw new Error((await grouped.json().catch(() => ({}))).error || t("saveModulesFailed"));
                if (worksFor === "own" && ownWords.one.trim()) {
                    const added = await fetch("/api/area-types", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: ownWords.one, ...(ownWords.many.trim() ? { pluralName: ownWords.many } : {}) }) });
                    // The same word again (they went back a step) answers 409, which is fine.
                    if (!added.ok && added.status !== 409) throw new Error((await added.json().catch(() => ({}))).error || t("saveModulesFailed"));
                }
                if (worksFor === "product" || worksFor === "both") {
                    const names = [...new Set(productNames.split(/[,，\n]/).map((n) => n.trim()).filter(Boolean))].slice(0, 12);
                    // One that exists already (the person went back a step) answers 409, which is fine.
                    await Promise.all(names.map((name) => fetch("/api/customers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "product", name }) }).catch(() => null)));
                }
            }
            if (hasAgents) {
                await finish("completed");
                setHidden(true);
                router.refresh();
                return;
            }
            await installPacks();
            setStep("model");
        } catch (e) {
            setError(e instanceof Error ? e.message : t("saveCompanyFailed"));
        } finally {
            setSavingProfile(false);
        }
    };

    // ── Model ────────────────────────────────────────────────────────────────
    const pickProvider = (id: string) => {
        setProvider(id);
        setModel(PROVIDERS.find((p) => p.id === id)?.defaultModel ?? "");
        setKeyState({ status: "idle", message: "" });
    };
    const typeKey = (value: string) => {
        setApiKey(value);
        setKeyState({ status: "idle", message: "" });
        const match = KEY_PREFIX_PROVIDERS.find(([prefix]) => value.trim().startsWith(prefix))?.[1];
        if (match && match !== provider && !customEndpoint) pickProvider(match);
    };
    const checkKey = async () => {
        if (keyState.status === "unknown") { setStep("team"); return; } // second click: continue anyway
        setKeyState({ status: "checking", message: "" });
        try {
            const res = await fetch("/api/onboarding/validate-key", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider, apiKey, ...(customEndpoint ? { baseUrl, model } : {}) }) });
            const data = await res.json();
            if (data.ok === true) { setKeyState({ status: "ok", message: data.detail || t("keyWorks") }); setStep("team"); }
            else if (data.ok === false) setKeyState({ status: "bad", message: data.error });
            else setKeyState({ status: "unknown", message: data.error || t("keyCheckFailed") });
        } catch {
            setKeyState({ status: "unknown", message: t("keyCheckUnreachable") });
        }
    };

    // ── Team ─────────────────────────────────────────────────────────────────
    const touch = () => { teamTouched.current = true; };
    const toggleTeam = (id: string) => {
        touch();
        setTeams((current) => (current.includes(id) ? current.filter((t) => t !== id) : [...current, id]));
        // Choosing a team brings back any of its roles you had removed.
        const roles = TEAM_TEMPLATES.find((t) => t.id === id)?.roles ?? [];
        setRemovedRoles((current) => current.filter((r) => !(roles as readonly string[]).includes(r)));
    };
    const removeRole = (role: string) => {
        touch();
        setCustoms((current) => current.filter((c) => c.id !== role));
        if (role === "boss") setIncludeBoss(false);
        setExtraRoles((current) => current.filter((r) => r !== role));
        setRemovedRoles((current) => (current.includes(role) || !getAgentTemplate(role) ? current : [...current, role]));
    };
    const addRole = (role: string) => {
        if (!role) return;
        touch();
        if (role === "boss") setIncludeBoss(true);
        setRemovedRoles((current) => current.filter((r) => r !== role));
        setExtraRoles((current) => (current.includes(role) ? current : [...current, role]));
    };
    /** A member as the person sees it: their own words where they changed something, else the suggestion's. */
    const memberView = (member: Member): EditableAgent => {
        const custom = customs.find((c) => c.id === member.templateId);
        const base = { key: member.templateId, agentId: agentIds[member.templateId], name: member.name };
        if (custom) return { ...base, role: custom.role, brief: custom.brief, teamId: custom.teamId, custom: true, suggested: null };
        const id = member.templateId as "boss";
        const suggested = { name: DEFAULT_AGENT_NAMES[id] ?? id, role: tRoles(`${id}.title`), brief: tRoles(`${id}.description`) };
        const edit = edits[id];
        return { ...base, role: edit?.role ?? suggested.role, brief: edit?.brief ?? suggested.brief, teamId: null, custom: false, suggested };
    };
    const saveMember = (agent: EditableAgent) => {
        touch();
        if (agent.custom) {
            const id = agent.key || `custom-${++customCount.current}`;
            const row = { id, name: agent.name.trim(), role: agent.role.trim(), brief: agent.brief.trim(), teamId: agent.teamId };
            setCustoms((current) => (current.some((c) => c.id === id) ? current.map((c) => (c.id === id ? row : c)) : [...current, row]));
            setAgentIds((current) => ({ ...current, [id]: agent.agentId }));
            return;
        }
        const { key, suggested } = agent;
        setNames((current) => ({ ...current, [key]: agent.name.trim() }));
        // Only what differs is kept, so an untouched suggestion keeps its full template.
        setEdits((current) => ({ ...current, [key]: { role: agent.role.trim() === suggested?.role ? undefined : agent.role.trim(), brief: agent.brief.trim() === suggested?.brief ? undefined : agent.brief.trim() } }));
        setAgentIds((current) => ({ ...current, [key]: agent.agentId }));
    };
    const draftOf = (member: Member): AgentDraft => {
        const custom = customs.find((c) => c.id === member.templateId);
        return { templateId: member.templateId, name: member.name, ...(custom ? { role: custom.role, brief: custom.brief } : edits[member.templateId]) };
    };
    const planProblemKind = teamPlanProblemKind(plan);
    const planProblem = planProblemKind ? t(`planProblems.${planProblemKind}`, { max: MAX_WIZARD_AGENTS }) : null;
    const teamValid = !planProblem;
    const addable = agentRoleTemplates.filter((t) => !team.some((m) => m.templateId === t.id));

    // ── Your name and how you work ─────────────────────────────────────────────────────────
    useEffect(() => {
        if (step !== "team" || workInitial) return;
        let cancelled = false;
        // Setup is for owners and admins, so every setting here is theirs to change.
        void loadWorkSettings(true).then((loaded) => {
            if (cancelled) return;
            setWorkInitial(loaded);
            setWork(withLocalTimeZone(loaded));
        });
        return () => { cancelled = true; };
    }, [step, workInitial]);

    // ── Launch ───────────────────────────────────────────────────────────────
    const launch = async () => {
        if (launching) return;
        setStep("launch");
        setLaunching(true);
        setError("");
        try {
            let onTop = false;
            if (workInitial) {
                const saved = await saveWorkSettings(workInitial, work);
                onTop = saved.named;
                setPlaceMeOnTop(onTop);
                if (!saved.ok) setError(t("work.saveFailed"));
            }
            // The lead goes first: it gets the documentation job.
            const ordered = [...team].sort((a, b) => (a.templateId === "boss" ? -1 : b.templateId === "boss" ? 1 : 0));
            const previousByRole = new Map((created ?? []).filter(result => result.agentId).map(result => [result.templateId, result]));
            const requested = ordered.filter(member => !previousByRole.has(member.templateId));
            const res = requested.length ? await fetch("/api/agents/easy-setup", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    sourceAgentId: created?.find(result => result.agentId)?.agentId || undefined,
                    llmProvider: provider,
                    llmApiKey: apiKey,
                    llmModel: model.trim() || undefined,
                    llmBaseUrl: customEndpoint ? baseUrl.trim() : undefined,
                    agents: requested.map((m) => ({ requestId: agentIds[m.templateId], name: m.name.trim(), role: draftRole(draftOf(m)), doctrineJson: draftDoctrine(draftOf(m)) })),
                }),
            }) : null;
            const data = res ? await res.json().catch(() => ({})) : { results: [] };
            if (res && !res.ok) throw new Error(data.error || t("createAgentsFailed"));
            const returnedByRole = new Map<string, Created>(requested.map((member, index) => [member.templateId, {
                ...(data.results?.[index] ?? { name: member.name, agentId: null, success: false, message: t("noResult") }), templateId: member.templateId, role: memberView(member).role,
            }]));
            const results = ordered.map(member => previousByRole.get(member.templateId) ?? returnedByRole.get(member.templateId)!);
            setCreated(results);
            setLaunchedAt(Date.now());
            if (results.some((r) => r.success && r.agentId)) setApiKey("");
            await createGroups(plan.groups, results, onTop);
            router.refresh();
        } catch (e) {
            setError(e instanceof Error ? e.message : t("createAgentsFailed"));
        } finally {
            setLaunching(false);
        }
    };

    // One group chat per chosen team, with its agents and the Boss; you are
    // added as its creator. A failed group never blocks the agents.
    const createGroups = async (groups: PlannedGroup[], results: Created[], onTop: boolean) => {
        if (groupBusy) return;
        setGroupBusy(true);
        try {
            const byRole = new Map(results.filter(result => result.agentId).map(result => [result.templateId, result]));
            const teamIds: string[] = [];
            const coordinators = new Set<string>();
            const made: { title: string; icon: string; ok: boolean; members: string[] }[] = [];
            for (const group of groups) {
                const members = group.roles.map(role => byRole.get(role)).filter((member): member is Created => Boolean(member));
                if (members.length !== group.roles.length) {
                    made.push({ title: group.title, icon: group.icon, ok: false, members: members.map(member => member.name) });
                    continue;
                }
                // A distinct coordinator per team when possible: each AI team leader leads one team on the chart.
                const specialists = members.filter(member => member.templateId !== "boss" && member.agentId);
                const coordinatorId = (specialists.find(member => !coordinators.has(member.agentId!)) ?? specialists[0])?.agentId;
                if (!coordinatorId) continue;
                coordinators.add(coordinatorId);
                if (!groupRequestIds.current.has(group.teamId)) groupRequestIds.current.set(group.teamId, createClientRequestId());
                const response = await fetch("/api/groups", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
                    requestId: groupRequestIds.current.get(group.teamId), title: group.title, description: group.description, icon: group.icon,
                    agentIds: members.map(member => member.agentId), coordinator: { kind: "agent", id: coordinatorId },
                }) }).catch(() => null);
                const data = response?.ok ? await response.json().catch(() => null) : null;
                if (data?.group?.id) teamIds.push(data.group.id);
                made.push({ title: group.title, icon: group.icon, ok: Boolean(data?.group?.id), members: members.map(member => member.name) });
            }
            // Build the reporting tree: the Boss leads the company, each team sits
            // under it with its coordinator as team leader and its other agents
            // below. Only adds to a chart someone already edited.
            const leaderId = byRole.get("boss")?.agentId ?? results.find(result => result.agentId)?.agentId;
            let reportingFailed = false;
            let notPlaced = false;
            for (const teamId of teamIds) {
                const response = await fetch("/api/organization/teams", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ teamId, rootAgentId: leaderId, placeMeOnTop: onTop }) }).catch(() => null);
                if (!response?.ok) reportingFailed = true;
                else if ((await response.json().catch(() => ({}))).onChart !== true) notPlaced = true;
            }
            if (reportingFailed) setError(t("reportingRetry"));
            else if (notPlaced) setError(t("reportingNotPlaced"));
            setGroupsMade(made);
        } finally {
            setGroupBusy(false);
        }
    };

    // Watch the new agents come online, and the documentation job.
    useEffect(() => {
        if (step !== "launch" || (!created && !launching)) return;
        let cancelled = false;
        const poll = async () => {
            try {
                const res = await fetch("/api/agents", { cache: "no-store" });
                const data = await res.json();
                if (!cancelled) setRoster(data.agents || []);
                if (doc?.taskId) {
                    const p = await fetch(`/api/onboarding/document?taskId=${doc.taskId}`, { cache: "no-store" }).then((r) => r.json()).catch(() => null);
                    if (!cancelled && p?.progress) setDoc(p.progress);
                }
            } catch { /* keep polling */ }
            if (!cancelled) setTick((t) => t + 1);
        };
        void poll();
        const id = window.setInterval(poll, 2500);
        return () => { cancelled = true; window.clearInterval(id); };
    }, [step, created, launching, doc?.taskId]);

    const isOnline = (agentId: string | null) => {
        const row = roster.find((a) => a.id === agentId);
        return row?.status === "online" && Boolean(row.lastSeenAt);
    };
    const lead = created?.find((r) => r.agentId) ?? null;
    const online = Boolean(lead && isOnline(lead.agentId));
    // Before the hire answers, the team you chose; after it, what was really created.
    const crew: (Created & { hired: boolean })[] = created
        ? created.map((r) => ({ ...r, hired: true }))
        : [...team].sort((a, b) => Number(b.templateId === "boss") - Number(a.templateId === "boss"))
            .map((m) => ({ name: m.name, agentId: agentIds[m.templateId], success: true, message: "", templateId: m.templateId, role: memberView(m).role, hired: false }));
    const offlineTooLong = Boolean(launchedAt && Date.now() - launchedAt > STARTUP_GRACE_MS);

    useEffect(() => {
        if (!online || !lead?.agentId || !documentIt || docStarted.current) return;
        docStarted.current = true;
        void (async () => {
            const res = await fetch("/api/onboarding/document", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentId: lead.agentId, website }) });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.progress) setDoc(data.progress);
            else docStarted.current = false;
        })();
    }, [online, lead?.agentId, documentIt, website]);

    const retryRuntime = async (agentId: string) => {
        setRetrying(agentId);
        try {
            const response = await fetch(`/api/agents/${agentId}/recreate-runtime`, { method: "POST" });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data.success) throw new Error(data.error || data.message || t("restartFailed"));
            setCreated(previous => previous?.map(result => result.agentId === agentId ? { ...result, success: true, message: data.message } : result) ?? null);
            setLaunchedAt(Date.now());
            return true;
        } catch (error) {
            // The card below explains a runtime that did not start; keep its reason current.
            const message = error instanceof Error ? error.message : t("restartFailed");
            setCreated(previous => previous?.map(result => result.agentId === agentId ? { ...result, success: false, message } : result) ?? null);
            return false;
        } finally {
            setRetrying(null);
        }
    };

    // Agents that were created but whose runtime did not start.
    const stalled = (created ?? []).filter((r) => !r.success && !isOnline(r.agentId));
    const stallReasons = [...new Set(stalled.map((r) => r.message).filter(Boolean))];
    const nobodyStarted = Boolean(created?.length) && stalled.length === created?.length;
    const retryStalled = async () => {
        setError("");
        for (const r of stalled) if (r.agentId && !(await retryRuntime(r.agentId))) return;
    };

    const openDirectChat = async () => {
        if (!lead?.agentId) return;
        await finish("completed");
        router.push(`/messages?agent=${lead.agentId}`);
    };
    const goToDashboard = async () => {
        await finish("completed");
        setHidden(true);
        router.refresh();
    };

    const docLabel = useMemo(() => {
        if (!lead) return "";
        if (!doc) return online ? t("doc.handingOver") : t("doc.startsWhenOnline", { name: lead.name });
        if (doc.state === "done") return t("doc.done", { count: doc.notesTouched.length });
        if (doc.state === "inbox") return t("doc.waiting", { name: lead.name });
        return doc.notesTouched.length ? t("doc.writing", { notes: doc.notesTouched.slice(0, 4).join(", ") }) : t("doc.reading", { name: lead.name });
    }, [doc, lead, online, t]);

    if (hidden || !inBrowser) return null;

    const stepsShown = hasAgents ? STEPS.filter((s) => s.id === "welcome" || s.id === "company") : STEPS;
    // Without a way to start agents here, the model step is about connecting agents instead.
    // Nothing was hired at all (the request itself failed): offer a retry or another place to run agents.
    const launchFailed = step === "launch" && !launching && !created && Boolean(error);
    const stepLabel = (id: Step) => (id === "model" && available === false ? "connect" : id);
    const packList = packs ?? [];
    const packsShown = packList.filter((p) => pickedPacks.includes(p.key) || p.installedVersion !== null);

    return createPortal(
        <div data-setup-wizard role="dialog" aria-modal="true" aria-labelledby="setup-title" className="fixed inset-0 z-[200] flex items-center justify-center bg-background/80 p-0 backdrop-blur-md sm:p-6">
            <div className="flex h-full w-full max-w-5xl flex-col overflow-hidden border-border bg-background shadow-2xl sm:h-[min(760px,100%)] sm:flex-row sm:rounded-3xl sm:border">
                {/* Step rail */}
                <aside className="hidden w-60 shrink-0 flex-col border-r border-border bg-muted/20 p-6 sm:flex">
                    <p className="text-xs font-semibold uppercase tracking-[0.2em] text-cyan-700 dark:text-cyan-300">{t("railTitle")}</p>
                    <ol className="mt-8 space-y-1">
                        {stepsShown.map((s, i) => {
                            const done = i < stepIndex || (s.id === "launch" && online);
                            const current = s.id === step;
                            const Icon = s.icon;
                            return (
                                <li key={s.id} className={cn("flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm", current ? "bg-cyan-400/10 text-foreground" : done ? "text-muted-foreground" : "text-muted-foreground")}>
                                    <span className={cn("flex h-7 w-7 items-center justify-center rounded-full ring-1", current ? "bg-cyan-400/20 text-cyan-800 dark:text-cyan-200 ring-cyan-400/40" : done ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 ring-emerald-500/30" : "ring-border")}>
                                        {done ? <IconCheck className="h-3.5 w-3.5" /> : <Icon className="h-3.5 w-3.5" />}
                                    </span>
                                    {t(`steps.${stepLabel(s.id)}`)}
                                </li>
                            );
                        })}
                    </ol>
                    {/* The runtime downloads while you answer, so say so before the launch needs it. */}
                    <div className="mt-auto pb-2"><HermesImageProgress compact active={available === true && step !== "launch"} /></div>
                    {step !== "launch" && (
                        <button type="button" onClick={() => void setUpLater()} className="min-h-11 text-left text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
                            {t("setUpLater")}
                        </button>
                    )}
                </aside>

                <main className="flex min-h-0 flex-1 flex-col">
                    {/* Mobile progress */}
                    <div className="flex items-center justify-between border-b border-border px-5 py-3 sm:hidden">
                        <span className="text-xs text-muted-foreground">{t("stepOf", { step: stepIndex + 1, total: stepsShown.length, label: t(`steps.${stepLabel(STEPS[stepIndex].id)}`) })}</span>
                        {step !== "launch" && <button type="button" onClick={() => void setUpLater()} className="-my-3 min-h-11 text-xs text-muted-foreground underline">{t("later")}</button>}
                    </div>
                    <div key={step} className={cn("min-h-0 flex-1 overflow-y-auto px-5 py-8 sm:px-12 sm:py-10", forward ? "ec-step-forward" : "ec-step-back")}>
                        {error && <p role="alert" className="mb-6 flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-700 dark:text-rose-200"><IconAlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{error}</p>}

                        {step === "welcome" && (
                            <section className="mx-auto flex min-h-full max-w-xl flex-col items-center justify-center text-center">
                                <div className="flex items-end justify-center -space-x-3" aria-hidden>
                                    {WELCOME_ROLES.map((role, i) => (
                                        <span key={role} className={cn("ec-crew rounded-[30%] ring-4 ring-background", i === 2 && "z-10")} style={{ "--ec-crew": Math.abs(i - 2) } as CSSProperties}>
                                            <CharacterAvatar agentId={agentIds[role]} name="" decorative status="idle" size={i === 2 ? 96 : i % 2 ? 72 : 56} />
                                        </span>
                                    ))}
                                </div>
                                <h1 id="setup-title" className="mt-8 text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">{hasAgents ? t("welcome.titleProfileOnly") : t("welcome.title")}</h1>
                                <p className="mt-4 text-balance text-base leading-7 text-muted-foreground">
                                    {hasAgents || profileComplete
                                        ? hasAgents ? t("welcome.introProfileOnly") : t("welcome.introProfileDone")
                                        : t("welcome.intro")}
                                </p>
                                {/* A company that already has agents only fills in its profile here. */}
                                {!hasAgents && <ul className="mt-8 grid w-full gap-3 text-left text-sm sm:grid-cols-3">
                                    {[
                                        { icon: IconBuilding, title: t("welcome.companyTitle"), body: t("welcome.companyBody") },
                                        { icon: IconKey, title: t("welcome.modelTitle"), body: t("welcome.modelBody") },
                                        { icon: IconUsersGroup, title: t("welcome.teamsTitle"), body: t("welcome.teamsBody") },
                                    ].map(({ icon: Icon, title, body }) => (
                                        <li key={title} className="flex items-start gap-3 rounded-2xl border border-border bg-muted/30 p-4 sm:block">
                                            <Icon className="mt-0.5 h-5 w-5 shrink-0 text-cyan-700 dark:text-cyan-300 sm:mt-0" />
                                            <div>
                                                <p className="font-medium text-foreground sm:mt-3">{title}</p>
                                                <p className="mt-1 text-xs leading-5 text-muted-foreground">{body}</p>
                                            </div>
                                        </li>
                                    ))}
                                </ul>}
                            </section>
                        )}

                        {step === "company" && (
                            <section className="mx-auto max-w-2xl space-y-5">
                                <header>
                                    <h1 id="setup-title" className="text-2xl font-semibold text-foreground">{companyName.trim() && !editingName ? t("company.titleNamed", { company: companyName.trim() }) : t("company.title")}</h1>
                                    <p className="mt-2 text-sm leading-6 text-muted-foreground">
                                        {t("company.intro")}
                                        {!editingName && <> <button type="button" onClick={() => setEditingName(true)} className="text-cyan-700 underline-offset-2 hover:underline max-sm:min-h-11 dark:text-cyan-300">{t("company.changeName")}</button></>}
                                    </p>
                                </header>
                                {editingName && (
                                    <label className="ec-appear block space-y-2">
                                        <span className="text-sm font-medium text-foreground">{t("company.nameLabel")}</span>
                                        <Input value={companyName} onChange={(e) => setCompanyName(e.target.value)} placeholder={t("company.namePlaceholder")} autoFocus />
                                    </label>
                                )}
                                <label className="block space-y-2">
                                    <span className="text-sm font-medium text-foreground">{t("company.whatLabel")}</span>
                                    <textarea value={whatYouDo} onChange={(e) => setWhatYouDo(e.target.value)} rows={2} autoFocus={!editingName} placeholder={t("company.whatPlaceholder")}
                                        className="w-full resize-y rounded-xl border border-border bg-muted/30 px-3 py-2.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-cyan-300/60 focus:ring-2 focus:ring-cyan-300/20" />
                                </label>
                                <fieldset className="space-y-2">
                                    <legend className="text-sm font-medium text-foreground">{t("company.kindLabel")}</legend>
                                    <div className="grid gap-2 sm:grid-cols-3">
                                        {BUSINESS_TYPES.map((type) => (
                                            <button key={type.id} type="button" aria-pressed={businessType === type.id} onClick={() => pickBusinessType(type.id)}
                                                className={cn("rounded-xl border p-3 text-left transition-colors", businessType === type.id ? "border-cyan-400/50 bg-cyan-400/10" : "border-border bg-muted/20 hover:border-input")}>
                                                <span className="block text-sm font-medium text-foreground">{tBusiness(`${type.id}.label`)}</span>
                                                <span className="mt-0.5 block text-xs text-muted-foreground">{tBusiness(`${type.id}.hint`)}</span>
                                            </button>
                                        ))}
                                    </div>
                                </fieldset>
                                {!hasAgents && businessType && (
                                    <fieldset className="ec-appear space-y-2">
                                        <legend className="text-sm font-medium text-foreground">{t("company.worksForLabel")}</legend>
                                        <div className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-muted/40 p-1 sm:grid-cols-4">
                                            {(["client", "product", "both", "own"] as const).map((kind) => (
                                                <button key={kind} type="button" aria-pressed={worksFor === kind} onClick={() => setPickedWork(kind)}
                                                    className={cn("min-h-11 rounded-lg px-2 text-sm leading-tight transition-colors sm:min-h-10", worksFor === kind ? "bg-cyan-400/15 font-medium text-foreground ring-1 ring-inset ring-cyan-500/40" : "text-muted-foreground hover:text-foreground")}>{t(`company.worksFor.${kind}`)}</button>
                                            ))}
                                        </div>
                                        <p className="text-xs leading-5 text-muted-foreground">{t("company.worksForHint")}</p>
                                        {worksFor === "own" && (
                                            <div className="ec-appear grid gap-3 pt-1 sm:grid-cols-2">
                                                <label className="block space-y-2"><span className="text-sm font-medium text-foreground">{t("company.ownOne")}</span>
                                                    <Input value={ownWords.one} maxLength={60} onChange={(e) => setOwnWords({ ...ownWords, one: e.target.value })} placeholder={t("company.ownOnePlaceholder")} /></label>
                                                <label className="block space-y-2"><span className="text-sm font-medium text-foreground">{t("company.ownMany")}</span>
                                                    <Input value={ownWords.many} maxLength={60} onChange={(e) => setOwnWords({ ...ownWords, many: e.target.value })} placeholder={t("company.ownManyPlaceholder")} /></label>
                                            </div>
                                        )}
                                        {(worksFor === "product" || worksFor === "both") && (
                                            <label className="ec-appear block space-y-2 pt-1">
                                                <span className="text-sm font-medium text-foreground">{t("company.products")} <span className="font-normal text-muted-foreground">{t("optional")}</span></span>
                                                <Input value={productNames} onChange={(e) => setProductNames(e.target.value)} placeholder={t("company.productsPlaceholder")} />
                                                <span className="block text-xs leading-5 text-muted-foreground">{t("company.productsHint")}</span>
                                            </label>
                                        )}
                                    </fieldset>
                                )}
                                {!hasAgents && businessType && packList.length > 0 && (
                                    <div className="ec-appear -mt-2 rounded-xl border border-border bg-muted/20 px-3 py-1.5">
                                        <p className="flex flex-wrap items-center justify-between gap-x-3 text-xs text-muted-foreground">
                                            <span className="min-w-0 flex-1 leading-5">{t.rich("packs.ready", { names: packsShown.map((p) => p.name).join(" · ") || t("packs.none"), strong: (chunks) => <strong className="font-medium text-foreground">{chunks}</strong> })}</span>
                                            <button type="button" aria-expanded={choosingPacks} onClick={() => setChoosingPacks((v) => !v)} className="min-h-11 shrink-0 text-cyan-700 underline-offset-2 hover:underline sm:min-h-8 dark:text-cyan-300">{choosingPacks ? t("packs.doneChoosing") : t("packs.choose")}</button>
                                        </p>
                                        {choosingPacks && (
                                            <div className="ec-appear mb-1.5 mt-2 flex flex-wrap gap-2" role="group" aria-label={t("packs.title")}>
                                                {packList.map((pack) => {
                                                    const installed = pack.installedVersion !== null;
                                                    const on = installed || pickedPacks.includes(pack.key);
                                                    return (
                                                        <button key={pack.key} type="button" aria-pressed={on} disabled={installed || Boolean(installingPacks)} title={pack.tagline || pack.description} onClick={() => togglePack(pack.key)}
                                                            className={cn("inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-xs transition-colors sm:min-h-8", on ? "border-cyan-400/50 bg-cyan-400/10 text-foreground" : "border-border text-muted-foreground hover:border-input hover:text-foreground")}>
                                                            {on && <IconCheck className="h-3 w-3 text-primary" aria-hidden />}{pack.name}
                                                        </button>
                                                    );
                                                })}
                                            </div>
                                        )}
                                    </div>
                                )}
                                <label className="block space-y-2">
                                    <span className="text-sm font-medium text-foreground">{t("company.website")} <span className="font-normal text-muted-foreground">{t("optional")}</span></span>
                                    <Input value={website} onChange={(e) => setWebsite(e.target.value)} placeholder={t("company.websitePlaceholder")} type="url" />
                                </label>
                                <details className="group">
                                    <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"><IconChevronRight className="h-4 w-4 group-open:rotate-90" aria-hidden />{t("company.more")}</summary>
                                    <div className="mt-2 space-y-4">
                                        <label className="block space-y-2">
                                            <span className="text-sm font-medium text-foreground">{t("company.houseRules")} <span className="font-normal text-muted-foreground">{t("company.houseRulesHint")}</span></span>
                                            <textarea value={houseRules} onChange={(e) => setHouseRules(e.target.value)} rows={2} placeholder={t("company.houseRulesPlaceholder")}
                                                className="w-full resize-y rounded-xl border border-border bg-muted/30 px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-cyan-300/60 focus:ring-2 focus:ring-cyan-300/20" />
                                        </label>
                                        {!hasAgents && (
                                            <label className="flex cursor-pointer items-start gap-3 rounded-2xl border border-cyan-400/20 bg-cyan-400/[0.05] p-4">
                                                <input type="checkbox" checked={documentIt} onChange={(e) => setDocumentIt(e.target.checked)} className="mt-1 h-4 w-4 accent-cyan-400" />
                                                <span>
                                                    <span className="flex items-center gap-2 text-sm font-medium text-foreground"><IconBook2 className="h-4 w-4 text-cyan-700 dark:text-cyan-300" />{t("company.documentIt")}</span>
                                                    <span className="mt-1 block text-xs leading-5 text-muted-foreground">{t("company.documentItHint", { website: website ? "yes" : "no" })}</span>
                                                </span>
                                            </label>
                                        )}
                                    </div>
                                </details>
                            </section>
                        )}

                        {step === "model" && (
                            <section className="mx-auto max-w-2xl space-y-6">
                                <header>
                                    <h1 id="setup-title" className="text-2xl font-semibold text-foreground">{available === false ? t("model.titleConnect") : t("model.title")}</h1>
                                    {available !== false && <p className="mt-2 text-sm leading-6 text-muted-foreground">{t("model.intro")}</p>}
                                </header>
                                {available === false ? (
                                    <div className="space-y-3">
                                        <p className="text-sm leading-6 text-muted-foreground">{t("model.unavailableIntro")}</p>
                                        <button type="button" onClick={() => setHostOpen(true)} className="flex w-full items-start gap-4 rounded-2xl border border-cyan-400/40 bg-cyan-400/[0.06] p-4 text-left transition-colors hover:border-cyan-400/70">
                                            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-cyan-400/15"><IconDeviceDesktop className="h-5 w-5 text-cyan-800 dark:text-cyan-200" /></span>
                                            <span>
                                                <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium text-foreground">{t("model.connectComputer")}<span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-300">{t("model.recommended")}</span></span>
                                                <span className="mt-1 block text-xs leading-5 text-muted-foreground">{t("model.connectComputerHint")}</span>
                                            </span>
                                        </button>
                                        <Link href="/agents?connect=1" className="flex items-start gap-4 rounded-2xl border border-border bg-muted/20 p-4 transition-colors hover:border-input">
                                            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-muted/50"><IconPlugConnected className="h-5 w-5 text-muted-foreground" /></span>
                                            <span>
                                                <span className="block text-sm font-medium text-foreground">{t("model.connectExisting")}</span>
                                                <span className="mt-1 block text-xs leading-5 text-muted-foreground">{t("model.connectExistingHint")}</span>
                                            </span>
                                        </Link>
                                        <details className="text-xs text-muted-foreground">
                                            <summary className="min-h-11 cursor-pointer py-3">{t("model.whyNoAgents")}</summary>
                                            <p className="leading-5">{unavailableReason} {t("model.unavailableHint")}</p>
                                            <Link href="/docs/v1.1/installation" className="mt-2 inline-flex items-center gap-1 text-cyan-700 underline dark:text-cyan-300">{t("model.dockerGuide")} <IconExternalLink className="h-3.5 w-3.5" /></Link>
                                        </details>
                                        <ConnectHostDialog elevated open={hostOpen} onOpenChange={setHostOpen} onConnected={() => void checkAvailability()} />
                                    </div>
                                ) : (
                                    <>
                                        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                                            {PROVIDERS.map((p) => (
                                                <button key={p.id} type="button" aria-pressed={provider === p.id}
                                                    onClick={() => pickProvider(p.id)}
                                                    className={cn("flex flex-col items-start justify-start rounded-2xl border p-4 text-left transition-colors", provider === p.id ? "border-cyan-400/50 bg-cyan-400/10" : "border-border bg-muted/20 hover:border-input")}>
                                                    <span className="flex w-full flex-wrap items-center justify-between gap-x-2 gap-y-1 text-sm font-medium text-foreground">{providerLabel(p)}{p.id === "openrouter" && <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-300">{t("model.recommended")}</span>}</span>
                                                    <span className="mt-1 block text-xs leading-5 text-muted-foreground">{t(`model.providerHints.${p.copy}`)}</span>
                                                </button>
                                            ))}
                                        </div>
                                        {customEndpoint && (
                                            <div className="grid gap-4 sm:grid-cols-2">
                                                <label className="block space-y-2">
                                                    <span className="text-sm font-medium text-foreground">{tSetup("baseUrl")}</span>
                                                    <Input type="url" autoComplete="off" value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); setKeyState({ status: "idle", message: "" }); }} placeholder={CUSTOM_BASE_URL_EXAMPLE} aria-invalid={baseUrlCheck?.ok === false} />
                                                </label>
                                                <label className="block space-y-2">
                                                    <span className="text-sm font-medium text-foreground">{tSetup("model")}</span>
                                                    <Input value={model} onChange={(e) => { setModel(e.target.value); setKeyState({ status: "idle", message: "" }); }} placeholder={tSetup("customModelPlaceholder")} />
                                                </label>
                                                {baseUrlCheck?.ok === false
                                                    ? <p role="alert" className="text-xs text-rose-700 dark:text-rose-300 sm:col-span-2">{baseUrlCheck.error}</p>
                                                    : <p className="text-xs leading-5 text-muted-foreground sm:col-span-2">{baseUrlCheck?.ok && baseUrlCheck.hint ? baseUrlCheck.hint : t("model.localhostHint")}</p>}
                                            </div>
                                        )}
                                        <label className="block space-y-2">
                                            <span className="flex items-center justify-between text-sm font-medium text-foreground">
                                                <span className="flex items-center gap-2"><IconKey className="h-4 w-4 text-cyan-700 dark:text-cyan-300" />{customEndpoint ? <>{t("model.apiKey")} <span className="font-normal text-muted-foreground">{t("optional")}</span></> : t("model.providerApiKey", { provider: providerLabel(providerInfo) })}</span>
                                                {providerInfo.keyUrl && <a href={providerInfo.keyUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-normal text-cyan-700 dark:text-cyan-300 hover:underline">{t("model.getKey")} <IconExternalLink className="h-3 w-3" /></a>}
                                            </span>
                                            <Input type="password" autoComplete="off" autoFocus value={apiKey} onChange={(e) => typeKey(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && modelReady && available && keyState.status !== "checking") void checkKey(); }} placeholder={customEndpoint ? tSetup("keyOptionalPlaceholder") : provider === "openrouter" ? KEY_PREFIX_HINTS.openrouter : KEY_PREFIX_HINTS.other} aria-invalid={keyState.status === "bad"} />
                                            {keyState.status === "ok" && <p className="flex items-center gap-1.5 text-xs text-emerald-700 dark:text-emerald-300"><IconCircleCheck className="h-3.5 w-3.5" />{keyState.message}</p>}
                                            {keyState.status === "bad" && <p role="alert" className="text-xs text-rose-700 dark:text-rose-300">{keyState.message}</p>}
                                            {keyState.status === "unknown" && <p className="text-xs text-amber-800 dark:text-amber-200">{keyState.message} {t("model.continueAgain")}</p>}
                                        </label>
                                        {provider === "openrouter" && (
                                            <p className="rounded-xl border border-border bg-muted/20 p-3 text-xs leading-5 text-muted-foreground">
                                                {t.rich("model.freeModel", { strong: (chunks) => <strong className="text-foreground">{chunks}</strong> })}
                                            </p>
                                        )}
                                        {!customEndpoint && <div>
                                            <button type="button" onClick={() => setShowModel((v) => !v)} className="text-xs text-muted-foreground underline-offset-2 hover:text-muted-foreground hover:underline">{showModel ? t("model.hideModel") : t("model.chooseModel")}</button>
                                            {showModel && (
                                                <Input className="mt-2" value={model} onChange={(e) => setModel(e.target.value)} placeholder={t("model.modelExample", { model: provider === "openrouter" ? "anthropic/claude-sonnet-5-5" : "deepseek-chat" })} aria-label={tSetup("model")} />
                                            )}
                                        </div>}
                                    </>
                                )}
                            </section>
                        )}

                        {step === "team" && (
                            <section className="mx-auto max-w-2xl space-y-6">
                                <header>
                                    <h1 id="setup-title" className="text-2xl font-semibold text-foreground">{t("team.title")}</h1>
                                    <p className="mt-2 text-sm leading-6 text-muted-foreground">
                                        {businessType && businessType !== "other" ? `${t("team.suggested")} ` : ""}{t("team.intro")}
                                    </p>
                                </header>
                                <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3" aria-label={t("team.yourAgents")}>
                                    {team.map((m, i) => <CrewCard key={m.templateId} index={i} agent={memberView(m)} onEdit={setEditing} onRemove={removeRole} />)}
                                    {team.length < MAX_WIZARD_AGENTS && (
                                        <li className="flex min-w-0">
                                            <button type="button" onClick={() => setEditing("add")} className="flex min-h-44 w-full flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-input p-4 text-center transition-[border-color,background-color,scale] duration-100 hover:border-cyan-400/60 hover:bg-cyan-400/[0.05] active:scale-[0.97]">
                                                <span className="grid h-12 w-12 place-items-center rounded-2xl bg-muted text-foreground"><IconPlus className="h-5 w-5" aria-hidden /></span>
                                                <span>
                                                    <span className="block text-sm font-medium text-foreground">{t("team.addAgent")}</span>
                                                    <span className="mt-0.5 block text-xs leading-5 text-muted-foreground">{t("team.addAgentHint")}</span>
                                                </span>
                                            </button>
                                        </li>
                                    )}
                                </ul>
                                <SetupAgentDialog target={editing} onClose={() => setEditing(null)} onSave={saveMember} onAddRole={addRole} onRemove={removeRole} addable={addable} agentIds={agentIds}
                                    teams={TEAM_TEMPLATES.filter((x) => teams.includes(x.id)).map((x) => ({ id: x.id, label: tTeams(`${x.id}.label`) }))} />

                                <div>
                                    <h2 className="mb-2 text-sm font-medium text-foreground">{t("team.templatesLabel")}</h2>
                                    <div className="flex flex-wrap gap-2" role="group" aria-label={t("team.templatesLabel")}>
                                        {TEAM_TEMPLATES.map((teamTemplate) => {
                                            const on = teams.includes(teamTemplate.id);
                                            return (
                                                <button key={teamTemplate.id} type="button" aria-pressed={on} title={tTeams(`${teamTemplate.id}.hint`)} onClick={() => toggleTeam(teamTemplate.id)}
                                                    className={cn("inline-flex min-h-11 items-center gap-2 rounded-full border px-3.5 text-sm transition-colors", on ? "border-cyan-400/50 bg-cyan-400/10 text-foreground" : "border-border text-muted-foreground hover:border-input hover:text-foreground")}>
                                                    <span aria-hidden>{teamTemplate.icon}</span>{tTeams(`${teamTemplate.id}.label`)}
                                                    {on && <IconCheck className="h-3.5 w-3.5 text-primary" aria-hidden />}
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>

                                {work.profile && (
                                    <label className="ec-appear block space-y-2">
                                        <span className="text-sm font-medium text-foreground">{t("team.yourName")} <span className="font-normal text-muted-foreground">{t("optional")}</span></span>
                                        <Input value={work.profile.displayName} maxLength={80} autoComplete="name" placeholder={t("team.yourNamePlaceholder")} onChange={(e) => setWork({ ...work, profile: { ...work.profile!, displayName: e.target.value } })} />
                                        <span className="block text-xs leading-5 text-muted-foreground">{t("team.yourNameHint")}</span>
                                    </label>
                                )}

                                <details className="group">
                                    <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"><IconChevronRight className="h-4 w-4 group-open:rotate-90" aria-hidden />{t("work.title")}</summary>
                                    <div className="mt-2 space-y-4">
                                        <SetupWorkOptions value={work} onChange={setWork} loading={!workInitial} />
                                        {/* Owners/admins of a company with no clients yet (decided on the server). */}
                                        {showSampleOffer && <SampleClientOffer />}
                                    </div>
                                </details>

                                {planProblem && team.length > 0 && <p role="alert" className="text-xs text-rose-700 dark:text-rose-300">{planProblem}</p>}
                                {!planProblem && team.length > COMFORTABLE_AGENT_COUNT && (
                                    <p className="text-xs text-amber-800 dark:text-amber-200">{t("team.smallMachine", { count: COMFORTABLE_AGENT_COUNT })}</p>
                                )}
                                {!team.some((m) => m.templateId === "boss") && team.length > 1 && (
                                    <p className="text-xs text-amber-800 dark:text-amber-200">{t("team.noBoss")}</p>
                                )}
                            </section>
                        )}


                        {step === "launch" && (
                            <section className="mx-auto max-w-2xl space-y-6">
                                <header className={cn(!launchFailed && !nobodyStarted && "text-center")}>
                                    <h1 id="setup-title" className="text-balance text-2xl font-semibold text-foreground sm:text-3xl">{launchFailed || nobodyStarted ? t("launch.failedTitle") : online ? t("launch.ready") : t("launch.starting")}</h1>
                                    {!launchFailed && !nobodyStarted && (
                                        <p className="mt-2 text-sm leading-6 text-muted-foreground">
                                            {online ? t("launch.readyHint") : t("launch.startingHint")}
                                        </p>
                                    )}
                                </header>
                                {launchFailed && (
                                    <div className="space-y-4 rounded-2xl border border-border bg-muted/20 p-5">
                                        <p className="text-sm leading-6 text-muted-foreground">{t("launch.failedBody")}</p>
                                        <div className="flex flex-wrap gap-2">
                                            <Button onClick={() => void launch()}>{t("launch.tryAgain")}</Button>
                                            <Button variant="outline" onClick={() => setHostOpen(true)}><IconDeviceDesktop className="h-4 w-4" />{t("model.connectComputer")}</Button>
                                        </div>
                                        <ConnectHostDialog elevated open={hostOpen} onOpenChange={setHostOpen} onConnected={() => void launch()} />
                                    </div>
                                )}
                                {/* The first hire waits on the one-time runtime download; show it when one is running. */}
                                <HermesImageProgress active={launching} />
                                {/* Everyone is here from the first second and wakes up as their runtime checks in. */}
                                {!launchFailed && (
                                    <SetupLaunchStage busy={launching} retrying={retrying} onRetry={(id) => void retryRuntime(id)} agents={crew.map((r, i) => {
                                        const known = roster.some((a) => a.id === r.agentId);
                                        const state: WakeState = isOnline(r.agentId) ? "awake"
                                            : r.hired && !r.success ? "failed"
                                                : r.hired && r.agentId && offlineTooLong ? "slow"
                                                    : r.hired || known || i === 0 ? "waking" : "waiting";
                                        return { key: r.templateId || r.agentId || r.name, agentId: r.agentId ?? agentIds[r.templateId] ?? r.templateId, name: r.name, role: r.role ?? getAgentTemplate(r.templateId)?.title ?? "", state };
                                    })} />
                                )}
                                {/* One cause usually stops everyone: say it once, with one way to try again. */}
                                {stalled.length > 0 && (
                                    <div role="alert" className="ec-appear space-y-3 rounded-2xl border border-rose-500/30 bg-rose-500/[0.06] p-4">
                                        <p className="text-sm leading-6 text-foreground">{stalled.every((r) => DOCKER_DOWN.test(r.message)) ? t("launch.dockerDown") : t("launch.someFailed", { names: stalled.map((r) => r.name).join(", ") })}</p>
                                        <div className="flex flex-wrap items-center gap-3">
                                            {stalled.some((r) => r.agentId) && <Button size="sm" onClick={() => void retryStalled()} disabled={retrying !== null || launching}>{retrying && <IconLoader2 className="h-4 w-4 animate-spin" aria-hidden />}{retrying ? tSetup("restarting") : t("launch.tryAgain")}</Button>}
                                            {stallReasons.length > 0 && (
                                                <details className="group min-w-0 flex-1 basis-60">
                                                    <summary className="flex min-h-8 cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground hover:text-foreground"><IconChevronRight className="h-3.5 w-3.5 group-open:rotate-90" aria-hidden />{t("launch.details")}</summary>
                                                    <ul className="mt-1 space-y-1 break-words text-xs leading-5 text-muted-foreground">{stallReasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
                                                </details>
                                            )}
                                        </div>
                                    </div>
                                )}
                                {groupsMade.length > 0 && !nobodyStarted && (
                                    <ul className="space-y-1.5" aria-label={t("launch.groupsCreated")}>
                                        {groupsMade.map((g) => (
                                            <li key={g.title} className="flex items-center gap-2 text-xs text-muted-foreground">
                                                {g.ok ? <IconCircleCheck className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-300" /> : <IconAlertTriangle className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />}
                                                <span aria-hidden>{g.icon}</span>
                                                <span className="shrink-0 text-foreground">{g.title}</span>
                                                <span className="truncate">{g.ok ? t("launch.groupWith", { names: g.members.join(", ") }) : t("launch.groupNotReady")}</span>
                                            </li>
                                        ))}
                                    </ul>
                                )}
                                {created?.some(result => !result.agentId) && <Button variant="outline" onClick={() => void launch()} disabled={launching}>{tSetup("retryProvisioning")}</Button>}
                                {created && groupsMade.some(group => !group.ok) && <Button variant="outline" onClick={() => void createGroups(plan.groups, created, placeMeOnTop)} disabled={groupBusy || launching || created.some(result => !result.agentId)}>{groupBusy ? t("launch.creatingChats") : t("launch.retryChats")}</Button>}
                                {lead && documentIt && !nobodyStarted && (
                                    <div aria-live="polite" className="rounded-2xl border border-cyan-400/25 bg-cyan-400/[0.05] p-5">
                                        <div className="flex items-start gap-3">
                                            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-cyan-400/15">
                                                {doc?.state === "done" ? <IconCircleCheck className="h-5 w-5 text-emerald-700 dark:text-emerald-300" /> : <IconBook2 className="h-5 w-5 text-cyan-800 dark:text-cyan-200" />}
                                            </span>
                                            <div className="min-w-0">
                                                <p className="text-sm font-medium text-foreground">{doc?.state === "done" ? t("launch.documented", { name: lead.name }) : companyName.trim() ? t("launch.documenting", { name: lead.name, company: companyName.trim() }) : t("launch.documentingYours", { name: lead.name })}</p>
                                                <p className="mt-1 text-xs leading-5 text-muted-foreground">{docLabel}</p>
                                                {doc && (
                                                    <div className="mt-3 flex flex-wrap gap-3 text-xs">
                                                        <Link href={`/messages?agent=${lead.agentId}`} className="text-cyan-700 dark:text-cyan-300 hover:underline" onClick={() => void finish("completed")}>{t("launch.watchInChat")}</Link>
                                                        <Link href={doc.taskUrl} className="text-cyan-700 dark:text-cyan-300 hover:underline" onClick={() => void finish("completed")}>{t("launch.openTask")}</Link>
                                                        <Link href="/resources" className="text-cyan-700 dark:text-cyan-300 hover:underline" onClick={() => void finish("completed")}>{t("launch.knowledgeCount", { count: doc.totalNotes })}</Link>
                                                    </div>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </section>
                        )}
                    </div>

                    {/* Footer actions */}
                    <footer className="flex items-center justify-between gap-3 border-t border-border px-5 py-4 sm:px-12">
                        <div>
                            {stepIndex > 0 && !savingProfile && (step !== "launch" || (!created && !launching)) && (
                                <Button variant="ghost" onClick={() => { setError(""); setStep(STEPS[stepIndex - 1].id); }}><IconArrowLeft className="h-4 w-4" />{t("back")}</Button>
                            )}
                        </div>
                        <div className="flex items-center gap-3">
                            {/* A company that already has a profile goes straight to the model. */}
                            {step === "welcome" && <Button onClick={() => setStep(profileComplete && !hasAgents ? "model" : "company")}>{t("getStarted")}<IconArrowRight className="h-4 w-4" /></Button>}
                            {step === "company" && (
                                <Button onClick={() => void saveCompany()} disabled={!companyValid || savingProfile}>
                                    {savingProfile && <IconLoader2 className="h-4 w-4 animate-spin" />}{installingPacks ? t("packs.installing", { name: installingPacks }) : hasAgents ? t("saveAndFinish") : t("continue")}{!savingProfile && !hasAgents && <IconArrowRight className="h-4 w-4" />}
                                </Button>
                            )}
                            {step === "model" && (available === false
                                ? <Button variant="outline" onClick={() => void goToDashboard()}>{t("finishForNow")}</Button>
                                : (
                                    <Button onClick={() => void checkKey()} disabled={!modelReady || keyState.status === "checking" || available === null}>
                                        {keyState.status === "checking" ? <><IconLoader2 className="h-4 w-4 animate-spin" />{t("checkingKey")}</> : <>{keyState.status === "unknown" ? t("continueAnyway") : t("continue")}<IconArrowRight className="h-4 w-4" /></>}
                                    </Button>
                                ))}
                            {step === "team" && <Button onClick={() => void launch()} disabled={!teamValid || !workInitial}>{t("createAgents", { count: team.length })}<IconRocket className="h-4 w-4" /></Button>}
                            {step === "launch" && (
                                <>
                                    <Button variant="ghost" onClick={() => void goToDashboard()} disabled={launching}>{t("goToDashboard")}</Button>
                                    {!launchFailed && <DisabledReason reason={online ? null : lead ? t("leadOffline", { name: lead.name }) : t("yourLeadOffline")}>
                                        <Button onClick={() => void openDirectChat()} disabled={!online}>
                                            {!online && created?.some((r) => r.success) && <IconLoader2 className="h-4 w-4 animate-spin" />}
                                            <IconMessage className="h-4 w-4" />{lead ? <><span className="sm:hidden">{t("openDirectChat")}</span><span className="max-sm:hidden">{t("openDirectChatWith", { name: lead.name })}</span></> : t("openDirectChat")}
                                        </Button>
                                    </DisabledReason>}
                                </>
                            )}
                        </div>
                    </footer>
                </main>
            </div>
        </div>
    , document.body);
}

/** One teammate: its character, what it is called and what it does. The whole card opens it for editing. */
function CrewCard({ agent, index, onEdit, onRemove }: { agent: EditableAgent; index: number; onEdit: (agent: EditableAgent) => void; onRemove: (key: string) => void }) {
    const t = useTranslations("onboarding.wizard.team");
    return (
        <li className="ec-crew group/crew relative flex min-w-0" style={{ "--ec-crew": index } as CSSProperties}>
            <button type="button" onClick={() => onEdit(agent)} aria-label={t("edit", { name: agent.name || agent.role })}
                className="flex min-h-44 w-full min-w-0 flex-col items-center rounded-2xl border border-border bg-muted/20 px-3 pb-3 pt-5 text-center transition-[border-color,background-color,scale] duration-100 hover:border-input hover:bg-muted/40 active:scale-[0.97]">
                <CharacterAvatar agentId={agent.agentId} name="" decorative status="idle" size={64} />
                <span className="mt-3 w-full truncate text-sm font-semibold text-foreground">{agent.name || t("unnamed")}</span>
                <span className="w-full truncate text-xs text-muted-foreground">{agent.role}</span>
                <span className="mt-2 line-clamp-2 w-full text-xs leading-5 text-muted-foreground">{agent.brief}</span>
                <span className="mt-auto inline-flex items-center gap-1 pt-3 text-xs font-medium text-cyan-700 dark:text-cyan-300"><IconPencil className="h-3.5 w-3.5" aria-hidden />{t("editShort")}</span>
            </button>
            <button type="button" onClick={() => onRemove(agent.key)} aria-label={t("remove", { name: agent.name || agent.role })} className="absolute right-0 top-0 flex h-11 w-11 items-center justify-center rounded-2xl text-muted-foreground opacity-70 transition-opacity hover:text-foreground hover:opacity-100 focus-visible:opacity-100">
                <IconX className="h-3.5 w-3.5" aria-hidden />
            </button>
        </li>
    );
}
