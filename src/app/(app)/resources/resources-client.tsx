
"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { IconArchive, IconArrowLeft, IconArrowRight, IconCheck, IconChevronDown, IconChevronRight, IconFileText, IconFolder, IconFolderOpen, IconFolderPlus, IconPencil, IconPlus, IconRefresh, IconSearch, IconTrash } from "@tabler/icons-react";
import { buildResourceChildPath, buildResourceFolderTree, normalizeResourcePath, resourcePathAncestors, type ResourceFolderNode } from "@/lib/resource-paths";
import { ExpandablePanel } from "@/components/expandable-panel";
import { PageHeader } from "@/components/page-header";
import { StarterNotesButton } from "./starter-notes-button";
import { EmptyState as SharedEmptyState } from "@/components/ui/empty-state";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useIsDarkTheme } from "@/lib/use-is-dark-theme";
import { toast } from "sonner";
import { useTranslations } from "next-intl";
import { Select } from "@/components/ui/select";

const ForceGraph2D = dynamic(() => import("react-force-graph-2d"), { ssr: false });
const MarkdownLiveEditor = dynamic(() => import("@/components/markdown-live-editor").then((mod) => mod.MarkdownLiveEditor), { ssr: false });

type ResourceRecord = {
  id: string;
  scopeType: string;
  scopeId: string | null;
  provider: string;
  resourceType: string;
  name: string;
  displayName: string | null;
  /** Obsidian-style folder path, e.g. "Company/Fundraising". "" is the root. */
  path?: string | null;
  ownership: string;
  status: string;
  configText: string;
  secretText?: string;
  createdAt: string | Date;
  updatedAt: string | Date;
  deletedAt?: string | Date | null;
  isShared: boolean;
  /** always | index | on_request — how the note reaches agents. */
  inject?: string | null;
  /** One-line index summary (frontmatter or derived). */
  summary?: string | null;
};

type KnowledgeInjectMode = "always" | "index" | "on_request";

/** Must match KNOWLEDGE_ALWAYS_MAX_CHARS on the server. */
const ALWAYS_BUDGET_CHARS = 1500;

// Labels and hints: resources.inject.{value} in messages/*.json.
const INJECT_OPTIONS: { value: KnowledgeInjectMode }[] = [
  { value: "always" },
  { value: "index" },
  { value: "on_request" },
];

/** The note's injection mode, falling back to the legacy isShared boolean. */
function injectOf(resource: Pick<ResourceRecord, "inject" | "isShared">): KnowledgeInjectMode {
  const value = (resource.inject || "").toLowerCase();
  if (value === "always" || value === "index" || value === "on_request") return value;
  return resource.isShared ? "index" : "on_request";
}

type ScopeOption = { id: string; name: string };
type BrainLink = { id: string; sourceResourceId: string; targetResourceId: string | null; linkText: string; linkType: string };
type BrainTag = { id: string; tag: string; resourceId: string };
type BrainVersion = { id: string; configText: string; changeSummary: string | null; createdAt: string | Date; createdByType: string };
type GraphNode = { id: string; label: string; scopeType: string; resourceType: string; isShared: boolean; tags: string[] };
type GraphEdge = { id: string; source: string; target: string | null; label: string; unresolved: boolean };
type UnresolvedGraphNode = GraphNode & { unresolved: true };

type BrainInsights = {
  outgoing: BrainLink[];
  backlinks: BrainLink[];
  tags: BrainTag[];
  versions: BrainVersion[];
  graph: { nodes: GraphNode[]; edges: GraphEdge[] };
};

const EMPTY_INSIGHTS: BrainInsights = { outgoing: [], backlinks: [], tags: [], versions: [], graph: { nodes: [], edges: [] } };

function slugifyResourceKey(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "untitled-note";
}

const SCOPE_TYPES = new Set(["company", "customer", "project", "agent"]);

function useScopeLabel() {
  const t = useTranslations("resources.scopes");
  return (scopeType: string) => (SCOPE_TYPES.has(scopeType) ? t(scopeType as "company") : scopeType);
}

// A scope key uniquely identifies where a note (or folder) lives:
// "company", "customer:<id>", "project:<id>", "agent:<id>". Folders are scoped —
// "Fundraising" under Company and under an Agent are independent trees.
function scopeKeyOf(scopeType: string, scopeId: string | null): string {
  return scopeType === "company" ? "company" : `${scopeType}:${scopeId || "unknown"}`;
}
function parseScopeKey(key: string): { scopeType: string; scopeId: string | null } {
  const idx = key.indexOf(":");
  if (idx < 0) return { scopeType: key, scopeId: null };
  const id = key.slice(idx + 1);
  return { scopeType: key.slice(0, idx), scopeId: id && id !== "unknown" ? id : null };
}
// Collapse-state key for a folder within a scope (paths repeat across scopes).
function folderKey(scopeKey: string, path: string): string {
  return `${scopeKey}\u0000${path}`;
}

function noteStatus(content: string) {
  return content.match(/^---[\s\S]*?\nstatus:\s*([A-Za-z0-9_-]+)[\s\S]*?\n---/m)?.[1]?.toLowerCase() || "active";
}

function setNoteStatus(content: string, status: "draft" | "active") {
  if (/^---[\s\S]*?\nstatus:\s*[A-Za-z0-9_-]+[\s\S]*?\n---/m.test(content)) {
    return content.replace(/^---([\s\S]*?)\nstatus:\s*[A-Za-z0-9_-]+([\s\S]*?\n---)/m, `---$1\nstatus: ${status}$2`);
  }
  if (/^---[\s\S]*?\n---/m.test(content)) {
    return content.replace(/^---\n/, `---\nstatus: ${status}\n`);
  }
  return `---\nstatus: ${status}\n---\n\n${content}`;
}

const FRONTMATTER_PATTERN = /^---\n[\s\S]*?\n---\n?/;

/** Splits leading YAML frontmatter from the note body. Frontmatter fields
 * (scope, status, tags, owner) are already managed by the Properties panel
 * controls, so only the body needs to go into the live markdown editor. */
function splitFrontmatter(content: string): { frontmatter: string; body: string } {
  const match = content.match(FRONTMATTER_PATTERN);
  if (!match) return { frontmatter: "", body: content };
  return { frontmatter: match[0], body: content.slice(match[0].length) };
}

function joinFrontmatter(frontmatter: string, body: string) {
  return frontmatter ? `${frontmatter}\n${body}` : body;
}

/** MDXEditor's markdown serializer defensively backslash-escapes literal
 * "[[" sequences (they're not valid CommonMark link syntax on their own),
 * which would silently break the [[Note Name]] wiki-link convention the
 * backlinks graph parses with a plain /\[\[.../ regex. Undo that escaping
 * only at save time, not on every keystroke, so it never fights the
 * editor's own internal state while typing. */
function unescapeWikilinkBrackets(content: string) {
  return content.replace(/\\(\[|\])/g, "$1");
}

export default function ResourcesClient({
  initialResources,
  requestedResource,
  customers,
  projects,
  agents,
  isAdmin = false,
}: {
  initialResources: ResourceRecord[];
  requestedResource?: string;
  customers: ScopeOption[];
  projects: ScopeOption[];
  agents: ScopeOption[];
  /** Owners and admins can update the starter notes. */
  isAdmin?: boolean;
}) {
  const t = useTranslations("resources");
  const scopeLabel = useScopeLabel();
  const [resources, setResources] = useState(initialResources);
  useEffect(() => {
    if (requestedResource && initialResources.some(resource => resource.id === requestedResource)) {
      setSelectedResourceId(requestedResource);
    }
  }, [requestedResource, initialResources]);
  // Open on the company overview when there is one: it is what a person wants first, not an agent playbook.
  const [selectedResourceId, setSelectedResourceId] = useState(() => (initialResources.find((resource) => /company[- ]overview/i.test(resource.name)) ?? initialResources[0])?.id || null);
  const [mobilePane, setMobilePane] = useState<"list" | "note">("list");
  const [graphOpen, setGraphOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "shared" | "drafts">("all");
  const [draftTitle, setDraftTitle] = useState(initialResources[0]?.displayName || initialResources[0]?.name || "");
  const [draftContent, setDraftContent] = useState(initialResources[0]?.configText || "");
  const [draftScopeType, setDraftScopeType] = useState(initialResources[0]?.scopeType || "company");
  const [draftPath, setDraftPath] = useState(initialResources[0]?.path || "");
  // Collapse state. Both scopes and folders are tracked as EXPANDED sets (not
  // collapsed) so the vault explorer starts fully collapsed. Scopes key by
  // scopeKey; folders by scopeKey + path (the same path can exist under
  // different scopes).
  const [expandedScopes, setExpandedScopes] = useState<Set<string>>(new Set());
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  // Folders are implicit, so a folder with no note yet has nothing to derive it
  // from. Hold it (with its scope) until a note is filed into it.
  const [pendingFolders, setPendingFolders] = useState<{ scopeKey: string; path: string }[]>([]);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [newFolderParentPath, setNewFolderParentPath] = useState("");
  // Which scope the New-folder dialog / next new note targets.
  const [newFolderScope, setNewFolderScope] = useState<string>("company");
  const [renameFolderTarget, setRenameFolderTarget] = useState<{ scopeKey: string; path: string } | null>(null);
  const [renameFolderValue, setRenameFolderValue] = useState("");
  const [deleteFolderTarget, setDeleteFolderTarget] = useState<{ scopeKey: string; path: string } | null>(null);
  const [draftScopeId, setDraftScopeId] = useState(initialResources[0]?.scopeId || "");
  const [draftInject, setDraftInject] = useState<KnowledgeInjectMode>(initialResources[0] ? injectOf(initialResources[0]) : "on_request");
  const [draftSummary, setDraftSummary] = useState(initialResources[0]?.summary || "");
  const [publicationStatus, setPublicationStatus] = useState<"draft" | "active">(noteStatus(initialResources[0]?.configText || "") === "draft" ? "draft" : "active");
  const [insights, setInsights] = useState<BrainInsights>(EMPTY_INSIGHTS);
  const [isSaving, setIsSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const [deleteDialogTarget, setDeleteDialogTarget] = useState<ResourceRecord | null>(null);
  const [isDeletingDialog, setIsDeletingDialog] = useState(false);

  const scopeOptions = useMemo(() => ({ customer: customers, project: projects, agent: agents }), [agents, customers, projects]);
  const selectedResource = useMemo(() => resources.find((resource) => resource.id === selectedResourceId) || null, [resources, selectedResourceId]);
  const isDeleteArmed = Boolean(selectedResource) && confirmingDelete === selectedResource?.id;

  // Live "Always" budget: every always note's body plus the current editor
  // draft. Must track KNOWLEDGE_ALWAYS_MAX_CHARS on the server.
  const alwaysBudget = useMemo(() => {
    let used = 0;
    for (const resource of resources) {
      if (resource.id === selectedResourceId) continue;
      if (injectOf(resource) === "always") used += (resource.configText || "").length;
    }
    if (selectedResource && draftInject === "always") used += draftContent.length;
    return { used, budget: ALWAYS_BUDGET_CHARS, over: used > ALWAYS_BUDGET_CHARS };
  }, [resources, selectedResourceId, selectedResource, draftInject, draftContent]);
  const injectHint = t(`inject.${draftInject}.hint`);

  const filteredResources = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return resources.filter((resource) => {
      const haystack = `${resource.name} ${resource.displayName || ""} ${resource.configText}`.toLowerCase();
      if (normalized && !haystack.includes(normalized)) return false;
      if (filter === "shared") return injectOf(resource) !== "on_request";
      if (filter === "drafts") return noteStatus(resource.configText || "") === "draft";
      return true;
    });
  }, [filter, query, resources]);

  // One unified tree per scope: scope → folders (nested) → notes. Folders are
  // scoped, so the same path under Company and under an Agent are independent.
  const scopeGroups = useMemo(() => {
    const customerNames = new Map(customers.map((customer) => [customer.id, customer.name]));
    const projectNames = new Map(projects.map((project) => [project.id, project.name]));
    const agentNames = new Map(agents.map((agent) => [agent.id, agent.name]));
    const labelFor = (scopeType: string, scopeId: string | null) => {
      if (scopeType === "company") return t("scopes.company");
      if (scopeType === "customer") return customerNames.get(scopeId || "") || t("unknownCustomer");
      if (scopeType === "project") return projectNames.get(scopeId || "") || t("unknownProject");
      if (scopeType === "agent") return agentNames.get(scopeId || "") || t("unknownAgent");
      return scopeLabel(scopeType);
    };

    type Group = { key: string; label: string; scopeType: string; scopeId: string | null; notes: ResourceRecord[] };
    const byScope = new Map<string, Group>();
    const ensure = (scopeType: string, scopeId: string | null) => {
      const key = scopeKeyOf(scopeType, scopeId);
      if (!byScope.has(key)) byScope.set(key, { key, label: labelFor(scopeType, scopeId), scopeType, scopeId, notes: [] });
      return byScope.get(key)!;
    };

    for (const resource of filteredResources) {
      ensure(resource.scopeType, resource.scopeType === "company" ? null : resource.scopeId).notes.push(resource);
    }
    // Scopes that only hold a just-created (still empty) folder must still appear.
    for (const pf of pendingFolders) {
      const { scopeType, scopeId } = parseScopeKey(pf.scopeKey);
      ensure(scopeType, scopeId);
    }
    // Company always shows, so there is always somewhere to create the first note.
    ensure("company", null);

    const rank = (key: string) => key === "company" ? 0 : key.startsWith("customer:") ? 1 : key.startsWith("project:") ? 2 : key.startsWith("agent:") ? 3 : 4;

    return Array.from(byScope.values()).map((group) => {
      const extraPaths = pendingFolders.filter((pf) => pf.scopeKey === group.key).map((pf) => pf.path);
      const tree = buildResourceFolderTree(group.notes, extraPaths);
      const notesByFolder = new Map<string, ResourceRecord[]>();
      for (const note of group.notes) {
        const path = normalizeResourcePath(note.path);
        if (!notesByFolder.has(path)) notesByFolder.set(path, []);
        notesByFolder.get(path)!.push(note);
      }
      for (const list of notesByFolder.values()) {
        list.sort((a, b) => (a.displayName || a.name).localeCompare(b.displayName || b.name));
      }
      return { ...group, tree, notesByFolder, rootNotes: notesByFolder.get("") || [] };
    }).sort((a, b) => rank(a.key) - rank(b.key) || a.label.localeCompare(b.label));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- scopeLabel only reads t
  }, [agents, customers, filteredResources, pendingFolders, projects, t]);

  useEffect(() => {
    if (!selectedResource) return;
    setDraftTitle(selectedResource.displayName || selectedResource.name);
    setDraftContent(selectedResource.configText || "");
    setDraftScopeType(selectedResource.scopeType);
    setDraftPath(selectedResource.path || "");
    setDraftScopeId(selectedResource.scopeId || "");
    setDraftInject(injectOf(selectedResource));
    setDraftSummary(selectedResource.summary || "");
    setPublicationStatus(noteStatus(selectedResource.configText || "") === "draft" ? "draft" : "active");
    void loadBrainInsights(selectedResource.id);
  }, [selectedResource]);

  async function loadBrainInsights(resourceId: string) {
    try {
      const [backlinksRes, graphRes] = await Promise.all([
        fetch(`/api/resources/${resourceId}/backlinks`, { cache: "no-store" }),
        fetch(`/api/resources/${resourceId}/graph`, { cache: "no-store" }),
      ]);
      const backlinksBody = await backlinksRes.json();
      const graphBody = await graphRes.json();
      setInsights({
        outgoing: backlinksBody.outgoing || [],
        backlinks: backlinksBody.backlinks || [],
        tags: backlinksBody.tags || [],
        versions: backlinksBody.versions || [],
        graph: graphBody || { nodes: [], edges: [] },
      });
    } catch (error) {
      console.error(error);
      toast.error(t("insightsFailed"));
    }
  }

  async function refreshResources() {
    const response = await fetch("/api/resources", { cache: "no-store" });
    if (response.ok) setResources((await response.json()).resources || []);
  }

  function toggleFolder(scopeKey: string, path: string) {
    const key = folderKey(scopeKey, path);
    setExpandedFolders((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  function toggleScope(scopeKey: string) {
    setExpandedScopes((current) => {
      const next = new Set(current);
      if (next.has(scopeKey)) next.delete(scopeKey); else next.add(scopeKey);
      return next;
    });
  }

  function openNewFolderDialog(scopeKey: string, parentPath: string) {
    setNewFolderScope(scopeKey);
    setNewFolderParentPath(normalizeResourcePath(parentPath));
    setNewFolderName("");
    setNewFolderOpen(true);
  }

  function createFolder() {
    const path = buildResourceChildPath(newFolderParentPath, newFolderName);
    if (!path) return toast.error(newFolderName.includes("/") ? t("folder.noSlash") : t("folder.enterName"));
    const scopeKey = newFolderScope || "company";

    // A folder only becomes real once a note lives in it; hold it (with its
    // scope) until then. It appears in the tree WITHOUT hiding anything else.
    setPendingFolders((current) =>
      current.some((pf) => pf.scopeKey === scopeKey && pf.path === path) ? current : [...current, { scopeKey, path }],
    );
    setExpandedScopes((current) => { const next = new Set(current); next.add(scopeKey); return next; });
    setExpandedFolders((current) => {
      const next = new Set(current);
      [...resourcePathAncestors(path), path].forEach((p) => next.add(folderKey(scopeKey, p)));
      return next;
    });
    setNewFolderOpen(false);
    setNewFolderName("");
    setNewFolderParentPath("");
    toast.success(t("folder.ready", { path }));
  }

  async function renameFolder() {
    const target = renameFolderTarget;
    const toPath = normalizeResourcePath(renameFolderValue);
    if (!target || !toPath || target.path === toPath) { setRenameFolderTarget(null); return; }
    const { scopeKey, path: fromPath } = target;

    const response = await fetch("/api/resources/folders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fromPath, toPath, ...parseScopeKey(scopeKey) }),
    });
    const body = await response.json();
    if (!response.ok) { setRenameFolderTarget(null); return toast.error(body.error || t("folder.renameFailed")); }

    // Re-file only this scope's notes so the tree updates without a reload.
    setResources((current) => current.map((resource) => {
      if (scopeKeyOf(resource.scopeType, resource.scopeType === "company" ? null : resource.scopeId) !== scopeKey) return resource;
      const notePath = normalizeResourcePath(resource.path);
      if (notePath !== fromPath && !notePath.startsWith(`${fromPath}/`)) return resource;
      return { ...resource, path: `${toPath}${notePath.slice(fromPath.length)}` };
    }));
    setPendingFolders((current) => current.map((pf) => (pf.scopeKey === scopeKey && pf.path === fromPath ? { ...pf, path: toPath } : pf)));
    setRenameFolderTarget(null);
    toast.success(body.moved ? t("folder.renamedMoved", { path: toPath, count: body.moved }) : t("folder.renamed", { path: toPath }));
  }

  async function deleteFolder() {
    const target = deleteFolderTarget;
    if (!target) return;
    const { scopeKey, path } = target;
    const inFolder = (p: string) => p === path || p.startsWith(`${path}/`);

    // Empty (pending-only) folder — just drop it locally.
    const group = scopeGroups.find((g) => g.key === scopeKey);
    const noteCount = group ? group.notes.filter((n) => inFolder(normalizeResourcePath(n.path))).length : 0;
    if (noteCount === 0) {
      setPendingFolders((current) => current.filter((pf) => !(pf.scopeKey === scopeKey && inFolder(pf.path))));
      setDeleteFolderTarget(null);
      toast.success(t("folder.removed", { path }));
      return;
    }

    const response = await fetch("/api/resources/folders", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, ...parseScopeKey(scopeKey) }),
    });
    const body = await response.json();
    if (!response.ok) { setDeleteFolderTarget(null); return toast.error(body.error || t("folder.deleteFailed")); }

    setResources((current) => current.filter((resource) => {
      if (scopeKeyOf(resource.scopeType, resource.scopeType === "company" ? null : resource.scopeId) !== scopeKey) return true;
      return !inFolder(normalizeResourcePath(resource.path));
    }));
    setPendingFolders((current) => current.filter((pf) => !(pf.scopeKey === scopeKey && inFolder(pf.path))));
    if (selectedResource && inFolder(normalizeResourcePath(selectedResource.path)) &&
        scopeKeyOf(selectedResource.scopeType, selectedResource.scopeType === "company" ? null : selectedResource.scopeId) === scopeKey) {
      setSelectedResourceId(null);
    }
    setDeleteFolderTarget(null);
    toast.success(t("folder.deleted", { path, count: body.deleted ?? noteCount }));
  }

  function renderNoteRow(note: ResourceRecord, depth: number): ReactNode {
    return (
      <ContextMenu key={note.id}>
        <ContextMenuTrigger asChild>
          <button
            onClick={() => { setSelectedResourceId(note.id); setMobilePane("note"); }}
            style={{ paddingLeft: `${depth * 12 + 8}px` }}
            className={cn("group flex min-h-10 w-full cursor-pointer items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-sm transition-colors lg:min-h-0", selectedResourceId === note.id ? "bg-cyan-400/10 text-cyan-100" : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100")}
          >
            <IconFileText className={cn("h-3.5 w-3.5 shrink-0", selectedResourceId === note.id ? "text-cyan-300" : "text-zinc-600 group-hover:text-zinc-400")} />
            <span className="min-w-0 flex-1 truncate">{note.displayName || note.name}</span>
            {noteStatus(note.configText || "") === "draft" && <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-amber-300">{t("draftBadge")}</span>}
            {injectOf(note) !== "on_request" && <span className="h-1.5 w-1.5 rounded-full bg-cyan-400" title={t("injected")} />}
          </button>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-48 border-zinc-800 bg-zinc-950 text-zinc-100">
          <ContextMenuItem onClick={() => { setSelectedResourceId(note.id); setMobilePane("note"); }}>
            <IconFileText className="h-3.5 w-3.5" /> {t("open")}
          </ContextMenuItem>
          <ContextMenuItem variant="destructive" onClick={() => setDeleteDialogTarget(note)}>
            <IconTrash className="h-3.5 w-3.5" /> {t("deleteNote")}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
  }

  function renderFolderNode(group: { key: string; notesByFolder: Map<string, ResourceRecord[]> }, node: ResourceFolderNode, depth: number): ReactNode {
    const isCollapsed = !expandedFolders.has(folderKey(group.key, node.path));
    const childNotes = group.notesByFolder.get(node.path) || [];
    return (
      <div key={folderKey(group.key, node.path)}>
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              role="button"
              tabIndex={0}
              onClick={() => toggleFolder(group.key, node.path)}
              onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggleFolder(group.key, node.path); } }}
              style={{ paddingLeft: `${depth * 12 + 8}px` }}
              className="group flex min-h-10 w-full cursor-pointer items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-sm text-zinc-400 transition-colors hover:bg-zinc-900 hover:text-zinc-100 lg:min-h-0"
            >
              <span className="rounded p-0.5 text-zinc-500">
                {isCollapsed ? <IconChevronRight className="h-3 w-3" /> : <IconChevronDown className="h-3 w-3" />}
              </span>
              {isCollapsed ? <IconFolder className="h-3.5 w-3.5 shrink-0 text-amber-300/70" /> : <IconFolderOpen className="h-3.5 w-3.5 shrink-0 text-amber-300/70" />}
              <span className="min-w-0 flex-1 truncate" title={node.path}>{node.name}</span>
              <span className="text-[11px] text-zinc-600">{node.totalCount}</span>
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent className="w-52 border-zinc-800 bg-zinc-950 text-zinc-100">
            <ContextMenuItem onClick={() => createResource(group.key, node.path)}>
              <IconPlus className="h-3.5 w-3.5" /> {t("newNoteHere")}
            </ContextMenuItem>
            <ContextMenuItem onClick={() => openNewFolderDialog(group.key, node.path)}>
              <IconFolderPlus className="h-3.5 w-3.5" /> {t("newSubfolder")}
            </ContextMenuItem>
            <ContextMenuItem onClick={() => { setRenameFolderTarget({ scopeKey: group.key, path: node.path }); setRenameFolderValue(node.path); }}>
              <IconPencil className="h-3.5 w-3.5" /> {t("renameMove")}
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onClick={() => setDeleteFolderTarget({ scopeKey: group.key, path: node.path })}>
              <IconTrash className="h-3.5 w-3.5" /> {t("deleteFolder")}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
        {!isCollapsed && (
          <>
            {node.children.map((child) => renderFolderNode(group, child, depth + 1))}
            {childNotes.map((note) => renderNoteRow(note, depth + 1))}
          </>
        )}
      </div>
    );
  }

  async function createResource(scopeKey: string = "company", path: string = "") {
    const { scopeType, scopeId } = parseScopeKey(scopeKey);
    const cleanPath = normalizeResourcePath(path);
    const title = "New Knowledge Rule";
    const response = await fetch("/api/resources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scopeType,
        scopeId,
        provider: "knowledge",
        resourceType: "knowledge_base",
        name: slugifyResourceKey(title),
        displayName: title,
        path: cleanPath,
        configText: `---\nscope: ${scopeType}\ntype: sop\nstatus: draft\nowner: operator\ntags:\n  - knowledge\n---\n\n# New Knowledge Rule\n\nWrite one reusable rule, SOP, customer context note, or agent instruction here.\n\n## Rule\n\n- \n\n## Related\n\n- [[Company Operating Doctrine]]`,
        isShared: false,
      }),
    });
    const body = await response.json();
    if (!response.ok) return toast.error(body.error || t("createFailed"));
    setResources((current) => [body.resource, ...current]);
    setSelectedResourceId(body.resource.id);
    setMobilePane("note");
    // The folder is now real, so drop its pending placeholder and reveal it.
    setPendingFolders((current) => current.filter((pf) => !(pf.scopeKey === scopeKey && pf.path === cleanPath)));
    setExpandedScopes((current) => { const next = new Set(current); next.add(scopeKey); return next; });
    setExpandedFolders((current) => {
      const next = new Set(current);
      [...resourcePathAncestors(cleanPath), cleanPath].forEach((p) => next.add(folderKey(scopeKey, p)));
      return next;
    });
    toast.success(t("created"));
  }

  async function createLinkedResource() {
    const parentTitle = selectedResource ? (selectedResource.displayName || selectedResource.name) : "Company Operating Doctrine";
    const title = "New Linked Note";
    const response = await fetch("/api/resources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scopeType: selectedResource?.scopeType || "company",
        scopeId: selectedResource?.scopeType === "company" ? null : selectedResource?.scopeId || null,
        provider: "knowledge",
        resourceType: "knowledge_base",
        name: slugifyResourceKey(title),
        displayName: title,
        configText: `---\nscope: ${selectedResource?.scopeType || "company"}\ntype: knowledge-note\nstatus: draft\nowner: operator\ntags:\n  - knowledge\n---\n\n# ${title}\n\nShort reusable note.\n\n## Related\n\n- [[${parentTitle}]]`,
        isShared: false,
      }),
    });
    const body = await response.json();
    if (!response.ok) return toast.error(body.error || t("linkedFailed"));
    setResources((current) => [body.resource, ...current]);
    setSelectedResourceId(body.resource.id);
    setMobilePane("note");
    toast.success(t("linkedCreated"));
  }

  function selectAdjacentResource(direction: "previous" | "next") {
    if (!selectedResourceId || filteredResources.length === 0) return;
    const index = filteredResources.findIndex((resource) => resource.id === selectedResourceId);
    if (index < 0) {
      setSelectedResourceId(filteredResources[0].id);
      return;
    }
    const offset = direction === "previous" ? -1 : 1;
    const nextIndex = (index + offset + filteredResources.length) % filteredResources.length;
    setSelectedResourceId(filteredResources[nextIndex].id);
  }

  async function saveSelectedResource() {
    if (!selectedResource || isSaving) return;
    setIsSaving(true);
    try {
      const response = await fetch(`/api/resources/${selectedResource.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: slugifyResourceKey(draftTitle),
          displayName: draftTitle,
          path: draftPath,
          scopeType: draftScopeType,
          scopeId: draftScopeType === "company" ? null : draftScopeId || null,
          provider: selectedResource.provider || "knowledge",
          resourceType: selectedResource.resourceType || "knowledge_base",
          configText: setNoteStatus(unescapeWikilinkBrackets(draftContent), publicationStatus),
          isShared: draftInject !== "on_request",
          inject: draftInject,
          summary: draftSummary,
          changeSummary: "Operator updated Knowledge & Rules entry",
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || t("saveFailed"));
      setResources((current) => current.map((resource) => resource.id === selectedResource.id ? { ...resource, ...body.resource } : resource));
      await loadBrainInsights(selectedResource.id);
      toast.success(t("saved"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("saveFailed"));
    } finally {
      setIsSaving(false);
    }
  }

  async function updatePublicationStatus(nextStatus: "draft" | "active") {
    if (!selectedResource || isSaving) return;
    const previousStatus = publicationStatus;
    setPublicationStatus(nextStatus);
    setIsSaving(true);
    try {
      const response = await fetch(`/api/resources/${selectedResource.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: slugifyResourceKey(draftTitle),
          displayName: draftTitle,
          scopeType: draftScopeType,
          scopeId: draftScopeType === "company" ? null : draftScopeId || null,
          provider: selectedResource.provider || "knowledge",
          resourceType: selectedResource.resourceType || "knowledge_base",
          configText: setNoteStatus(unescapeWikilinkBrackets(draftContent), nextStatus),
          isShared: draftInject !== "on_request",
          inject: draftInject,
          summary: draftSummary,
          changeSummary: nextStatus === "active" ? "Operator published Knowledge & Rules entry" : "Operator moved Knowledge & Rules entry to draft",
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || t("statusFailed"));
      setResources((current) => current.map((resource) => resource.id === selectedResource.id ? { ...resource, ...body.resource } : resource));
      await loadBrainInsights(selectedResource.id);
      toast.success(nextStatus === "active" ? t("published") : t("movedToDraft"));
    } catch (error) {
      setPublicationStatus(previousStatus);
      toast.error(error instanceof Error ? error.message : t("statusFailed"));
    } finally {
      setIsSaving(false);
    }
  }

  async function archiveSelectedResource() {
    if (!selectedResource) return;
    if (confirmingDelete !== selectedResource.id) {
      setConfirmingDelete(selectedResource.id);
      setTimeout(() => setConfirmingDelete(null), 4000);
      return;
    }
    setConfirmingDelete(null);
    const response = await fetch(`/api/resources/${selectedResource.id}`, { method: "DELETE" });
    if (!response.ok) return toast.error(t("deleteFailed"));
    const remaining = resources.filter((resource) => resource.id !== selectedResource.id);
    setResources(remaining);
    setSelectedResourceId(remaining[0]?.id || null);
    toast.success(t("deleted"));
  }

  async function confirmDeleteFromContextMenu() {
    if (!deleteDialogTarget || isDeletingDialog) return;
    setIsDeletingDialog(true);
    try {
      const response = await fetch(`/api/resources/${deleteDialogTarget.id}`, { method: "DELETE" });
      if (!response.ok) throw new Error(t("deleteFailed"));
      const remaining = resources.filter((resource) => resource.id !== deleteDialogTarget.id);
      setResources(remaining);
      if (selectedResourceId === deleteDialogTarget.id) setSelectedResourceId(remaining[0]?.id || null);
      toast.success(t("deleted"));
      setDeleteDialogTarget(null);
    } catch {
      toast.error(t("deleteFailed"));
    } finally {
      setIsDeletingDialog(false);
    }
  }

  const newFolderScopeLabel =
    scopeGroups.find((group) => group.key === newFolderScope)?.label ||
    scopeLabel(parseScopeKey(newFolderScope).scopeType);
  const newFolderLocation = [newFolderScopeLabel, newFolderParentPath].filter(Boolean).join(" / ");

  return (
    <div className="mx-auto flex min-h-0 max-w-[1800px] flex-col gap-4 lg:h-[calc(100dvh-5.5rem)]">
      <PageHeader
        eyebrow={t("eyebrow")}
        title={t("title")}
        description={t("description")}
        actions={isAdmin ? <StarterNotesButton /> : undefined}
      />
      <div data-tour="knowledge" className="min-h-0 flex-1 overflow-visible rounded-2xl border border-zinc-800 bg-zinc-950 shadow-2xl shadow-black/20 lg:overflow-hidden">
      <div className="flex min-h-[360px] sm:min-h-[500px] flex-col lg:h-full">
        {/* Three panes need ~1280px of content; on narrower desktops the graph and properties sit under the editor. */}
        <div className="grid grid-cols-1 border-b border-zinc-800 bg-zinc-950/95 lg:grid-cols-[260px_minmax(0,1fr)] xl:grid-cols-[300px_minmax(0,1fr)_360px]">
          <div className={cn("h-11 items-center justify-between border-b border-zinc-800 px-3 lg:border-b-0 lg:border-r", mobilePane === "note" ? "hidden lg:flex" : "flex")}>
            <div className="flex items-center gap-1.5 text-zinc-500">
              <button className="cursor-pointer rounded p-2.5 transition-colors hover:bg-zinc-900 hover:text-zinc-200 lg:p-1" title={t("newNote")} aria-label={t("newNote")} onClick={() => void createResource("company", "")}><IconFileText className="h-4 w-4" /></button>
              <button className="cursor-pointer rounded p-2.5 transition-colors hover:bg-zinc-900 hover:text-zinc-200 lg:p-1" title={t("newFolder")} aria-label={t("newFolder")} onClick={() => openNewFolderDialog("company", "")}><IconFolderPlus className="h-4 w-4" /></button>
              <button className="cursor-pointer rounded p-2.5 transition-colors hover:bg-zinc-900 hover:text-zinc-200 lg:p-1" title={t("newLinkedTitle")} aria-label={t("newLinked")} onClick={createLinkedResource}><IconPlus className="h-4 w-4" /></button>
              <button className="cursor-pointer rounded p-2.5 transition-colors hover:bg-zinc-900 hover:text-zinc-200 lg:p-1" title={t("refresh")} aria-label={t("refresh")} onClick={refreshResources}><IconRefresh className="h-4 w-4" /></button>
            </div>
            <button onClick={archiveSelectedResource} disabled={!selectedResource} className={cn("inline-flex min-h-10 cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 lg:min-h-0", isDeleteArmed ? "border-red-500/40 bg-red-500/10 text-red-300" : "border-transparent text-zinc-500 hover:bg-red-500/10 hover:text-red-300")}>
              <IconTrash className="h-3.5 w-3.5" /> {isDeleteArmed ? t("confirmAgain") : t("deleteNote")}
            </button>
          </div>
          <div className={cn("h-11 items-center justify-between border-b border-zinc-800 px-4 lg:border-b-0 lg:border-r", mobilePane === "list" ? "hidden lg:flex" : "flex")}>
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex items-center gap-1 text-zinc-600">
                <button onClick={() => selectAdjacentResource("previous")} className="cursor-pointer rounded p-2.5 transition-colors hover:bg-zinc-900 hover:text-zinc-300 lg:p-1" title={t("previousNote")} aria-label={t("previousNote")}><IconArrowLeft className="h-4 w-4" /></button>
                <button onClick={() => selectAdjacentResource("next")} className="cursor-pointer rounded p-2.5 transition-colors hover:bg-zinc-900 hover:text-zinc-300 lg:p-1" title={t("nextNote")} aria-label={t("nextNote")}><IconArrowRight className="h-4 w-4" /></button>
              </div>
              <div className="hidden min-w-0 truncate 2xl:block text-xs text-zinc-500">
                <span>{t("title")}</span>
                {selectedResource && <span className="text-muted-foreground/50"> / </span>}
                {selectedResource && <span className="text-zinc-300">{draftTitle || t("untitled")}</span>}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 text-zinc-500">
              <button onClick={() => void updatePublicationStatus(publicationStatus === "draft" ? "active" : "draft")} disabled={!selectedResource || isSaving} className={cn("inline-flex min-h-10 cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-0", publicationStatus === "draft" ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-200 hover:bg-emerald-400/15" : "border-transparent text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200")}>
                {publicationStatus === "draft" && <IconCheck className="h-3.5 w-3.5" />} {publicationStatus === "draft" ? t("publish") : t("moveToDraft")}
              </button>
              <button onClick={saveSelectedResource} disabled={!selectedResource || isSaving} className="inline-flex min-h-10 cursor-pointer items-center gap-1 rounded-md bg-primary px-2.5 py-1 text-[11px] font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-0">
                <IconCheck className="h-3.5 w-3.5" /> {isSaving ? t("saving") : t("save")}
              </button>
              <button onClick={archiveSelectedResource} disabled={!selectedResource} className={cn("cursor-pointer rounded p-2.5 transition-colors disabled:cursor-not-allowed disabled:opacity-40 lg:p-1", isDeleteArmed ? "bg-red-500/10 text-red-300" : "text-zinc-500 hover:bg-red-500/10 hover:text-red-300")} title={isDeleteArmed ? t("confirmDelete") : t("deleteNote")} aria-label={isDeleteArmed ? t("confirmDelete") : t("deleteNote")}><IconTrash className="h-4 w-4" /></button>
            </div>
          </div>
          <div className="hidden h-11 items-center border-zinc-800 px-4 xl:flex">
            <div className="min-w-0 truncate text-xs text-zinc-500">
              {t("graphTitle")}
              {selectedResource && <span className="text-muted-foreground/50"> / </span>}
              {selectedResource && <span className="text-zinc-300">{t("graphOf", { title: draftTitle || t("untitled") })}</span>}
            </div>
          </div>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[260px_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)_minmax(0,30%)] xl:grid-cols-[300px_minmax(0,1fr)_360px] xl:grid-rows-1">
          <aside className={cn("flex-col border-b border-zinc-800 bg-zinc-950 min-h-[60dvh] lg:row-span-2 lg:min-h-0 lg:border-b-0 lg:border-r xl:row-span-1", mobilePane === "note" ? "hidden lg:flex" : "flex")}>
            <div className="border-b border-zinc-800 p-3">
              <div className="mb-3 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">{t("vaultExplorer")}</div>
              <div className="relative">
                <IconSearch className="absolute left-3 top-2.5 h-4 w-4 text-zinc-600" />
                <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("searchPlaceholder")} className="h-11 w-full rounded-md border border-zinc-800 bg-zinc-900 py-2 pl-9 pr-3 text-sm text-zinc-100 outline-none focus:border-cyan-400/60 lg:h-9" />
              </div>
              <div className="mt-3 flex items-center gap-2">
                {(["all", "shared", "drafts"] as const).map((item) => (
                  <button key={item} onClick={() => setFilter(item)} className={cn("min-h-9 cursor-pointer rounded-md px-2.5 py-1 text-[11px] font-medium capitalize transition-colors lg:min-h-0", filter === item ? "bg-zinc-800 text-zinc-100" : "text-zinc-500 hover:bg-zinc-900 hover:text-zinc-300")}>{t(`filters.${item}`)}</button>
                ))}
                <span className="ml-auto text-[11px] text-zinc-600">{t("noteCount", { count: filteredResources.length })}</span>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              <div className="space-y-3">
                {scopeGroups.map((group) => {
                  // With a single scope there is nothing to choose between: it starts open (toggling marks it closed).
                  const scopeCollapsed = scopeGroups.length > 1 ? !expandedScopes.has(group.key) : expandedScopes.has(group.key);
                  const isEmpty = group.tree.length === 0 && group.rootNotes.length === 0;
                  return (
                    <div key={group.key}>
                      <ContextMenu>
                        <ContextMenuTrigger asChild>
                          <div
                            role="button"
                            tabIndex={0}
                            onClick={() => toggleScope(group.key)}
                            onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggleScope(group.key); } }}
                            className="group flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400 transition-colors hover:bg-zinc-900 hover:text-zinc-200"
                          >
                            {scopeCollapsed ? <IconChevronRight className="h-3.5 w-3.5" /> : <IconChevronDown className="h-3.5 w-3.5" />}
                            <span className="min-w-0 flex-1 truncate">{group.label}</span>
                            <button
                              type="button"
                              aria-label={t("newFolderIn", { scope: group.label })}
                              onClick={(event) => { event.stopPropagation(); openNewFolderDialog(group.key, ""); }}
                              className="rounded p-0.5 text-zinc-600 opacity-100 transition-opacity hover:bg-zinc-800 hover:text-zinc-200 lg:opacity-0 lg:group-hover:opacity-100"
                            >
                              <IconFolderPlus className="h-3.5 w-3.5" />
                            </button>
                            <span className="text-muted-foreground/60">{group.notes.length}</span>
                          </div>
                        </ContextMenuTrigger>
                        <ContextMenuContent className="w-52 border-zinc-800 bg-zinc-950 text-zinc-100">
                          <ContextMenuItem onClick={() => createResource(group.key, "")}>
                            <IconPlus className="h-3.5 w-3.5" /> {t("newNote")}
                          </ContextMenuItem>
                          <ContextMenuItem onClick={() => openNewFolderDialog(group.key, "")}>
                            <IconFolderPlus className="h-3.5 w-3.5" /> {t("newFolder")}
                          </ContextMenuItem>
                        </ContextMenuContent>
                      </ContextMenu>
                      {!scopeCollapsed && (
                        <div className="mt-0.5 space-y-0.5">
                          {group.tree.map((node) => renderFolderNode(group, node, 1))}
                          {group.rootNotes.map((note) => renderNoteRow(note, 1))}
                          {isEmpty && <p className="py-1.5 pl-6 text-[11px] text-zinc-600">{t("scopeEmpty")}</p>}
                        </div>
                      )}
                    </div>
                  );
                })}
                {filteredResources.length === 0 && (resources.length > 0 ? (
                  <SharedEmptyState
                    compact
                    icon={IconSearch}
                    title={query.trim() ? t("noMatches") : filter === "drafts" ? t("noDrafts") : t("noShared")}
                    description={<button type="button" onClick={() => { setQuery(""); setFilter("all"); }} className="text-primary hover:underline">{t("showAll")}</button>}
                  />
                ) : (
                  <SharedEmptyState
                    compact
                    icon={IconFileText}
                    title={t("emptyTitle")}
                    description={t("emptyDescription")}
                  />
                ))}
              </div>
            </div>
          </aside>

          <main className={cn("flex min-h-0 flex-col bg-zinc-950", mobilePane === "list" ? "hidden lg:flex" : "flex")}>
            <button
              type="button"
              onClick={() => setMobilePane("list")}
              className="flex min-h-11 w-full cursor-pointer items-center gap-2 border-b border-zinc-800 px-4 text-sm text-zinc-300 transition-colors hover:bg-zinc-900 lg:hidden"
            >
              <IconArrowLeft className="h-4 w-4" /> {t("allNotes")}
            </button>
            {selectedResource ? (
              <>
                <div className="flex items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-950/90 px-4 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <IconFileText className="h-4 w-4 shrink-0 text-zinc-500" />
                    <input value={draftTitle} onChange={(event) => setDraftTitle(event.target.value)} className="min-w-0 flex-1 bg-transparent text-sm font-medium text-zinc-100 outline-none" />
                    {publicationStatus === "draft" && <span className="rounded border border-amber-500/20 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-amber-300">{t("draftBadge")}</span>}
                    {draftInject !== "on_request" && <span className="rounded border border-cyan-400/20 bg-cyan-400/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-cyan-300">{draftInject === "always" ? t("alwaysBadge") : t("indexBadge")}</span>}
                  </div>
                </div>
                <div className="min-h-0 flex-1 overflow-auto">
                  <MarkdownLiveEditor
                    key={selectedResource.id}
                    markdown={splitFrontmatter(selectedResource.configText || "").body}
                    onChange={(nextBody) => setDraftContent(joinFrontmatter(splitFrontmatter(draftContent).frontmatter, nextBody))}
                    placeholder={t("editorPlaceholder")}
                    className="mx-auto min-h-[620px] max-w-4xl px-4 py-4"
                  />
                </div>
              </>
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-zinc-500">{t("selectOrCreate")}</div>
            )}
          </main>

          <aside className={cn("flex min-h-0 flex-col overflow-y-auto border-t border-zinc-800 bg-zinc-950 lg:col-start-2 xl:col-start-auto xl:border-l xl:border-t-0", mobilePane === "list" ? "hidden lg:flex" : "flex")}>
            {selectedResource && (
              <>
                <details className="group shrink-0 border-b border-zinc-800" open={graphOpen} onToggle={(e) => setGraphOpen((e.currentTarget as HTMLDetailsElement).open)}>
                  <summary className="flex h-10 cursor-pointer select-none items-center justify-between px-3 text-xs font-semibold text-zinc-300 hover:bg-zinc-900/60">
                    <span>{t("graph")}</span>
                    <span className="font-normal text-zinc-500">{t("graphLinks", { count: insights.graph.edges.length })}</span>
                  </summary>
                  {graphOpen && <ExpandablePanel
                    className="h-[360px] overflow-hidden"
                    expandedClassName="overflow-hidden rounded-3xl border border-zinc-800 bg-zinc-950 shadow-2xl shadow-black/60"
                    label={t("expandGraph")}
                  >
                    {(expanded) => <div className="h-full"><LocalGraph key={expanded ? "expanded" : "collapsed"} graph={insights.graph} selectedId={selectedResource.id} showLabels={expanded} /></div>}
                  </ExpandablePanel>}
                </details>

                <div className="shrink-0 p-3">
                  <div className="grid grid-cols-3 gap-2 text-center text-[11px] text-zinc-500">
                    <div className="rounded-md border border-zinc-800 bg-zinc-950/60 px-2 py-1">{t.rich("stats.incoming", { count: insights.backlinks.length, n: (chunks) => <span className="text-zinc-200">{chunks}</span> })}</div>
                    <div className="rounded-md border border-zinc-800 bg-zinc-950/60 px-2 py-1">{t.rich("stats.outgoing", { count: insights.outgoing.length, n: (chunks) => <span className="text-zinc-200">{chunks}</span> })}</div>
                    <div className="rounded-md border border-zinc-800 bg-zinc-950/60 px-2 py-1">{t.rich("stats.words", { count: splitFrontmatter(draftContent).body.split(/\s+/).filter(Boolean).length, n: (chunks) => <span className="text-zinc-200">{chunks}</span> })}</div>
                  </div>
                  <details className="mt-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3">
                    <summary className="cursor-pointer text-xs font-semibold text-zinc-300">{t("properties")}</summary>
                    <div className="mt-3">
                      <label className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">{t("folderLabel")}</label>
                      <input
                        value={draftPath}
                        onChange={(event) => setDraftPath(event.target.value)}
                        placeholder={t("folderPlaceholder")}
                        spellCheck={false}
                        className="mt-1 h-9 w-full rounded-md border border-zinc-800 bg-zinc-950 px-2 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-cyan-400/60"
                      />
                      <p className="mt-1 text-[11px] text-zinc-600">
                        {t("folderHint")}
                      </p>
                    </div>

                    <div className="mt-3">
                      <label className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">{t("publicationStatus")}</label>
                      <Select value={publicationStatus} onChange={(event) => setPublicationStatus(event.target.value === "draft" ? "draft" : "active")} className="mt-1 h-9 w-full rounded-md border border-zinc-800 bg-zinc-950 px-2 text-sm text-zinc-100 outline-none focus:border-cyan-400/60">
                        <option value="draft">{t("statusDraft")}</option>
                        <option value="active">{t("statusPublished")}</option>
                      </Select>
                      <button onClick={() => void updatePublicationStatus(publicationStatus === "draft" ? "active" : "draft")} disabled={isSaving} className={cn("mt-2 inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-md border px-3 py-2 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50", publicationStatus === "draft" ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-200 hover:bg-emerald-400/15" : "border-amber-400/25 bg-amber-400/10 text-amber-200 hover:bg-amber-400/15")}>
                        <IconCheck className="h-3.5 w-3.5" />
                        {publicationStatus === "draft" ? t("publishNote") : t("moveBackToDraft")}
                      </button>
                      <p className="mt-1 text-[11px] leading-4 text-zinc-500">{t("publishedHint")}</p>

                      <label className="mt-3 block text-[11px] font-medium uppercase tracking-wider text-zinc-600">{t("scopeLabel")}</label>
                      <Select value={draftScopeType} onChange={(event) => setDraftScopeType(event.target.value)} className="mt-1 h-9 w-full rounded-md border border-zinc-800 bg-zinc-950 px-2 text-sm text-zinc-100 outline-none focus:border-cyan-400/60">
                        <option value="company">{t("scopes.company")}</option>
                        <option value="customer">{t("scopes.customer")}</option>
                        <option value="project">{t("scopes.project")}</option>
                        <option value="agent">{t("scopes.agent")}</option>
                      </Select>
                      {draftScopeType !== "company" && (
                        <Select value={draftScopeId} onChange={(event) => setDraftScopeId(event.target.value)} className="mt-2 h-9 w-full rounded-md border border-zinc-800 bg-zinc-950 px-2 text-sm text-zinc-100 outline-none focus:border-cyan-400/60">
                          <option value="">{t("chooseScope", { scope: scopeLabel(draftScopeType).toLowerCase() })}</option>
                          {(scopeOptions[draftScopeType as "customer" | "project" | "agent"] || []).map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
                        </Select>
                      )}
                      <div className="mt-3">
                        <span className="block text-[11px] font-medium uppercase tracking-wider text-zinc-600">{t("agentContext")}</span>
                        <div role="group" aria-label={t("injectionMode")} className="mt-1 grid grid-cols-3 gap-1 rounded-md border border-zinc-800 bg-zinc-950 p-1">
                          {INJECT_OPTIONS.map((option) => {
                            const active = draftInject === option.value;
                            return (
                              <button
                                key={option.value}
                                type="button"
                                aria-pressed={active}
                                onClick={() => setDraftInject(option.value)}
                                className={cn("cursor-pointer rounded px-2 py-1.5 text-[11px] font-semibold transition-colors", active ? "bg-cyan-400/15 text-cyan-200" : "text-zinc-500 hover:bg-zinc-900 hover:text-zinc-300")}
                              >
                                {t(`inject.${option.value}.label`)}
                              </button>
                            );
                          })}
                        </div>
                        <p className="mt-1 text-[11px] leading-4 text-zinc-600">{injectHint}</p>
                        {draftInject === "always" && (
                          <div className="mt-2 rounded-md border border-zinc-800 bg-zinc-950/60 px-2 py-1.5">
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="text-zinc-500">{t("alwaysBudget")}</span>
                              <span className={cn("font-semibold", alwaysBudget.over ? "text-amber-300" : "text-zinc-300")}>{t("budgetUsage", { used: alwaysBudget.used, budget: alwaysBudget.budget })}</span>
                            </div>
                            <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                              <div className={cn("h-full rounded-full", alwaysBudget.over ? "bg-amber-400" : "bg-cyan-400")} style={{ width: `${Math.min(100, (alwaysBudget.used / alwaysBudget.budget) * 100)}%` }} />
                            </div>
                            {alwaysBudget.over && <p className="mt-1 text-[11px] text-amber-300">{t("overBudget")}</p>}
                          </div>
                        )}
                      </div>

                      <label className="mt-3 block text-[11px] font-medium uppercase tracking-wider text-zinc-600">{t("summaryLabel")}</label>
                      <textarea
                        value={draftSummary}
                        onChange={(event) => setDraftSummary(event.target.value)}
                        maxLength={200}
                        rows={2}
                        placeholder={t("summaryPlaceholder")}
                        className="mt-1 w-full resize-y rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-cyan-400/60"
                      />
                      <p className="mt-1 text-[11px] text-zinc-600">{t("summaryHint", { length: draftSummary.trim().length })}</p>
                      {insights.tags.length > 0 && <div className="mt-3"><TagList tags={insights.tags} /></div>}
                      <button onClick={archiveSelectedResource} className={cn("mt-3 inline-flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs font-medium transition-colors", isDeleteArmed ? "bg-red-500/10 text-red-300" : "text-zinc-600 hover:text-red-300")}><IconArchive className="h-3.5 w-3.5" /> {isDeleteArmed ? t("confirmAgain") : t("deleteNote")}</button>
                    </div>
                  </details>
                  <details className="mt-2 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3">
                    <summary className="cursor-pointer text-xs font-semibold text-zinc-300">{t("linkedMentions")}</summary>
                    <div className="mt-3">
                      <LinkList title={t("outgoing")} links={insights.outgoing} empty={t("noOutgoing")} />
                      <div className="mt-3" />
                      <LinkList title={t("incoming")} links={insights.backlinks} empty={t("noIncoming")} />
                    </div>
                  </details>
                </div>
              </>
            )}
          </aside>
        </div>
      </div>

      <Dialog open={newFolderOpen} onOpenChange={(open) => {
        setNewFolderOpen(open);
        if (!open) {
          setNewFolderName("");
          setNewFolderParentPath("");
        }
      }}>
        <DialogContent className="border-zinc-800 bg-zinc-950 text-zinc-100 sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("newFolderTitle")}</DialogTitle>
            <DialogDescription className="text-zinc-400">
              {t("newFolderDescription")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">{t("location")}</span>
              <div className="flex min-h-9 items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/70 px-3 text-sm text-zinc-300">
                <IconFolder className="h-4 w-4 shrink-0 text-amber-300/70" />
                <span className="truncate">{newFolderLocation}</span>
              </div>
            </div>
            <label className="block space-y-1.5">
              <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">{t("folderName")}</span>
              <input
                autoFocus
                value={newFolderName}
                onChange={(event) => setNewFolderName(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter") createFolder(); }}
                placeholder={t("folderNamePlaceholder")}
                spellCheck={false}
                className="h-10 w-full rounded-md border border-zinc-800 bg-zinc-950 px-3 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/10"
              />
            </label>
            <p className="text-xs leading-5 text-zinc-500">
              {t("newFolderHint")}
            </p>
          </div>
          <DialogFooter>
            <button onClick={() => setNewFolderOpen(false)} className="cursor-pointer rounded-md border border-zinc-800 px-3 py-2 text-xs font-semibold text-zinc-300 hover:bg-zinc-900">{t("cancel")}</button>
            <button onClick={createFolder} className="cursor-pointer rounded-md bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90">{t("createFolder")}</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(renameFolderTarget)} onOpenChange={(open) => { if (!open) setRenameFolderTarget(null); }}>
        <DialogContent className="border-zinc-800 bg-zinc-950 text-zinc-100 sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("renameTitle")}</DialogTitle>
            <DialogDescription className="text-zinc-400">
              {t.rich("renameDescription", { path: renameFolderTarget?.path ?? "", hl: (chunks) => <span className="text-zinc-200">{chunks}</span> })}
            </DialogDescription>
          </DialogHeader>
          <input
            autoFocus
            value={renameFolderValue}
            onChange={(event) => setRenameFolderValue(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") void renameFolder(); }}
            spellCheck={false}
            className="h-9 w-full rounded-md border border-zinc-800 bg-zinc-950 px-2 text-sm text-zinc-100 outline-none focus:border-cyan-400/60"
          />
          <DialogFooter>
            <button onClick={() => setRenameFolderTarget(null)} className="cursor-pointer rounded-md border border-zinc-800 px-3 py-2 text-xs font-semibold text-zinc-300 hover:bg-zinc-900">{t("cancel")}</button>
            <button onClick={() => void renameFolder()} className="cursor-pointer rounded-md bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90">{t("save")}</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(deleteFolderTarget)} onOpenChange={(open) => { if (!open) setDeleteFolderTarget(null); }}>
        <DialogContent className="border-zinc-800 bg-zinc-950 text-zinc-100 sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("deleteFolderTitle", { path: deleteFolderTarget?.path ?? "" })}</DialogTitle>
            <DialogDescription className="text-zinc-400">
              {t.rich("deleteFolderDescription", { hl: (chunks) => <span className="text-zinc-200">{chunks}</span> })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <button onClick={() => setDeleteFolderTarget(null)} className="cursor-pointer rounded-md border border-zinc-800 px-3 py-2 text-xs font-semibold text-zinc-300 hover:bg-zinc-900">{t("cancel")}</button>
            <button onClick={() => void deleteFolder()} className="cursor-pointer rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs font-semibold text-red-300 hover:bg-red-500/15">{t("deleteFolder")}</button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(deleteDialogTarget)} onOpenChange={(open) => { if (!open && !isDeletingDialog) setDeleteDialogTarget(null); }}>
        <DialogContent className="border-zinc-800 bg-zinc-950 text-zinc-100 sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("deleteNoteTitle", { name: deleteDialogTarget?.displayName || deleteDialogTarget?.name || "" })}</DialogTitle>
            <DialogDescription className="text-zinc-400">{t("deleteNoteDescription")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <button type="button" onClick={() => setDeleteDialogTarget(null)} disabled={isDeletingDialog} className="cursor-pointer rounded-lg border border-zinc-800 bg-zinc-950 px-4 py-2 text-sm text-zinc-200 transition-colors hover:bg-zinc-900 disabled:cursor-not-allowed disabled:opacity-50">
              {t("cancel")}
            </button>
            <button type="button" onClick={() => void confirmDeleteFromContextMenu()} disabled={isDeletingDialog} className="cursor-pointer rounded-lg bg-rose-500 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-rose-400 disabled:cursor-not-allowed disabled:opacity-50">
              {isDeletingDialog ? t("deleting") : t("delete")}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      </div>
    </div>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return <div className="rounded-lg border border-dashed border-zinc-800 p-3 text-xs text-zinc-500">{children}</div>;
}

function TagList({ tags }: { tags: BrainTag[] }) {
  return <div className="flex flex-wrap gap-2">{tags.map((tag) => <span key={tag.id} className="rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 text-xs text-zinc-300">#{tag.tag}</span>)}</div>;
}

function LinkList({ title, links, empty }: { title: string; links: BrainLink[]; empty: string }) {
  const t = useTranslations("resources");
  return <div><div className="mb-2 text-[11px] font-medium uppercase tracking-wider text-zinc-600">{title}</div>{links.length ? <div className="space-y-2">{links.map((link) => <div key={link.id} className="rounded-lg border border-zinc-800 bg-zinc-950 p-2 text-xs text-zinc-300"><span>[[{link.linkText}]]</span>{!link.targetResourceId && <span className="ml-2 text-amber-300">{t("unresolved")}</span>}</div>)}</div> : <EmptyState>{empty}</EmptyState>}</div>;
}


type ForceNode = { id: string; label: string; unresolved: boolean; isShared: boolean; selected: boolean; val: number; x?: number; y?: number; [key: string]: unknown };
type ForceLink = { source: string; target: string; label: string; unresolved: boolean; [key: string]: unknown };

function useContainerSize<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    // Debounced: some canvas libraries only correctly normalize their
    // devicePixelRatio scaling on the FIRST non-default size they receive.
    // A ResizeObserver can otherwise fire more than once with different
    // transitional sizes while layout settles, feeding the canvas two
    // distinct sizes and leaving its transform matrix mis-scaled.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      clearTimeout(timeout);
      timeout = setTimeout(() => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }), 80);
    });
    observer.observe(element);
    return () => {
      clearTimeout(timeout);
      observer.disconnect();
    };
  }, []);
  return { ref, size };
}

/** Canvas colours per theme: the graph is drawn on a canvas, so CSS variables can't reach it. */
const GRAPH_PALETTE = {
  dark: {
    island: "bg-[radial-gradient(circle_at_50%_35%,rgba(99,102,241,0.16),transparent_32%),#09090b]",
    link: "rgba(129,140,248,0.65)", linkDim: "rgba(129,140,248,0.18)",
    unresolvedLink: "rgba(245,158,11,0.75)", unresolvedLinkDim: "rgba(245,158,11,0.25)",
    particle: "#a5b4fc", unresolvedParticle: "#fbbf24",
    nodeSelected: "#a78bfa", nodeUnresolved: "#f59e0b", nodeShared: "#818cf8", node: "#a1a1aa",
    labelSelected: "#e9d5ff", labelUnresolved: "#fde68a", label: "#d4d4d8",
  },
  light: {
    island: "bg-[radial-gradient(circle_at_50%_35%,rgba(99,102,241,0.10),transparent_32%),var(--card)]",
    link: "rgba(79,70,229,0.55)", linkDim: "rgba(79,70,229,0.14)",
    unresolvedLink: "rgba(217,119,6,0.75)", unresolvedLinkDim: "rgba(217,119,6,0.22)",
    particle: "#4f46e5", unresolvedParticle: "#d97706",
    nodeSelected: "#7c3aed", nodeUnresolved: "#d97706", nodeShared: "#4f46e5", node: "#71717a",
    labelSelected: "#5b21b6", labelUnresolved: "#92400e", label: "#27272a",
  },
};

function LocalGraph({ graph, selectedId, showLabels = false }: { graph: { nodes: GraphNode[]; edges: GraphEdge[] }; selectedId: string; showLabels?: boolean }) {
  const { ref: containerRef, size } = useContainerSize<HTMLDivElement>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const graphRef = useRef<any>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const palette = GRAPH_PALETTE[useIsDarkTheme() ? "dark" : "light"];
  const t = useTranslations("resources");
  const currentNoteLabel = t("currentNote");

  // Memoized against graph/selectedId only: node/link *objects* must stay
  // referentially stable across renders (d3-force mutates them in place with
  // x/y/vx/vy), or the simulation restarts from scratch on every unrelated
  // re-render (e.g. hover) and never settles into a spread-out layout.
  const { graphData, neighborMap } = useMemo(() => {
    const unresolvedNodes: UnresolvedGraphNode[] = graph.edges
      .filter((edge) => !edge.target)
      .slice(0, 8)
      .map((edge) => ({
        id: `unresolved:${edge.id}`,
        label: edge.label,
        scopeType: "unresolved",
        resourceType: "knowledge_base",
        isShared: false,
        tags: [],
        unresolved: true,
      }));
    const resolvedNodes = graph.nodes.length ? graph.nodes : [{ id: selectedId, label: currentNoteLabel, scopeType: "company", resourceType: "knowledge_base", isShared: false, tags: [] }];
    const rawNodes = [...resolvedNodes, ...unresolvedNodes].slice(0, 18);
    const nodeIds = new Set(rawNodes.map((node) => node.id));

    const computedLinks: ForceLink[] = graph.edges
      .map((edge) => ({ source: edge.source, target: edge.target || `unresolved:${edge.id}`, label: edge.label, unresolved: edge.unresolved }))
      .filter((edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target))
      .slice(0, 24);
    const computedConnectedNodeIds = new Set(computedLinks.flatMap((link) => [link.source, link.target]));
    const computedNeighborMap = new Map<string, Set<string>>();
    for (const link of computedLinks) {
      if (!computedNeighborMap.has(link.source)) computedNeighborMap.set(link.source, new Set());
      if (!computedNeighborMap.has(link.target)) computedNeighborMap.set(link.target, new Set());
      computedNeighborMap.get(link.source)!.add(link.target);
      computedNeighborMap.get(link.target)!.add(link.source);
    }

    const computedNodes: ForceNode[] = rawNodes.map((node) => {
      const unresolved = "unresolved" in node;
      const selected = node.id === selectedId;
      return { id: node.id, label: node.label, unresolved, isShared: node.isShared, selected, val: selected ? 9 : computedConnectedNodeIds.has(node.id) ? 5 : 3.5 };
    });

    return { graphData: { nodes: computedNodes, links: computedLinks }, connectedNodeIds: computedConnectedNodeIds, neighborMap: computedNeighborMap };
  }, [graph, selectedId, currentNoteLabel]);
  const { links } = graphData;

  useEffect(() => {
    // Re-fit repeatedly for a bit: node positions keep moving while the force
    // simulation settles, and a single early zoomToFit call locks onto a
    // still-clustered layout that never gets corrected afterwards.
    const interval = setInterval(() => graphRef.current?.zoomToFit(400, 32), 200);
    const stop = setTimeout(() => clearInterval(interval), 2000);
    return () => {
      clearInterval(interval);
      clearTimeout(stop);
    };
  }, [graphData, size.width, size.height]);

  const highlightNodes = hoveredNodeId ? new Set([hoveredNodeId, ...(neighborMap.get(hoveredNodeId) || [])]) : null;

  return (
    <div ref={containerRef} className={cn("relative h-full min-h-[360px] overflow-hidden", palette.island)}>
      {/* With no links there is nothing to draw: a lone note zoomed to fit fills the pane. */}
      {size.width > 0 && size.height > 0 && links.length > 0 && (
        <ForceGraph2D
          ref={graphRef}
          width={size.width}
          height={size.height}
          graphData={graphData}
          backgroundColor="rgba(0,0,0,0)"
          nodeRelSize={3}
          nodeLabel={showLabels ? (raw: unknown) => (raw as ForceNode).label : ""}
          onNodeHover={(raw: unknown) => setHoveredNodeId((raw as ForceNode | null)?.id || null)}
          linkColor={(raw: unknown) => {
            const link = raw as ForceLink;
            const dimmed = highlightNodes && !(highlightNodes.has(link.source as unknown as string) && highlightNodes.has(link.target as unknown as string));
            if (link.unresolved) return dimmed ? palette.unresolvedLinkDim : palette.unresolvedLink;
            return dimmed ? palette.linkDim : palette.link;
          }}
          linkWidth={1.4}
          linkDirectionalArrowLength={5}
          linkDirectionalArrowRelPos={1}
          linkDirectionalParticles={2}
          linkDirectionalParticleWidth={2}
          linkDirectionalParticleSpeed={0.006}
          linkDirectionalParticleColor={(raw: unknown) => ((raw as ForceLink).unresolved ? palette.unresolvedParticle : palette.particle)}
          cooldownTicks={120}
          d3VelocityDecay={0.35}
          nodeCanvasObject={(raw: unknown, ctx: CanvasRenderingContext2D, globalScale: number) => {
            const node = raw as ForceNode;
            const isHighlighted = !highlightNodes || highlightNodes.has(node.id);
            const color = node.selected ? palette.nodeSelected : node.unresolved ? palette.nodeUnresolved : node.isShared ? palette.nodeShared : palette.node;
            const radius = node.val;
            ctx.save();
            ctx.globalAlpha = isHighlighted ? 1 : 0.25;
            if (node.selected || hoveredNodeId === node.id) {
              ctx.shadowColor = color;
              ctx.shadowBlur = 14;
            }
            ctx.beginPath();
            ctx.arc(node.x || 0, node.y || 0, radius, 0, 2 * Math.PI);
            ctx.fillStyle = color;
            ctx.fill();
            ctx.shadowBlur = 0;
            if (showLabels || hoveredNodeId === node.id) {
              const fontSize = Math.max(10 / globalScale, 3.2);
              ctx.font = `${node.selected ? "700" : "500"} ${fontSize}px Inter, sans-serif`;
              ctx.textAlign = "left";
              ctx.textBaseline = "middle";
              ctx.fillStyle = node.selected ? palette.labelSelected : node.unresolved ? palette.labelUnresolved : palette.label;
              ctx.fillText(node.label.slice(0, 30), (node.x || 0) + radius + 3, node.y || 0);
            }
            ctx.restore();
          }}
        />
      )}
      {links.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-zinc-600">{t("noGraph")}</div>
      )}
      <p className="absolute bottom-3 left-3 right-3 rounded-md border border-zinc-800 bg-zinc-950/80 px-3 py-2 text-[11px] leading-4 text-zinc-500 backdrop-blur">
        {t("graphHint", { count: links.length })}
      </p>
    </div>
  );
}
