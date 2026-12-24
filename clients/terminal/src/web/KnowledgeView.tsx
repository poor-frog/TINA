"use client";
/** KnowledgeView — Notion-style Non-Tech Knowledge Hub (v3) for TINA's Production Web UI (`/?nav=knowledge`).
 *  - Compact Workspace Picker dropdown (`My Space`, Team Spaces, `Templates & Guides`, `+ Create new space`)
 *  - Single Unified Smart Search (filters titles immediately + searches content seamlessly)
 *  - Clean Topic-Based Sidebar (`Overview`, `Connections Map`, `Pages & Notes`, `Meeting Notes`,
 *    `Projects`, `People`, `Tasks`, `Uploaded Files`) with zero developer jargon by default
 *  - Friendly Library Overview home screen + clean single-bar Page Reader + YAML-free Page Editor
 *  - Inline Ask Tina Copilot drawer, Connections Map, Drag-and-Drop file uploads, Activity & Settings
 *    (with collapsible `Advanced · GitHub Sync`), and a subtle `Developer view` switch (OFF by default). */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode,
} from "react";
import { WebIcon } from "./Icons";
import { KnowledgeGraphCanvas } from "./KnowledgeGraphCanvas";
import { usePublishTinaUiState } from "./TinaCopilotProvider";
import { KnowledgeCopilotDrawer } from "./KnowledgeCopilotDrawer";
import { KnowledgeDocEditor } from "./KnowledgeDocEditor";
import { LucianSpaceSwitcher, type SpaceSwitcherSection } from "./lucian/LucianSpaceSwitcher";
import { LucianBreadcrumb, type BreadcrumbStep } from "./lucian/LucianBreadcrumb";
import { LucianScrollToc } from "./lucian/LucianScrollToc";
import { LucianSelectionTooltip } from "./lucian/LucianSelectionTooltip";
import { LucianSkeletonList } from "./lucian/LucianSkeletonCard";
import { LucianEmptyState } from "./lucian/LucianEmptyState";
import { LucianGlidingTooltipGroup } from "./lucian/LucianGlidingTooltip";
import { LucianSlidingTabs, type SlidingTabOption } from "./lucian/LucianSlidingTabs";
import { LucianMorphingNewMenu, type MorphingMenuAction } from "./lucian/LucianMorphingNewMenu";
import { LucianUploadDropOverlay } from "./lucian/LucianUploadDropOverlay";
import { LucianUploadProgressPanel, type UploadTaskItem } from "./lucian/LucianUploadProgressPanel";
import { LucianTypeNameConfirm } from "./lucian/LucianTypeNameConfirm";
import { LucianActivityChangelog } from "./lucian/LucianActivityChangelog";
import { LucianCopyInvite } from "./lucian/LucianCopyInvite";
import { LucianCheckbox, LucianSwitch } from "./lucian/LucianFormControls";
import { readKnowledgeCopilotOpen, writeKnowledgeCopilotOpen } from "./askSessionPersistence";
import {
  CATEGORY_BY_ID,
  LIBRARY_CATEGORIES,
  buildFriendlyMovePath,
  buildNewPageTemplate,
  categorizePath,
  ensureEntityFrontmatterForPath,
  fileExtensionBadge,
  friendlyPageTitle,
  friendlyRoleLabel,
  friendlyWorkspaceLabel,
  isUploadedOrNonMarkdown,
  parseDocumentClean,
  sectionFromPath,
  visibleHumanMetadata,
  type LibraryCategory,
  type NewPageKind,
} from "./knowledgeFriendly";
import { MdxDoc } from "../ui-kit/MdxDoc";
import { TreeView, type TreeNode as UiTreeNode } from "../ui-kit/TreeView";
import {
  DocMetaContext,
  DocNavContext,
  invalidateDocLinkCaches,
  resolveDocRef,
  type DocNavigate,
} from "../ui-kit/docLinks";
import { meetingSourceClock, meetingWikiReference, useMeetingWikiSource } from "../surfaces/meetingWikiSource";
import type { MeetingMock } from "../surfaces/meetingModel";
import { ApiError, presentError } from "../surfaces/apiClient";
import {
  activateWorkspace,
  archiveWorkspace,
  createSharedWorkspace,
  createWorkspace,
  deactivateWorkspace,
  deleteWorkspace,
  deleteWorkspaceDocument,
  getGitToken,
  gitRemoteStatus,
  leaveWorkspace,
  listSharedMemberships,
  listWorkspaceMembers,
  listWorkspaceTree,
  mintInvite,
  moveWorkspaceDocument,
  previewMoveWorkspaceDocument,
  publishWorkspace,
  pullWorkspace,
  pushWorkspace,
  readActiveSet,
  readAttachedWorkspaces,
  readWorkspaceDocument,
  readWorkspaceFile,
  readWorkspaceGit,
  readWorkspaceGitDiff,
  readWorkspacePurpose,
  renameWorkspace,
  saveWorkspaceDocument,
  searchWorkspaceContent,
  setSharedActive,
  shareEnableWorkspace,
  unshareWorkspace,
  uploadWorkspaceFiles,
  writeWorkspacePurpose,
  type ActiveMount,
  type AttachedWorkspaces,
  type DocumentMovePreview,
  type GitRemoteStatus,
  type GitState,
  type Membership,
  type SavedGitToken,
  type WorkspaceDocument,
  type WorkspaceMember,
  type WorkspaceSearchHit,
} from "../surfaces/workspaceApi";
import styles from "./knowledgeView.module.css";

type KnowledgeTab = "documents" | "graph" | "sync";

const CONTEXT_RAIL_TABS: ReadonlyArray<SlidingTabOption<"outline" | "sources">> = [
  { id: "outline", label: "Outline" },
  { id: "sources", label: "Sources" },
];

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback below
    }
  }
  if (typeof document === "undefined" || typeof document.execCommand !== "function") return false;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(ta);
  }
  return ok;
}

function MeetingSourceList({ check, meeting, limit }: {
  check: ReturnType<typeof useMeetingWikiSource>;
  meeting: string;
  limit?: number;
}) {
  const [openSource, setOpenSource] = useState<string | null>(null);
  const citations = check?.citations
    .filter((item) => item.kind === "transcript" && Number.isFinite(item.start_ms))
    .slice(0, limit);
  if (!citations?.length) {
    return <p className={styles.sourceHint}>{check
      ? "No verified transcript excerpts to show."
      : "Checking transcript sources…"}</p>;
  }
  return (
    <ul className={styles.sourceList}>
      {citations.map((item) => {
        const time = meetingSourceClock(item.start_ms);
        const sourceMeeting = item.meeting_id ?? meeting;
        const expanded = openSource === item.id;
        return (
          <li key={item.id}>
            <button type="button" className={styles.sourceJump} aria-expanded={expanded}
              onClick={() => setOpenSource(expanded ? null : item.id)}>
              <span className={styles.sourceTime}>{time}</span>
              <span className={styles.sourceExcerpt}>
                {item.meeting_title && String(sourceMeeting) !== meeting && <small>{item.meeting_title}</small>}
                <span>{item.quote}</span>
              </span>
            </button>
            {expanded && (
              <div className={styles.sourceDetail}>
                {item.speaker_name && <small>{item.speaker_name}</small>}
                <blockquote>{item.quote}</blockquote>
                {item.audio_available && item.segment_id && (
                  <audio controls preload="none" aria-label={`Play source audio at ${time}`}
                    src={`/api/transcripts/by-id/${encodeURIComponent(sourceMeeting)}/segments/${encodeURIComponent(item.segment_id)}/audio`} />
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

interface WorkspaceEntry {
  id: string;
  slug?: string;
  slotSlug?: string;
  rawName: string;
  name: string;
  kind: "personal" | "extra" | "shared" | "global";
  role?: string;
  roleLabel: string;
  mounted: boolean;
  readOnly: boolean;
}

interface ArchivedSpaceEntry {
  slotSlug: string;
  rawName: string;
  name: string;
}

type SpaceLifecycleModal =
  | {
      action: "delete";
      kind: "extra" | "shared" | "archived";
      slug: string;
      name: string;
      rawName: string;
    }
  | {
      action: "unshare";
      workspaceId: string;
      name: string;
      rawName: string;
    }
  | {
      action: "leave";
      workspaceId: string;
      name: string;
    };

interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  children: TreeNode[];
}

interface CrossSearchHit extends WorkspaceSearchHit {
  wsId: string;
  wsName: string;
}

interface HistoryEntry {
  wsId: string;
  path: string;
}

interface OutlineHeading {
  level: 2 | 3;
  text: string;
}

export interface KnowledgeDeepLink {
  ws?: string;
  doc?: string;
  tab?: KnowledgeTab;
}

const DEV_VIEW_STORAGE_KEY = "tina.knowledge.devView";

function readInitialDevView(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(DEV_VIEW_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function buildTree(paths: string[]): TreeNode[] {
  const root: TreeNode = { name: "", path: "", isDir: true, children: [] };
  for (const raw of [...paths].sort()) {
    const parts = raw.split("/").filter(Boolean);
    let cur = root;
    parts.forEach((part, idx) => {
      const isLeaf = idx === parts.length - 1;
      const curPath = parts.slice(0, idx + 1).join("/");
      let next = cur.children.find((c) => c.name === part && c.isDir === !isLeaf);
      if (!next) {
        next = { name: part, path: curPath, isDir: !isLeaf, children: [] };
        cur.children.push(next);
      }
      cur = next;
    });
  }
  const sortNodes = (nodes: TreeNode[]): TreeNode[] =>
    nodes
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
      .map((n) => (n.isDir ? { ...n, children: sortNodes(n.children) } : n));
  return sortNodes(root.children);
}

function extractHeadings(markdown: string): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  let inFence = false;
  for (const raw of markdown.split(/\r?\n/)) {
    if (raw.trim().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = raw.match(/^(#{2,3})\s+(.+?)\s*#*\s*$/);
    if (m) {
      headings.push({
        level: m[1].length as 2 | 3,
        text: m[2]
          .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
          .replace(/[*_`[\]]/g, "")
          .trim(),
      });
    }
  }
  return headings;
}

function toRawUiTreeNodes(nodes: TreeNode[]): UiTreeNode[] {
  return nodes.map((node) =>
    node.isDir
      ? {
          id: node.path,
          label: node.name,
          title: node.path,
          badge: node.children.length,
          children: toRawUiTreeNodes(node.children),
        }
      : {
          id: node.path,
          label: node.name,
          title: node.path,
        },
  );
}

function renderDiffLines(diff: string): ReactNode {
  return diff.split("\n").map((line, i) => {
    const isMeta =
      line.startsWith("@@") ||
      line.startsWith("diff ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ");
    const cls = isMeta
      ? styles.diffMeta
      : line.startsWith("+")
        ? styles.diffAdd
        : line.startsWith("-")
          ? styles.diffDel
          : "";
    return (
      <div key={i} className={cls}>
        {line || " "}
      </div>
    );
  });
}

function readUrlDeepLink(): KnowledgeDeepLink {
  if (typeof window === "undefined") return {};
  const sp = new URLSearchParams(window.location.search);
  const tabRaw = sp.get("tab");
  const tab: KnowledgeTab | undefined =
    tabRaw === "documents" || tabRaw === "graph" || tabRaw === "sync" ? tabRaw : undefined;
  return {
    ws: sp.get("ws") || undefined,
    doc: sp.get("doc") || undefined,
    tab,
  };
}

function syncKnowledgeUrl(wsSlug: string | undefined, docPath: string | null, tab: KnowledgeTab) {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (url.pathname !== "/") return;
  url.searchParams.set("nav", "knowledge");
  if (wsSlug) url.searchParams.set("ws", wsSlug);
  else url.searchParams.delete("ws");
  if (docPath) url.searchParams.set("doc", docPath);
  else url.searchParams.delete("doc");
  if (tab !== "documents" || docPath) url.searchParams.set("tab", tab);
  else url.searchParams.delete("tab");
  const next = `${url.pathname}?${url.searchParams.toString()}${url.hash}`;
  if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== next) {
    try {
      window.history.replaceState(window.history.state, "", next);
    } catch {
      /* ignore sandboxed history */
    }
  }
}

function resolveWorkspaceIdBySlug(workspaces: WorkspaceEntry[], wsParam?: string): string | null {
  if (!wsParam || wsParam === "personal") return "personal";
  if (wsParam === "_global" || wsParam === "global") return "global";
  const match = workspaces.find((w) => w.slug === wsParam || w.slotSlug === wsParam || w.id === wsParam);
  return match?.id ?? null;
}

const NEW_PAGE_CARDS: ReadonlyArray<{
  kind: NewPageKind;
  title: string;
  desc: string;
  icon: "fileText" | "edit" | "layers" | "user";
}> = [
  { kind: "wiki", title: "Page", desc: "Guide, spec, or shared doc", icon: "fileText" },
  { kind: "notes", title: "Quick Note", desc: "Scratchpad, ideas, or draft", icon: "edit" },
  { kind: "project", title: "Project", desc: "Goals, milestones & decisions", icon: "layers" },
  { kind: "person", title: "Person", desc: "Profile, role & meeting links", icon: "user" },
];

export function KnowledgeView({
  onAskTina,
  onOpenGitHubSettings,
  onOpenMeeting,
  meetings,
  initialTarget,
  onConsumeInitialTarget,
  onActiveWorkspaceChange,
}: {
  onAskTina: (prompt: string, mode?: "send" | "draft") => void;
  onOpenGitHubSettings?: () => void;
  onOpenMeeting?: (meetingId: string) => void;
  meetings?: readonly Pick<MeetingMock, "id" | "title">[];
  initialTarget?: KnowledgeDeepLink | null;
  onConsumeInitialTarget?: () => void;
  onActiveWorkspaceChange?: (wsSlug: string) => void;
}) {
  const bootLink = useMemo(() => initialTarget ?? readUrlDeepLink(), []); // eslint-disable-line react-hooks/exhaustive-deps
  const pendingDeepLinkRef = useRef<KnowledgeDeepLink | null>(
    bootLink.ws || bootLink.doc || bootLink.tab ? bootLink : null,
  );

  // ── Developer view preference (OFF by default) ───────────────────────
  const [devView, setDevView] = useState<boolean>(readInitialDevView);
  const toggleDevView = useCallback(() => {
    setDevView((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(DEV_VIEW_STORAGE_KEY, next ? "1" : "0");
      } catch {
        /* ignore storage errors */
      }
      return next;
    });
  }, []);

  // ── Workspaces & Picker state ────────────────────────────────────────
  const [attached, setAttached] = useState<AttachedWorkspaces>({ active: null, slots: {} });
  const [activeSet, setActiveSet] = useState<ActiveMount[]>([]);
  const [memberships, setMemberships] = useState<Membership[]>([]);
  const [hasGlobal, setHasGlobal] = useState(false);
  const [selectedWsId, setSelectedWsId] = useState<string>("personal");
  const [wsLoading, setWsLoading] = useState(true);
  const [wsMenuOpen, setWsMenuOpen] = useState(false);
  const [pageMenuOpen, setPageMenuOpen] = useState(false);
  const [mobileRailOpen, setMobileRailOpen] = useState(false);

  // Create space & lifecycle confirmation modals
  const [createWsOpen, setCreateWsOpen] = useState(false);
  const [newWsName, setNewWsName] = useState("");
  const [newWsShared, setNewWsShared] = useState(false);
  const [createWsError, setCreateWsError] = useState<string | null>(null);
  const [lifecycleModal, setLifecycleModal] = useState<SpaceLifecycleModal | null>(null);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState("");
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [spaceMembers, setSpaceMembers] = useState<WorkspaceMember[]>([]);
  const archivedSectionRef = useRef<HTMLElement>(null);

  // ── Library & Unified Search state ───────────────────────────────────
  const [files, setFiles] = useState<string[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [loadedTreeId, setLoadedTreeId] = useState<string | null>(null);
  const treeRequest = useRef(0);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set(["kg", "kg/entities", "docs", "wiki"]));
  const [collapsedCats, setCollapsedCats] = useState<Set<LibraryCategory>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [meetingNotesOnly, setMeetingNotesOnly] = useState(false);
  const [libraryLimit, setLibraryLimit] = useState(24);
  const [searchAllSpaces, setSearchAllSpaces] = useState(false);
  const [contentResults, setContentResults] = useState<{ key: string; hits: CrossSearchHit[] } | null>(null);
  const searchRequest = useRef(0);

  // ── Main pane navigation, Document, Copilot & History state ──────────
  const [activeTab, setActiveTab] = useState<KnowledgeTab>(bootLink.tab ?? "documents");
  const [selectedPath, setSelectedPath] = useState<string | null>(bootLink.doc ?? null);
  const [documentValue, setDoc] = useState<WorkspaceDocument | null>(null);
  const [loadedDocKey, setLoadedDocKey] = useState<string | null>(null);
  const docRequest = useRef(0);
  const [docLoading, setDocLoading] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [commitOnSave, setCommitOnSave] = useState(true);
  const [commitMsg, setCommitMsg] = useState("");
  const [copilotOpen, setCopilotOpen] = useState<boolean>(() => readKnowledgeCopilotOpen());
  const [copilotSeedPrompt, setCopilotSeedPrompt] = useState<string | null>(null);
  const [contextView, setContextView] = useState<"outline" | "sources" | null>("outline");
  const contextRef = useRef<HTMLElement>(null);

  useEffect(() => {
    writeKnowledgeCopilotOpen(copilotOpen);
  }, [copilotOpen]);
  const [graphRefreshKey, setGraphRefreshKey] = useState(0);
  const [backlinks, setBacklinks] = useState<WorkspaceSearchHit[]>([]);
  const [backlinksLoading, setBacklinksLoading] = useState(false);

  // Reading history stack (Back / Forward)
  const [navHistory, setNavHistory] = useState<HistoryEntry[]>([]);
  const [navIndex, setNavIndex] = useState<number>(-1);
  const navigatingHistoryRef = useRef(false);

  // Drag & drop upload state + #075 per-file upload progress queue
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const [uploadTasks, setUploadTasks] = useState<UploadTaskItem[]>([]);
  const [uploadPanelHovered, setUploadPanelHovered] = useState(false);
  const uploadTasksRef = useRef<UploadTaskItem[]>([]);
  uploadTasksRef.current = uploadTasks;
  const uploadIntervalsRef = useRef<Map<string, number>>(new Map());
  const uploadDismissTimerRef = useRef<number>(0);
  const pendingUploadsRef = useRef(0);

  useEffect(() => {
    const intervals = uploadIntervalsRef.current;
    return () => {
      for (const timerId of intervals.values()) window.clearInterval(timerId);
      intervals.clear();
      if (uploadDismissTimerRef.current) window.clearTimeout(uploadDismissTimerRef.current);
    };
  }, []);

  // Guard against missed dragleave events (fast pointer exit, outside drop, or Esc) so #032 overlay never sticks
  useEffect(() => {
    if (!dragActive) return;
    const clearDrag = () => {
      dragDepthRef.current = 0;
      setDragActive(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearDrag();
    };
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    window.addEventListener("blur", clearDrag);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
      window.removeEventListener("blur", clearDrag);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [dragActive]);

  // Auto-dismiss completed upload panel after 6s only when every item succeeded AND user isn't hovering/focusing it
  useEffect(() => {
    if (uploadDismissTimerRef.current) {
      window.clearTimeout(uploadDismissTimerRef.current);
      uploadDismissTimerRef.current = 0;
    }
    if (!uploadPanelHovered && uploadTasks.length > 0 && uploadTasks.every((t) => t.status === "ok")) {
      uploadDismissTimerRef.current = window.setTimeout(() => {
        uploadDismissTimerRef.current = 0;
        setUploadTasks((prev) => (prev.every((t) => t.status === "ok") ? [] : prev));
      }, 6000);
    }
  }, [uploadPanelHovered, uploadTasks]);

  // ── Modals: Create Page & Rename/Move Page ───────────────────────────
  const [newDocOpen, setNewDocOpen] = useState(false);
  const [newDocKind, setNewDocKind] = useState<NewPageKind>("wiki");
  const [newDocTitle, setNewDocTitle] = useState("");
  const [newDocCustomPath, setNewDocCustomPath] = useState("");
  const [newDocError, setNewDocError] = useState<string | null>(null);

  const [moveOpen, setMoveOpen] = useState(false);
  const [moveName, setMoveName] = useState("");
  const [moveSection, setMoveSection] = useState<"wiki" | "notes" | "project" | "person" | "task">("wiki");
  const [moveDest, setMoveDest] = useState("");
  const [moveUpdateLinks, setMoveUpdateLinks] = useState(true);
  const [movePreview, setMovePreview] = useState<DocumentMovePreview | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);

  // ── Activity, Settings & Advanced GitHub Sync state ──────────────────
  const [gitState, setGitState] = useState<GitState | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const gitRequestRef = useRef(0);
  const [remoteStatus, setRemoteStatus] = useState<GitRemoteStatus | null>(null);
  const [gitToken, setGitToken] = useState<SavedGitToken>({ set: false, masked: null });
  const [advancedSyncOpen, setAdvancedSyncOpen] = useState(false);
  const [expandedSha, setExpandedSha] = useState<string | null>(null);
  const [showDiffSha, setShowDiffSha] = useState<string | null>(null);
  const [diffsBySha, setDiffsBySha] = useState<Record<string, string>>({});
  const [diffErrorsBySha, setDiffErrorsBySha] = useState<Record<string, string>>({});
  const diffWorkspaceRef = useRef<string | undefined>(undefined);
  const [purpose, setPurpose] = useState("");
  const [purposeDraft, setPurposeDraft] = useState("");
  const [renameDraft, setRenameDraft] = useState("");
  const [publishRepoName, setPublishRepoName] = useState("");
  const [publishPrivate, setPublishPrivate] = useState(true);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [inviteCopied, setInviteCopied] = useState(false);
  const inviteCopyTimerRef = useRef<number>(0);

  useEffect(() => {
    setInviteCopied(false);
    if (inviteCopyTimerRef.current) {
      window.clearTimeout(inviteCopyTimerRef.current);
      inviteCopyTimerRef.current = 0;
    }
    return () => {
      if (inviteCopyTimerRef.current) {
        window.clearTimeout(inviteCopyTimerRef.current);
        inviteCopyTimerRef.current = 0;
      }
    };
  }, [inviteLink]);

  // ── Global status banners ────────────────────────────────────────────
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const docScrollRef = useRef<HTMLDivElement>(null);
  const docProseRef = useRef<HTMLDivElement>(null);

  // Automatically expand Advanced GitHub Sync when Developer view is enabled
  useEffect(() => {
    if (devView) setAdvancedSyncOpen(true);
  }, [devView]);

  // Reset modal-local errors whenever a modal opens or closes
  useEffect(() => {
    setNewDocError(null);
  }, [newDocOpen]);
  useEffect(() => {
    setMoveError(null);
  }, [moveOpen]);
  useEffect(() => {
    setCreateWsError(null);
  }, [createWsOpen]);

  const openLifecycleModal = useCallback((next: SpaceLifecycleModal) => {
    setLifecycleModal(next);
    setDeleteConfirmInput("");
    setLifecycleError(null);
  }, []);

  const closeLifecycleModal = useCallback(() => {
    if (busy) return;
    setLifecycleModal(null);
    setDeleteConfirmInput("");
    setLifecycleError(null);
  }, [busy]);

  // Close Space Lifecycle confirmation modal on Escape when idle
  useEffect(() => {
    if (!lifecycleModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        setLifecycleModal(null);
        setDeleteConfirmInput("");
        setLifecycleError(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lifecycleModal, busy]);

  // Close popovers on Escape or outside click
  useEffect(() => {
    if (!wsMenuOpen && !pageMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setWsMenuOpen(false);
        setPageMenuOpen(false);
      }
    };
    const onClick = () => {
      setWsMenuOpen(false);
      setPageMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onClick);
    };
  }, [wsMenuOpen, pageMenuOpen]);

  const workspaces = useMemo<WorkspaceEntry[]>(() => {
    const entries: WorkspaceEntry[] = [];
    const primaryMount = activeSet.find((m) => m.primary);
    const seedSlug = attached.active ?? "seed";
    const seedMeta = attached.slots[seedSlug];
    const personalRaw = seedMeta?.name || primaryMount?.name || "Personal";
    entries.push({
      id: "personal",
      slug: undefined,
      slotSlug: seedSlug,
      rawName: personalRaw,
      name: friendlyWorkspaceLabel(personalRaw, "personal"),
      kind: "personal",
      roleLabel: friendlyRoleLabel(undefined, "personal"),
      mounted: Boolean(primaryMount) || activeSet.length === 0,
      readOnly: false,
    });

    const sharedIds = new Set(memberships.map((m) => m.workspace_id));
    for (const [slotSlug, meta] of Object.entries(attached.slots)) {
      if (meta.archived || slotSlug === seedSlug || slotSlug === "seed-prev" || sharedIds.has(slotSlug)) continue;
      const isMounted = activeSet.some((m) => m.slug === slotSlug && m.role !== "shared");
      const raw = meta.name || meta.repo || slotSlug;
      entries.push({
        id: `extra:${slotSlug}`,
        slug: slotSlug,
        slotSlug,
        rawName: raw,
        name: friendlyWorkspaceLabel(raw, "extra"),
        kind: "extra",
        roleLabel: friendlyRoleLabel(undefined, "extra"),
        mounted: isMounted,
        readOnly: false,
      });
    }

    for (const mem of memberships) {
      const isMounted = activeSet.some((m) => m.role === "shared" && m.slug === mem.workspace_id);
      entries.push({
        id: `shared:${mem.workspace_id}`,
        slug: mem.workspace_id,
        slotSlug: mem.workspace_id,
        rawName: mem.workspace_id,
        name: friendlyWorkspaceLabel(mem.workspace_id, "shared"),
        kind: "shared",
        role: mem.role,
        roleLabel: friendlyRoleLabel(mem.role, "shared"),
        mounted: isMounted,
        readOnly: mem.role !== "owner" && mem.role !== "contributor",
      });
    }

    if (hasGlobal) {
      entries.push({
        id: "global",
        slug: "_global",
        slotSlug: "_global",
        rawName: "Platform Guide (_global)",
        name: friendlyWorkspaceLabel("Platform Guide", "global"),
        kind: "global",
        role: "read-only",
        roleLabel: friendlyRoleLabel("read-only", "global"),
        mounted: true,
        readOnly: true,
      });
    }

    return entries;
  }, [attached, activeSet, memberships, hasGlobal]);

  const archivedSpaces = useMemo<ArchivedSpaceEntry[]>(() => {
    const seedSlug = attached.active ?? "seed";
    const sharedIds = new Set(memberships.map((m) => m.workspace_id));
    const list: ArchivedSpaceEntry[] = [];
    for (const [slotSlug, meta] of Object.entries(attached.slots)) {
      if (!meta.archived || slotSlug === seedSlug || slotSlug === "seed-prev" || sharedIds.has(slotSlug)) continue;
      const raw = meta.name || meta.repo || slotSlug;
      list.push({
        slotSlug,
        rawName: raw,
        name: friendlyWorkspaceLabel(raw, "extra"),
      });
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [attached, memberships]);

  const activeWs = useMemo<WorkspaceEntry>(
    () => workspaces.find((w) => w.id === selectedWsId) ?? workspaces[0],
    [workspaces, selectedWsId],
  );
  const activeTreeWorkspace = useRef(activeWs);
  useLayoutEffect(() => {
    const previous = activeTreeWorkspace.current;
    if (previous.id !== activeWs.id || previous.slug !== activeWs.slug || previous.slotSlug !== activeWs.slotSlug) {
      treeRequest.current += 1;
    }
    activeTreeWorkspace.current = activeWs;
  }, [activeWs]);
  const doc = loadedDocKey === `${activeWs.slug ?? ""}/${selectedPath}` ? documentValue : null;

  const isUnsaved = editing && doc !== null && draft !== doc.content;
  const confirmDiscardDraft = useCallback((): boolean => {
    if (!isUnsaved) return true;
    if (typeof window === "undefined") return true;
    return window.confirm("You have unsaved changes. Discard them?");
  }, [isUnsaved]);

  // ── Apply external deep-link (e.g. from Cmd+K Global Search or Sidebar) ─
  useEffect(() => {
    if (!initialTarget) return;
    pendingDeepLinkRef.current = initialTarget;
    if (initialTarget.tab) setActiveTab(initialTarget.tab);
    const resolvedWs = resolveWorkspaceIdBySlug(workspaces, initialTarget.ws);
    if (resolvedWs) {
      if (!initialTarget.doc && resolvedWs !== selectedWsId) {
        setSelectedPath("");
      }
      setSelectedWsId(resolvedWs);
    }
    if (initialTarget.doc) setSelectedPath(initialTarget.doc);
    onConsumeInitialTarget?.();
  }, [initialTarget, workspaces, selectedWsId, onConsumeInitialTarget]);

  // ── Load workspace catalog ───────────────────────────────────────────
  const loadWorkspaces = useCallback(async () => {
    setWsLoading(true);
    try {
      const [att, act, mem, globalTree] = await Promise.all([
        readAttachedWorkspaces().catch(() => ({ active: null, slots: {} })),
        readActiveSet().catch(() => ({ subject: "", active: [] })),
        listSharedMemberships().catch(() => []),
        listWorkspaceTree({ slug: "_global" }).catch(() => null),
      ]);
      setAttached(att);
      setActiveSet(act.active);
      setMemberships(mem);
      setHasGlobal(Array.isArray(globalTree) && globalTree.length > 0);
    } finally {
      setWsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkspaces();
  }, [loadWorkspaces]);

  // Honor URL `?ws=` once workspace list is hydrated
  useEffect(() => {
    if (wsLoading || !pendingDeepLinkRef.current?.ws) return;
    const targetId = resolveWorkspaceIdBySlug(workspaces, pendingDeepLinkRef.current.ws);
    if (targetId) {
      setSelectedWsId(targetId);
      pendingDeepLinkRef.current = { ...pendingDeepLinkRef.current, ws: undefined };
    }
  }, [wsLoading, workspaces]);

  // Sync URL query params on navigation
  useEffect(() => {
    if (wsLoading || !activeWs) return;
    syncKnowledgeUrl(activeWs.slug, selectedPath, activeTab);
    onActiveWorkspaceChange?.(activeWs.slug ?? "");
  }, [wsLoading, activeWs, selectedPath, activeTab, onActiveWorkspaceChange]);

  // Record Back / Forward reading history whenever a page opens
  const knowledgeUiState = useMemo(
    () =>
      activeWs
        ? {
            active_workspace_slug: activeWs.slug || "personal",
            ...(selectedPath ? { active_doc_path: selectedPath } : {}),
          }
        : null,
    [activeWs, selectedPath],
  );
  usePublishTinaUiState("knowledge", knowledgeUiState);

  useEffect(() => {
    if (!activeWs || !selectedPath) return;
    if (navigatingHistoryRef.current) {
      navigatingHistoryRef.current = false;
      return;
    }
    setNavHistory((prev) => {
      const cur = prev[navIndex];
      if (cur && cur.wsId === activeWs.id && cur.path === selectedPath) return prev;
      const trimmed = prev.slice(0, navIndex + 1);
      const next = [...trimmed, { wsId: activeWs.id, path: selectedPath }].slice(-40);
      setNavIndex(next.length - 1);
      return next;
    });
  }, [activeWs?.id, selectedPath]); // eslint-disable-line react-hooks/exhaustive-deps

  const canGoBack = navIndex > 0;
  const canGoForward = navIndex >= 0 && navIndex < navHistory.length - 1;

  const goHistory = useCallback(
    (delta: -1 | 1) => {
      const targetIdx = navIndex + delta;
      const entry = navHistory[targetIdx];
      if (!entry || !confirmDiscardDraft()) return;
      navigatingHistoryRef.current = true;
      setNavIndex(targetIdx);
      setEditing(false);
      setSelectedWsId(entry.wsId);
      setSelectedPath(entry.path);
      setActiveTab("documents");
    },
    [navIndex, navHistory, confirmDiscardDraft],
  );

  // Alt+Left / Alt+Right shortcuts for Back / Forward
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.key === "ArrowLeft" && canGoBack) {
        e.preventDefault();
        goHistory(-1);
      } else if (e.altKey && e.key === "ArrowRight" && canGoForward) {
        e.preventDefault();
        goHistory(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canGoBack, canGoForward, goHistory]);

  // ── Load file list & space metadata ──────────────────────────────────
  const loadTreeAndMeta = useCallback(async (ws: WorkspaceEntry, keepSelection = true) => {
    const active = activeTreeWorkspace.current;
    if (ws.id !== active.id || ws.slug !== active.slug || ws.slotSlug !== active.slotSlug) return;
    const request = ++treeRequest.current;
    setTreeLoading(true);
    setError(null);
    try {
      const opts = ws.slug ? { slug: ws.slug } : undefined;
      const [treeFiles, wsPurpose] = await Promise.all([
        listWorkspaceTree(opts),
        ws.kind === "global"
          ? Promise.resolve("Built-in starter guides, handbooks, and email templates available across every space.")
          : readWorkspacePurpose(opts).catch(() => ""),
      ]);
      if (request !== treeRequest.current) return;
      setFiles(treeFiles);
      setLoadedTreeId(ws.id);
      setPurpose(wsPurpose);
      setPurposeDraft(wsPurpose);
      setRenameDraft(ws.name);
      setPublishRepoName(
        `tina-${ws.rawName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "knowledge"}`,
      );
      const pendingDoc = pendingDeepLinkRef.current?.doc;
      if (pendingDoc && treeFiles.includes(pendingDoc)) {
        pendingDeepLinkRef.current = { ...pendingDeepLinkRef.current, doc: undefined };
        setSelectedPath(pendingDoc);
      } else {
        setSelectedPath((prev) => {
          if (keepSelection && prev && treeFiles.includes(prev)) return prev;
          return null; // Land on the friendly Library Overview!
        });
      }
    } catch (err) {
      if (request !== treeRequest.current) return;
      setFiles([]);
      setLoadedTreeId(ws.id);
      setSelectedPath(null);
      setError(presentError(err).headline);
    } finally {
      if (request === treeRequest.current) setTreeLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!activeWs) return;
    gitRequestRef.current += 1;
    diffWorkspaceRef.current = activeWs.id;
    setEditing(false);
    setInviteLink(null);
    setSpaceMembers([]);
    setGitState(null);
    setGitError(null);
    setGitLoading(false);
    setExpandedSha(null);
    setShowDiffSha(null);
    setDiffsBySha({});
    setDiffErrorsBySha({});
    void loadTreeAndMeta(activeWs, Boolean(pendingDeepLinkRef.current?.doc));
  }, [activeWs?.id, activeWs?.slug, activeWs?.slotSlug]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Load selected document ───────────────────────────────────────────
  const loadDocument = useCallback(async (path: string | null, slug?: string) => {
    const request = ++docRequest.current;
    if (!path) {
      setDoc(null);
      setLoadedDocKey(null);
      setDocLoading(false);
      setDraft("");
      return;
    }
    setDocLoading(true);
    setEditing(false);
    try {
      const loaded = await readWorkspaceDocument(path, slug ? { slug } : undefined);
      if (request !== docRequest.current) return;
      setDoc(loaded);
      setDraft(loaded.content);
      setError(null);
    } catch {
      if (request !== docRequest.current) return;
      try {
        const raw = await readWorkspaceFile(path, slug ? { slug } : undefined);
        if (request !== docRequest.current) return;
        if (raw === null) {
          setDoc(null);
          setDraft("");
        } else {
          setDoc({ content: raw, sha256: "", writable: false });
          setDraft(raw);
        }
      } catch (err) {
        if (request !== docRequest.current) return;
        setDoc(null);
        setError(presentError(err).headline);
      }
    } finally {
      if (request === docRequest.current) {
        setLoadedDocKey(`${slug ?? ""}/${path}`);
        setDocLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadDocument(selectedPath, activeWs?.slug);
  }, [selectedPath, activeWs?.slug, loadDocument]);

  // ── Parsed document, TOC outline, meeting provenance & backlinks ─────
  const parsedDoc = useMemo(
    () => (doc && selectedPath ? parseDocumentClean(doc.content, selectedPath) : null),
    [doc, selectedPath],
  );
  const outlineHeadings = useMemo(
    () => (parsedDoc ? extractHeadings(parsedDoc.bodyWithoutLeadingH1) : []),
    [parsedDoc],
  );
  const humanMeta = useMemo(
    () => (parsedDoc ? visibleHumanMetadata(parsedDoc.fieldMap) : []),
    [parsedDoc],
  );
  const selectedSource = selectedPath && parsedDoc && doc
    ? meetingWikiReference(selectedPath, doc.content) : null;

  useEffect(() => {
    setContextView("outline");
  }, [selectedPath, activeWs?.id]);

  useEffect(() => {
    if (!selectedPath || !activeWs || activeTab !== "documents" || isUploadedOrNonMarkdown(selectedPath)) {
      setBacklinks([]);
      return;
    }
    const queryTerm = parsedDoc?.explicitTitle || (selectedPath.split("/").pop() ?? "").replace(/\.md$/i, "");
    if (!queryTerm || queryTerm.length < 2 || queryTerm.toLowerCase() === "readme" || queryTerm === "Space Home") {
      setBacklinks([]);
      return;
    }
    let alive = true;
    setBacklinksLoading(true);
    void searchWorkspaceContent(`[[${queryTerm}`, activeWs.slug ? { slug: activeWs.slug } : undefined)
      .then((res) => {
        if (!alive) return;
        const uniqueByPath = new Map<string, WorkspaceSearchHit>();
        for (const hit of res.hits) {
          if (hit.path !== selectedPath && !uniqueByPath.has(hit.path)) {
            uniqueByPath.set(hit.path, hit);
          }
        }
        setBacklinks([...uniqueByPath.values()].slice(0, 12));
      })
      .catch(() => {
        if (alive) setBacklinks([]);
      })
      .finally(() => {
        if (alive) setBacklinksLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [selectedPath, activeWs, activeTab, parsedDoc]);

  // ── Unified Smart Search (debounced full-text + instant title filter) ─
  const contentQuery = searchQuery.trim();
  const contentSearchKey = JSON.stringify([activeWs.id, activeWs.slotSlug, searchAllSpaces, contentQuery]);
  const currentResults = contentResults?.key === contentSearchKey ? contentResults : null;
  const contentHits = currentResults?.hits ?? [];
  const searchingContent = contentQuery.length >= 2 && !currentResults;
  const executeContentSearch = useCallback(async () => {
    if (contentQuery.length < 2) return;
    const request = ++searchRequest.current;
    const targets = searchAllSpaces ? workspaces : [activeWs];
    const settled = await Promise.all(targets.map(async (ws) => {
      try {
        const res = await searchWorkspaceContent(contentQuery, ws.slug ? { slug: ws.slug } : undefined);
        return res.hits.map<CrossSearchHit>((hit) => ({ ...hit, wsId: ws.id, wsName: ws.name }));
      } catch {
        return [];
      }
    }));
    if (request !== searchRequest.current) return;
    const dedup = new Map<string, CrossSearchHit>();
    for (const hit of settled.flat()) {
      const key = `${hit.wsId}:${hit.path}`;
      if (!dedup.has(key)) dedup.set(key, hit);
    }
    setContentResults({ key: contentSearchKey, hits: [...dedup.values()].slice(0, 40) });
  }, [activeWs, contentQuery, contentSearchKey, searchAllSpaces, workspaces]);

  useEffect(() => {
    if (contentQuery.length < 2) return;
    const timer = window.setTimeout(() => {
      void executeContentSearch();
    }, 200);
    return () => window.clearTimeout(timer);
  }, [contentQuery, executeContentSearch]);

  // ── Load Activity & GitHub Sync when on Activity & Settings view ─────
  const loadGitAndSync = useCallback(async (ws: WorkspaceEntry) => {
    const req = ++gitRequestRef.current;
    setGitLoading(true);
    setGitError(null);
    const opts = ws.slug ? { slug: ws.slug } : undefined;
    const [gitOutcome, rs, tok, members] = await Promise.all([
      readWorkspaceGit(opts)
        .then((data) => ({ ok: true as const, data }))
        .catch((err: unknown) => ({ ok: false as const, message: presentError(err).headline })),
      ws.kind === "global" ? Promise.resolve(null) : gitRemoteStatus(opts).catch(() => null),
      ws.kind === "global"
        ? Promise.resolve({ set: false, masked: null })
        : getGitToken().catch(() => ({ set: false, masked: null })),
      ws.kind === "shared" && ws.slug
        ? listWorkspaceMembers(ws.slug).catch(() => [])
        : Promise.resolve([]),
    ]);
    if (req !== gitRequestRef.current) return;
    if (gitOutcome.ok) {
      setGitState(gitOutcome.data);
      setGitError(null);
    } else {
      setGitError(gitOutcome.message);
    }
    setRemoteStatus(rs);
    setGitToken(tok);
    setSpaceMembers(members);
    setGitLoading(false);
  }, []);

  useEffect(() => {
    if (activeTab === "sync" && activeWs) {
      void loadGitAndSync(activeWs);
      return () => {
        gitRequestRef.current += 1;
      };
    }
    gitRequestRef.current += 1;
    setGitLoading(false);
  }, [activeTab, activeWs, loadGitAndSync]);

  // Refresh after inline Ask Tina commits edits
  const handleWorkspaceMutated = useCallback(() => {
    if (!activeWs) return;
    invalidateDocLinkCaches();
    setGraphRefreshKey((k) => k + 1);
    void loadTreeAndMeta(activeWs, true);
    if (selectedPath) void loadDocument(selectedPath, activeWs.slug);
  }, [activeWs, selectedPath, loadTreeAndMeta, loadDocument]);

  // ── In-place [[wikilink]] navigation ─────────────────────────────────
  const handleDocNavigate: DocNavigate = useCallback(
    (detail) => {
      if (!confirmDiscardDraft()) return;
      void (async () => {
        const targetSlug = "slug" in detail ? detail.slug : activeWs?.slug;
        const resolved = await resolveDocRef(
          { path: detail.path, wikilink: detail.wikilink },
          { path: selectedPath ?? undefined, slug: targetSlug },
        );
        if (!resolved) {
          setError(`Page not found: ${detail.wikilink || detail.path || ""}`);
          return;
        }
        if (resolved.slug && resolved.slug !== activeWs?.slug) {
          const match = workspaces.find((w) => w.slug === resolved.slug);
          if (match) setSelectedWsId(match.id);
        }
        setActiveTab("documents");
        setSelectedPath(resolved.path);
      })();
    },
    [activeWs?.slug, selectedPath, workspaces, confirmDiscardDraft],
  );

  // ── Library grouping (non-tech mode) & raw tree (developer view) ─────
  const userVisibleFiles = useMemo(
    () => (devView ? files : files.filter((f) => categorizePath(f) !== "system")),
    [files, devView],
  );

  const groupedLibrary = useMemo(() => {
    const map = new Map<LibraryCategory, string[]>();
    for (const cat of LIBRARY_CATEGORIES) map.set(cat.id, []);
    for (const f of userVisibleFiles) {
      const cat = categorizePath(f);
      if (cat === "system") continue;
      map.set(cat, [...(map.get(cat) ?? []), f]);
    }
    return LIBRARY_CATEGORIES.map((meta) => ({
      meta,
      items: (map.get(meta.id) ?? []).sort((a, b) =>
        friendlyPageTitle(a).localeCompare(friendlyPageTitle(b)),
      ),
    })).filter((g) => g.items.length > 0);
  }, [userVisibleFiles]);

  const treeNodes = useMemo(() => buildTree(files), [files]);
  const rawUiTreeNodes = useMemo(() => toRawUiTreeNodes(treeNodes), [treeNodes]);
  const expandedDirIds = useMemo(() => [...expandedDirs], [expandedDirs]);

  const handleExpandedDirsChange = useCallback((ids: string[]) => {
    setExpandedDirs(new Set(ids));
  }, []);

  useEffect(() => {
    if (!selectedPath) return;
    const cat = categorizePath(selectedPath);
    if (cat !== "system") {
      setCollapsedCats((prev) => {
        if (!prev.has(cat)) return prev;
        const next = new Set(prev);
        next.delete(cat);
        return next;
      });
    }
    const segs = selectedPath.split("/").filter(Boolean);
    if (segs.length > 1) {
      setExpandedDirs((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (let k = 0; k < segs.length - 1; k++) {
          const dir = segs.slice(0, k + 1).join("/");
          if (!next.has(dir)) {
            next.add(dir);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [selectedPath]);

  const openPage = useCallback(
    (path: string, targetWsId?: string) => {
      if (!confirmDiscardDraft()) return;
      if (targetWsId && targetWsId !== activeWs?.id) {
        pendingDeepLinkRef.current = { doc: path };
        setSelectedWsId(targetWsId);
      }
      setEditing(false);
      setSelectedPath(path);
      setActiveTab("documents");
      setMobileRailOpen(false);
    },
    [activeWs?.id, confirmDiscardDraft],
  );

  // ── Document mutations ───────────────────────────────────────────────
  const handleSaveDoc = useCallback(async () => {
    if (!selectedPath || !doc?.writable || !activeWs) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const titleLabel = friendlyPageTitle(selectedPath, draft);
      const res = await saveWorkspaceDocument({
        path: selectedPath,
        content: draft,
        expected_sha256: doc.sha256 || null,
        slug: activeWs.slug,
        commit: devView ? commitOnSave : true,
        commit_message: (devView && commitMsg.trim()) || `Update ${titleLabel}`,
      });
      setDoc({ content: draft, sha256: res.sha256, writable: true });
      setEditing(false);
      setCommitMsg("");
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);
      setNotice(
        devView && res.commit
          ? `Saved & committed (${res.commit.slice(0, 7)})`
          : res.commit_error || "Saved your changes.",
      );
    } catch (err) {
      setError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  }, [selectedPath, doc, activeWs, draft, devView, commitOnSave, commitMsg]);

  const handleCreateDoc = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeWs || activeWs.readOnly) return;
    const tpl = buildNewPageTemplate(newDocKind, newDocTitle);
    const targetPath = (devView && newDocCustomPath.trim() ? newDocCustomPath.trim() : tpl.path).replace(/^\/+/, "");
    if (!targetPath.endsWith(".md")) {
      setNewDocError("Page path must end with .md");
      return;
    }
    if (files.includes(targetPath)) {
      setNewDocError("A page with this name already exists in this section. Choose a different title.");
      return;
    }
    setBusy(true);
    setNewDocError(null);
    setError(null);
    setNotice(null);
    try {
      await saveWorkspaceDocument({
        path: targetPath,
        content: tpl.content,
        expected_sha256: null,
        slug: activeWs.slug,
        commit: true,
        commit_message: `Create ${newDocTitle.trim() || friendlyPageTitle(targetPath)}`,
      });
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);
      setNewDocOpen(false);
      setNewDocTitle("");
      setNewDocCustomPath("");
      setNewDocError(null);
      await loadTreeAndMeta(activeWs, true);
      setActiveTab("documents");
      setSelectedPath(targetPath);
      setNotice(`Created "${newDocTitle.trim() || friendlyPageTitle(targetPath)}".`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setNewDocError("A page with this name already exists in this section. Choose a different title.");
      } else {
        setNewDocError(presentError(err).headline);
      }
    } finally {
      setBusy(false);
    }
  };

  const openMoveDialog = () => {
    if (!selectedPath) return;
    setPageMenuOpen(false);
    setMoveName(friendlyPageTitle(selectedPath, doc?.content));
    setMoveSection(sectionFromPath(selectedPath));
    setMoveDest(selectedPath);
    setMovePreview(null);
    setMoveError(null);
    setMoveOpen(true);
  };

  const effectiveMoveDest = devView
    ? moveDest.trim()
    : buildFriendlyMovePath(moveSection, moveName || "Untitled");

  const ensureEntityBeforeMove = async (): Promise<string> => {
    if (!selectedPath || !doc?.sha256 || !activeWs) return doc?.sha256 ?? "";
    const upgraded = ensureEntityFrontmatterForPath(
      doc.content,
      effectiveMoveDest,
      devView ? undefined : moveName,
    );
    if (upgraded === doc.content) return doc.sha256;
    const saved = await saveWorkspaceDocument({
      path: selectedPath,
      content: upgraded,
      expected_sha256: doc.sha256,
      slug: activeWs.slug,
      commit: false,
      commit_message: `Prepare ${friendlyPageTitle(effectiveMoveDest)} entity metadata`,
    });
    setDoc({ content: upgraded, sha256: saved.sha256, writable: doc.writable });
    setDraft(upgraded);
    return saved.sha256;
  };

  const handlePreviewMove = async () => {
    if (!selectedPath || !doc?.sha256 || !effectiveMoveDest || !activeWs) return;
    setBusy(true);
    setMoveError(null);
    setError(null);
    try {
      const currentSha = await ensureEntityBeforeMove();
      const preview = await previewMoveWorkspaceDocument({
        path: selectedPath,
        destination: effectiveMoveDest,
        expected_sha256: currentSha,
        slug: activeWs.slug,
        update_links: moveUpdateLinks,
      });
      setMovePreview(preview);
    } catch (err) {
      setMoveError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmMove = async () => {
    if (!selectedPath || !doc?.sha256 || !effectiveMoveDest || !activeWs) return;
    setBusy(true);
    setMoveError(null);
    setError(null);
    setNotice(null);
    try {
      const currentSha = await ensureEntityBeforeMove();
      let plan = movePreview;
      // In non-tech mode (or if frontmatter was just upgraded), automatically preview + apply in one click.
      if (moveUpdateLinks && (!plan || currentSha !== doc.sha256)) {
        plan = await previewMoveWorkspaceDocument({
          path: selectedPath,
          destination: effectiveMoveDest,
          expected_sha256: currentSha,
          slug: activeWs.slug,
          update_links: true,
        });
      }
      const res = await moveWorkspaceDocument({
        path: selectedPath,
        destination: effectiveMoveDest,
        expected_sha256: currentSha,
        slug: activeWs.slug,
        update_links: moveUpdateLinks && Boolean(plan),
        expected_plan: plan?.fingerprint ?? null,
      });
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);
      setMoveOpen(false);
      setMovePreview(null);
      setMoveError(null);
      await loadTreeAndMeta(activeWs, false);
      setSelectedPath(res.path);
      setNotice(
        res.updated_links
          ? `Moved to "${friendlyPageTitle(res.path)}" and updated ${res.updated_links} link(s).`
          : `Moved to "${friendlyPageTitle(res.path)}".`,
      );
    } catch (err) {
      setMoveError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteDoc = async () => {
    if (!selectedPath || !doc?.sha256 || !doc.writable || !activeWs) return;
    setPageMenuOpen(false);
    const label = friendlyPageTitle(selectedPath, doc.content);
    if (typeof window !== "undefined" && !window.confirm(`Delete "${label}"? This cannot be undone.`)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await deleteWorkspaceDocument({
        path: selectedPath,
        expected_sha256: doc.sha256,
        slug: activeWs.slug,
      });
      invalidateDocLinkCaches();
      setGraphRefreshKey((k) => k + 1);
      setNotice(`Deleted "${label}".`);
      await loadTreeAndMeta(activeWs, false);
    } catch (err) {
      setError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const runSingleFileUpload = useCallback(
    async (task: UploadTaskItem): Promise<{ ok: boolean; count: number; error?: string }> => {
      const prevTimer = uploadIntervalsRef.current.get(task.id);
      if (prevTimer) window.clearInterval(prevTimer);
      const tickId = window.setInterval(() => {
        setUploadTasks((prev) =>
          prev.map((item) =>
            item.id === task.id && item.status === "uploading"
              ? { ...item, progress: Math.min(0.88, item.progress + (0.88 - item.progress) * 0.28) }
              : item,
          ),
        );
      }, 180);
      uploadIntervalsRef.current.set(task.id, tickId);

      try {
        const res = await uploadWorkspaceFiles([task.file], task.slug ? { slug: task.slug } : undefined);
        const activeTick = uploadIntervalsRef.current.get(task.id);
        if (activeTick) {
          window.clearInterval(activeTick);
          uploadIntervalsRef.current.delete(task.id);
        }
        setUploadTasks((prev) =>
          prev.map((item) =>
            item.id === task.id ? { ...item, status: "ok", progress: 1, error: undefined } : item,
          ),
        );
        return { ok: true, count: Math.max(1, res.files.length) };
      } catch (err) {
        const activeTick = uploadIntervalsRef.current.get(task.id);
        if (activeTick) {
          window.clearInterval(activeTick);
          uploadIntervalsRef.current.delete(task.id);
        }
        const headline = presentError(err).headline;
        setUploadTasks((prev) =>
          prev.map((item) =>
            item.id === task.id ? { ...item, status: "bad", error: headline } : item,
          ),
        );
        return { ok: false, count: 0, error: headline };
      }
    },
    [],
  );

  const performUpload = useCallback(
    async (fileList: File[]) => {
      if (!fileList.length || !activeWs || activeWs.readOnly) return;
      const targetWs = activeWs;
      pendingUploadsRef.current += 1;
      setBusy(true);
      setError(null);
      setNotice(null);
      const now = Date.now();
      const batch: UploadTaskItem[] = fileList.map((file, idx) => ({
        id: `up-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        file,
        name: file.name,
        size: file.size,
        workspaceName: targetWs.name,
        workspaceId: targetWs.id,
        slug: targetWs.slug,
        progress: 0.14,
        status: "uploading",
      }));
      // Keep every active or failed task visible (never silently drop retryable files); cap only finished history
      setUploadTasks((prev) => {
        const keepActiveOrFailed = prev.filter((item) => item.status !== "ok");
        const keepRecentDone = prev.filter((item) => item.status === "ok").slice(0, 6);
        return [...batch, ...keepActiveOrFailed, ...keepRecentDone];
      });
      try {
        const UPLOAD_CONCURRENCY = 3;
        const results: Array<{ ok: boolean; count: number; error?: string }> = new Array(batch.length);
        let cursor = 0;
        const worker = async () => {
          while (cursor < batch.length) {
            const idx = cursor++;
            results[idx] = await runSingleFileUpload(batch[idx]);
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(UPLOAD_CONCURRENCY, batch.length) }, () => worker()),
        );
        const uploadedCount = results.reduce((sum, r) => sum + (r?.ok ? r.count : 0), 0);
        const firstErr = results.find((r) => r && !r.ok)?.error;
        if (uploadedCount > 0) {
          invalidateDocLinkCaches();
          await loadTreeAndMeta(targetWs, true);
          setNotice(`Uploaded ${uploadedCount} file(s) to ${targetWs.name}.`);
        }
        if (firstErr && uploadedCount === 0) {
          setError(firstErr);
        }
      } finally {
        pendingUploadsRef.current = Math.max(0, pendingUploadsRef.current - 1);
        if (pendingUploadsRef.current === 0) setBusy(false);
      }
    },
    [activeWs, loadTreeAndMeta, runSingleFileUpload],
  );

  const handleRetryUpload = useCallback(
    async (taskId: string) => {
      const target = uploadTasksRef.current.find((item) => item.id === taskId);
      if (!target || target.status === "uploading") return;
      pendingUploadsRef.current += 1;
      setBusy(true);
      setError(null);
      setUploadTasks((prev) =>
        prev.map((item) =>
          item.id === taskId ? { ...item, status: "uploading", progress: 0.14, error: undefined } : item,
        ),
      );
      try {
        const result = await runSingleFileUpload({ ...target, status: "uploading", progress: 0.14, error: undefined });
        if (result.ok) {
          invalidateDocLinkCaches();
          const matchingWs = workspaces.find((w) => w.id === target.workspaceId);
          if (matchingWs) await loadTreeAndMeta(matchingWs, true);
          setNotice(`Uploaded ${result.count} file(s) to ${target.workspaceName}.`);
        } else if (result.error) {
          setError(result.error);
        }
      } finally {
        pendingUploadsRef.current = Math.max(0, pendingUploadsRef.current - 1);
        if (pendingUploadsRef.current === 0) setBusy(false);
      }
    },
    [loadTreeAndMeta, runSingleFileUpload, workspaces],
  );

  const handleUploadChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files ?? []);
    e.target.value = "";
    await performUpload(selected);
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (activeWs?.readOnly || !e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (activeWs?.readOnly || !e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!dragActive) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    if (activeWs?.readOnly) return;
    const dropped = Array.from(e.dataTransfer?.files ?? []);
    if (dropped.length) void performUpload(dropped);
  };

  // ── Space & GitHub Sync mutations ────────────────────────────────────
  const runAction = async (fn: () => Promise<void>, ok?: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (ok) setNotice(ok);
    } catch (err) {
      setError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateWorkspace = async (e: FormEvent) => {
    e.preventDefault();
    const label = newWsName.trim();
    if (!label) return;
    setBusy(true);
    setCreateWsError(null);
    setError(null);
    setNotice(null);
    try {
      if (newWsShared) {
        const created = await createSharedWorkspace(label);
        await loadWorkspaces();
        setSelectedWsId(`shared:${created.workspace_id}`);
      } else {
        const created = await createWorkspace(label);
        await loadWorkspaces();
        setSelectedWsId(`extra:${created.slug}`);
      }
      setNewWsName("");
      setCreateWsOpen(false);
      setCreateWsError(null);
      setActiveTab("documents");
      setSelectedPath(null);
      setNotice(`Created ${newWsShared ? "team" : "private"} space "${label}".`);
    } catch (err) {
      setCreateWsError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const handleToggleMount = (ws: WorkspaceEntry) => {
    if (ws.kind === "global") return;
    void runAction(async () => {
      if (ws.kind === "shared" && ws.slug) {
        await setSharedActive(ws.slug, !ws.mounted);
      } else if (ws.slotSlug) {
        if (ws.mounted) await deactivateWorkspace(ws.slotSlug);
        else await activateWorkspace({ slug: ws.slotSlug });
      }
      invalidateDocLinkCaches();
      await loadWorkspaces();
    }, ws.mounted ? `Paused Tina access for "${ws.name}".` : `Tina can now read "${ws.name}".`);
  };

  const pruneHistoryForWorkspace = useCallback((removedWsId: string) => {
    setNavHistory((prev) => {
      const filtered = prev.filter((item) => item.wsId !== removedWsId);
      setNavIndex((idx) => Math.min(idx, filtered.length - 1));
      return filtered;
    });
  }, []);

  const handleArchiveSpace = (ws: WorkspaceEntry) => {
    if (ws.kind !== "extra" || !ws.slotSlug) return;
    if (!confirmDiscardDraft()) return;
    void runAction(async () => {
      await archiveWorkspace(ws.slotSlug!, true);
      invalidateDocLinkCaches();
      await loadWorkspaces();
      pruneHistoryForWorkspace(ws.id);
      setSelectedPath(null);
      setEditing(false);
      setInviteLink(null);
      setSelectedWsId("personal");
    }, `Archived "${ws.name}". You can restore or delete it anytime under Archived Spaces.`);
  };

  const handleRestoreArchivedSpace = (entry: ArchivedSpaceEntry) => {
    void runAction(async () => {
      await archiveWorkspace(entry.slotSlug, false);
      invalidateDocLinkCaches();
      await loadWorkspaces();
      setSelectedWsId(`extra:${entry.slotSlug}`);
    }, `Restored "${entry.name}".`);
  };

  const isDeleteConfirmMatch = useMemo(() => {
    if (lifecycleModal?.action !== "delete") return false;
    const typed = deleteConfirmInput.trim().toLowerCase();
    if (!typed) return false;
    return (
      typed === lifecycleModal.name.trim().toLowerCase() ||
      typed === lifecycleModal.rawName.trim().toLowerCase()
    );
  }, [lifecycleModal, deleteConfirmInput]);

  const handleConfirmLifecycleModal = async (e: FormEvent) => {
    e.preventDefault();
    if (!lifecycleModal) return;
    if (lifecycleModal.action === "delete" && !isDeleteConfirmMatch) return;

    setBusy(true);
    setLifecycleError(null);
    setError(null);
    setNotice(null);
    try {
      if (lifecycleModal.action === "delete") {
        if (lifecycleModal.kind === "shared") {
          const unshared = await unshareWorkspace(lifecycleModal.slug);
          try {
            await deleteWorkspace(unshared.slug);
          } catch (delErr) {
            invalidateDocLinkCaches();
            await loadWorkspaces();
            pruneHistoryForWorkspace(`shared:${lifecycleModal.slug}`);
            setSelectedWsId(`extra:${unshared.slug}`);
            setSelectedPath(null);
            setEditing(false);
            setInviteLink(null);
            setLifecycleModal({
              action: "delete",
              kind: "extra",
              slug: unshared.slug,
              name: lifecycleModal.name,
              rawName: lifecycleModal.rawName,
            });
            setLifecycleError(
              `Stopped sharing "${lifecycleModal.name}", but final deletion failed: ${presentError(delErr).headline}. It is now in your Private spaces — click "Permanently delete" again to retry.`,
            );
            return;
          }
          invalidateDocLinkCaches();
          await loadWorkspaces();
          pruneHistoryForWorkspace(`shared:${lifecycleModal.slug}`);
          setSelectedWsId("personal");
          setSelectedPath(null);
          setEditing(false);
          setInviteLink(null);
        } else {
          await deleteWorkspace(lifecycleModal.slug);
          invalidateDocLinkCaches();
          await loadWorkspaces();
          if (lifecycleModal.kind === "extra") {
            pruneHistoryForWorkspace(`extra:${lifecycleModal.slug}`);
            if (activeWs?.id === `extra:${lifecycleModal.slug}`) {
              setSelectedWsId("personal");
              setSelectedPath(null);
              setEditing(false);
              setInviteLink(null);
            }
          }
        }
        const deletedName = lifecycleModal.name;
        setLifecycleModal(null);
        setDeleteConfirmInput("");
        setNotice(`Permanently deleted "${deletedName}".`);
      } else if (lifecycleModal.action === "unshare") {
        const res = await unshareWorkspace(lifecycleModal.workspaceId);
        invalidateDocLinkCaches();
        await loadWorkspaces();
        pruneHistoryForWorkspace(`shared:${lifecycleModal.workspaceId}`);
        setSelectedWsId(`extra:${res.slug}`);
        setSelectedPath(null);
        setEditing(false);
        setInviteLink(null);
        const unsharedName = lifecycleModal.name;
        setLifecycleModal(null);
        setNotice(`Stopped sharing "${unsharedName}". It is now a private space.`);
      } else if (lifecycleModal.action === "leave") {
        await leaveWorkspace(lifecycleModal.workspaceId);
        invalidateDocLinkCaches();
        await loadWorkspaces();
        pruneHistoryForWorkspace(`shared:${lifecycleModal.workspaceId}`);
        setSelectedWsId("personal");
        setSelectedPath(null);
        setEditing(false);
        setInviteLink(null);
        const leftName = lifecycleModal.name;
        setLifecycleModal(null);
        setNotice(`Left "${leftName}".`);
      }
    } catch (err) {
      setLifecycleError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const loadDiffIfNeeded = async (sha: string, force = false) => {
    if ((!force && diffsBySha[sha]) || !activeWs) return;
    const targetWsId = activeWs.id;
    const targetSlug = activeWs.slug;
    setDiffErrorsBySha((prev) => {
      if (!prev[sha]) return prev;
      const next = { ...prev };
      delete next[sha];
      return next;
    });
    try {
      const res = await readWorkspaceGitDiff({ sha, slug: targetSlug });
      if (diffWorkspaceRef.current !== targetWsId) return;
      setDiffsBySha((prev) => ({ ...prev, [sha]: res.diff || "(no diff)" }));
    } catch (err) {
      if (diffWorkspaceRef.current !== targetWsId) return;
      setDiffErrorsBySha((prev) => ({ ...prev, [sha]: presentError(err).headline }));
    }
  };

  const handleToggleCommitRow = async (sha: string) => {
    if (expandedSha === sha) {
      setExpandedSha(null);
      return;
    }
    setExpandedSha(sha);
    if (devView) {
      setShowDiffSha(sha);
      await loadDiffIfNeeded(sha);
    }
  };

  const scrollToHeading = (headingText: string, headingIndex?: number) => {
    const container = docProseRef.current;
    if (!container) return;
    const norm = (s: string) => s.replace(/[\u200B-\u200D\uFEFF]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
    const candidates = Array.from(container.querySelectorAll<HTMLElement>("h1, h2, h3, h4, [data-md-heading]"));
    let match: HTMLElement | undefined;
    if (typeof headingIndex === "number" && headingIndex >= 0 && headingIndex < outlineHeadings.length) {
      let cursor = 0;
      for (let i = 0; i <= headingIndex; i++) {
        const needle = norm(outlineHeadings[i].text);
        let found: HTMLElement | undefined;
        for (let j = cursor; j < candidates.length; j++) {
          if (norm(candidates[j].textContent || "") === needle) {
            found = candidates[j];
            cursor = j + 1;
            break;
          }
        }
        if (i === headingIndex) match = found;
      }
    }
    if (!match) {
      const needle = norm(headingText);
      match = candidates.find((el) => norm(el.textContent || "") === needle);
    }
    if (!match) return;
    const sc = docScrollRef.current;
    if (sc && sc.scrollHeight > sc.clientHeight + 2 && typeof sc.scrollTo === "function") {
      const scRect = sc.getBoundingClientRect();
      const matchRect = match.getBoundingClientRect();
      const targetTop = Math.max(0, sc.scrollTop + (matchRect.top - scRect.top) - 20);
      sc.scrollTo({ top: targetTop, behavior: "smooth" });
      return;
    }
    match.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };

  const isSearching = searchQuery.trim().length > 0;
  const openPageCategory = selectedPath ? CATEGORY_BY_ID[categorizePath(selectedPath)] : null;
  const openPageTitle = selectedPath ? parsedDoc?.displayTitle || friendlyPageTitle(selectedPath) : null;
  const isFilePreview = Boolean(selectedPath && isUploadedOrNonMarkdown(selectedPath));
  const showOutlineRail =
    Boolean(selectedPath) &&
    !editing &&
    !copilotOpen &&
    !isFilePreview &&
    Boolean(parsedDoc);

  const privateSpaces = useMemo(
    () => workspaces.filter((w) => w.kind === "personal" || w.kind === "extra"),
    [workspaces],
  );
  const teamSpaces = useMemo(
    () => workspaces.filter((w) => w.kind === "shared"),
    [workspaces],
  );
  const globalSpace = useMemo(
    () => workspaces.find((w) => w.kind === "global"),
    [workspaces],
  );
  const sharedOwnerCount = useMemo(
    () => spaceMembers.filter((m) => m.role === "owner").length,
    [spaceMembers],
  );
  const canOwnerLeaveShared = Boolean(
    activeWs?.kind === "shared" && activeWs.role === "owner" && sharedOwnerCount > 1,
  );
  const canDeleteActiveSpace = Boolean(
    activeWs &&
      ((activeWs.kind === "extra" && activeWs.slotSlug) ||
        (activeWs.kind === "shared" && activeWs.slug && activeWs.role === "owner")),
  );
  const canLeaveActiveSpace = Boolean(
    activeWs && activeWs.kind === "shared" && activeWs.slug && activeWs.role !== "owner",
  );
  const overview = activeTab === "documents" && !selectedPath;
  const libraryLoading = wsLoading || treeLoading || loadedTreeId !== activeWs?.id;
  const meetingTitles = useMemo(() => new Map(meetings?.map(({ id, title }) => [id, title])), [meetings]);
  const featuredPath = overview && !libraryLoading
    ? userVisibleFiles.find((path) => meetingWikiReference(path).answer)
      ?? userVisibleFiles.find((path) => categorizePath(path) === "meetings")
    : undefined;
  const [featuredDoc, setFeaturedDoc] = useState<{ path: string; workspace: string; slug?: string; content: string } | null>(null);
  const featuredWorkspace = activeWs?.id;
  const featuredSlug = activeWs?.slug;
  useEffect(() => {
    if (!featuredPath || !featuredWorkspace) return;
    let live = true;
    void readWorkspaceDocument(featuredPath, featuredSlug ? { slug: featuredSlug } : undefined)
      .then(({ content }) => {
        if (live) setFeaturedDoc({ path: featuredPath, workspace: featuredWorkspace, slug: featuredSlug, content });
      }).catch(() => {
        if (live) setFeaturedDoc(null);
      });
    return () => { live = false; };
  }, [featuredPath, featuredWorkspace, featuredSlug]);
  const featuredContent = featuredDoc && featuredDoc.path === featuredPath && featuredDoc.workspace === featuredWorkspace
    && featuredDoc.slug === featuredSlug
    ? featuredDoc.content : undefined;
  const featuredSource = featuredPath ? meetingWikiReference(featuredPath, featuredContent) : null;
  const source = overview ? featuredSource : selectedSource;
  const checkedSource = useMeetingWikiSource(
    activeTab === "documents" ? source?.meeting : undefined,
    source?.answer,
    activeWs?.slug,
  );
  const libraryPageTitle = useCallback((path: string) => {
    if (path === selectedPath && parsedDoc) return parsedDoc.displayTitle;
    if (path === featuredPath && featuredContent) return friendlyPageTitle(path, featuredContent);
    const { meeting, answer } = meetingWikiReference(path);
    if (meeting && answer) return meetingTitles.get(meeting) || "Meeting note";
    return friendlyPageTitle(path);
  }, [selectedPath, parsedDoc, featuredPath, featuredContent, meetingTitles]);

  const categoryTreeNodes = useMemo<UiTreeNode[]>(
    () =>
      groupedLibrary.map(({ meta, items }) => ({
        id: `cat:${meta.id}`,
        label: meta.label,
        badge: items.length,
        icon: <WebIcon name={meta.icon} size={13} />,
        children: items.map((path) => ({
          id: path,
          label: libraryPageTitle(path),
          icon: <WebIcon name={meta.icon} size={13} />,
        })),
      })),
    [groupedLibrary, libraryPageTitle],
  );

  const expandedCategoryIds = useMemo(
    () => groupedLibrary.filter(({ meta }) => !collapsedCats.has(meta.id)).map(({ meta }) => `cat:${meta.id}`),
    [groupedLibrary, collapsedCats],
  );

  const handleExpandedCategoriesChange = useCallback(
    (nextExpanded: string[]) => {
      const openSet = new Set(nextExpanded);
      setCollapsedCats((prev) => {
        const next = new Set(prev);
        for (const { meta } of groupedLibrary) {
          if (openSet.has(`cat:${meta.id}`)) next.delete(meta.id);
          else next.add(meta.id);
        }
        return next;
      });
    },
    [groupedLibrary],
  );

  const handleTreeSelect = useCallback(
    (node: UiTreeNode) => {
      if (node.children) return;
      openPage(node.id);
    },
    [openPage],
  );
  const query = searchQuery.trim().toLocaleLowerCase();
  const matchingPaths = useMemo(() => query ? userVisibleFiles.filter((path) =>
    (path + " " + libraryPageTitle(path)).toLocaleLowerCase().includes(query),
  ) : userVisibleFiles, [libraryPageTitle, query, userVisibleFiles]);
  const titleMatches = query ? matchingPaths.slice(0, 12) : [];
  const libraryMatches = new Map(matchingPaths.map((path) => [
    `${activeWs.id}:${path}`, { path, wsId: activeWs.id, wsName: activeWs.name },
  ]));
  if (query) {
    for (const hit of contentHits) {
      if (!devView && categorizePath(hit.path) === "system") continue;
      libraryMatches.set(`${hit.wsId}:${hit.path}`, hit);
    }
  }
  const libraryRows = [...libraryMatches.values()].filter(
    ({ path }) => !meetingNotesOnly || categorizePath(path) === "meetings",
  );
  const featuredTitle = featuredPath ? libraryPageTitle(featuredPath) : null;
  const mappablePageCount = useMemo(
    () => userVisibleFiles.filter((f) => f.toLowerCase().endsWith(".md")).length,
    [userVisibleFiles],
  );

  const spaceSwitcherSections = useMemo<SpaceSwitcherSection[]>(() => {
    const selectSpace = (wsId: string) => {
      if (!confirmDiscardDraft()) return;
      setSelectedWsId(wsId);
      setActiveTab("documents");
      setSelectedPath(null);
      setWsMenuOpen(false);
      setMobileRailOpen(false);
    };

    const sections: SpaceSwitcherSection[] = [
      {
        id: "private",
        title: "Private",
        items: privateSpaces.map((ws) => ({
          id: ws.id,
          label: ws.name,
          active: ws.id === activeWs?.id,
          dotKind: ws.mounted ? "mounted" : "paused",
          onSelect: () => selectSpace(ws.id),
        })),
      },
    ];

    if (teamSpaces.length > 0) {
      sections.push({
        id: "team",
        title: "Team Spaces",
        items: teamSpaces.map((ws) => ({
          id: ws.id,
          label: ws.name,
          active: ws.id === activeWs?.id,
          dotKind: ws.mounted ? "mounted" : "paused",
          tag: ws.roleLabel,
          tagTone: "shared",
          onSelect: () => selectSpace(ws.id),
        })),
      });
    }

    if (globalSpace) {
      sections.push({
        id: "library",
        title: "Library",
        items: [
          {
            id: globalSpace.id,
            label: globalSpace.name,
            active: globalSpace.id === activeWs?.id,
            dotKind: "global",
            tag: "View only",
            tagTone: "global",
            onSelect: () => selectSpace(globalSpace.id),
          },
        ],
      });
    }

    const mutableManageItems: Array<SpaceSwitcherSection["items"][number]> = [];
    if (activeWs && activeWs.kind !== "global") {
      mutableManageItems.push({
        id: "action:settings",
        label: "Space settings",
        icon: "sliders",
        tone: "muted",
        onSelect: () => {
          if (!confirmDiscardDraft()) return;
          setWsMenuOpen(false);
          setActiveTab("sync");
          setMobileRailOpen(false);
        },
      });
    }
    if (archivedSpaces.length > 0) {
      mutableManageItems.push({
        id: "action:archived",
        label: "Archived spaces",
        icon: "rotateCcw",
        tag: String(archivedSpaces.length),
        tone: "muted",
        onSelect: () => {
          if (!confirmDiscardDraft()) return;
          setWsMenuOpen(false);
          setActiveTab("sync");
          setMobileRailOpen(false);
          window.setTimeout(() => {
            archivedSectionRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
          }, 40);
        },
      });
    }
    if (canDeleteActiveSpace && activeWs) {
      mutableManageItems.push({
        id: "action:delete",
        label: "Delete this space",
        icon: "trash",
        tone: "danger",
        onSelect: () => {
          if (!confirmDiscardDraft()) return;
          setWsMenuOpen(false);
          setMobileRailOpen(false);
          openLifecycleModal({
            action: "delete",
            kind: activeWs.kind === "shared" ? "shared" : "extra",
            slug: activeWs.kind === "shared" ? activeWs.slug! : activeWs.slotSlug!,
            name: activeWs.name,
            rawName: activeWs.rawName,
          });
        },
      });
    }
    if (canLeaveActiveSpace && activeWs) {
      mutableManageItems.push({
        id: "action:leave",
        label: "Leave this space",
        icon: "logout",
        tone: "danger",
        onSelect: () => {
          if (!confirmDiscardDraft()) return;
          setWsMenuOpen(false);
          setMobileRailOpen(false);
          openLifecycleModal({
            action: "leave",
            workspaceId: activeWs.slug!,
            name: activeWs.name,
          });
        },
      });
    }
    if (mutableManageItems.length > 0) {
      sections.push({
        id: "manage",
        dividerBefore: true,
        items: mutableManageItems,
      });
    }

    sections.push({
      id: "create",
      dividerBefore: true,
      items: [
        {
          id: "action:create",
          label: "Create new space",
          icon: "plus",
          tone: "accent",
          onSelect: () => {
            setWsMenuOpen(false);
            setCreateWsOpen(true);
          },
        },
      ],
    });

    return sections;
  }, [
    activeWs,
    archivedSpaces.length,
    canDeleteActiveSpace,
    canLeaveActiveSpace,
    confirmDiscardDraft,
    globalSpace,
    openLifecycleModal,
    privateSpaces,
    teamSpaces,
  ]);

  const breadcrumbSteps = useMemo<BreadcrumbStep[]>(() => {
    const goHome = () => {
      if (!confirmDiscardDraft()) return;
      setActiveTab("documents");
      setSelectedPath(null);
      setEditing(false);
    };
    const steps: BreadcrumbStep[] = [
      {
        id: `ws:${activeWs?.id ?? "personal"}`,
        label: activeWs?.name || "My Space",
        onClick: activeTab !== "documents" || Boolean(selectedPath) ? goHome : undefined,
      },
    ];
    if (activeTab === "graph") {
      steps.push({ id: "tab:graph", label: "Connections Map" });
    } else if (activeTab === "sync") {
      steps.push({ id: "tab:sync", label: "Activity & Settings" });
    } else if (activeTab === "documents" && selectedPath) {
      if (devView) {
        const segs = selectedPath.split("/").filter(Boolean);
        segs.forEach((seg, idx) => {
          const isLast = idx === segs.length - 1;
          const dirPath = segs.slice(0, idx + 1).join("/");
          steps.push({
            id: `path:${dirPath}`,
            label: seg,
            title: isLast ? selectedPath : dirPath,
            onClick: isLast
              ? undefined
              : () => {
                  setExpandedDirs((prev) => {
                    const next = new Set(prev);
                    for (let k = 0; k <= idx; k++) {
                      next.add(segs.slice(0, k + 1).join("/"));
                    }
                    return next;
                  });
                  setMobileRailOpen(true);
                },
          });
        });
      } else {
        if (openPageCategory) {
          steps.push({
            id: `cat:${openPageCategory.id}`,
            label: openPageCategory.label,
          });
        }
        steps.push({
          id: `doc:${selectedPath}`,
          label: openPageTitle || friendlyPageTitle(selectedPath),
          title: openPageTitle || selectedPath,
        });
      }
    }
    return steps;
  }, [
    activeTab,
    activeWs?.id,
    activeWs?.name,
    confirmDiscardDraft,
    devView,
    openPageCategory,
    openPageTitle,
    selectedPath,
  ]);

  const morphingNewActions = useMemo<MorphingMenuAction[]>(
    () => [
      {
        id: "wiki",
        label: "Wiki note",
        hint: "Page",
        doneLabel: "Wiki ready",
        icon: "fileText",
        tone: "blue",
        onSelect: () => {
          setNewDocKind("wiki");
          setNewDocOpen(true);
        },
      },
      {
        id: "project",
        label: "Project",
        hint: "Brief",
        doneLabel: "Project ready",
        icon: "folder",
        tone: "amber",
        onSelect: () => {
          setNewDocKind("project");
          setNewDocOpen(true);
        },
      },
      {
        id: "person",
        label: "Person",
        hint: "Profile",
        doneLabel: "Person ready",
        icon: "user",
        tone: "violet",
        onSelect: () => {
          setNewDocKind("person");
          setNewDocOpen(true);
        },
      },
      {
        id: "task",
        label: "Task",
        hint: "Checklist",
        doneLabel: "Task ready",
        icon: "checkSquare",
        tone: "mint",
        onSelect: () => {
          setNewDocKind("task");
          setNewDocOpen(true);
        },
      },
      {
        id: "upload",
        label: "Upload file",
        hint: "PDF, MD",
        doneLabel: "Choose file",
        icon: "upload",
        tone: "accent",
        onSelect: () => {
          fileInputRef.current?.click();
        },
      },
    ],
    [],
  );

  return (
    <div
      className={`${styles.shell} ${dragActive ? styles.dropActive : ""}`}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        aria-label="Upload files"
        onChange={handleUploadChange}
      />

      {dragActive && activeWs && !activeWs.readOnly && (
        <LucianUploadDropOverlay workspaceName={activeWs.name} />
      )}

      {/* ── Left Notion-Style Library Sidebar ── */}
      <aside className={`${styles.rail} ${mobileRailOpen ? styles.railOpen : ""}`} aria-label="Knowledge library">
        {/* #037 Spring Space Switcher Menu */}
        <div className={styles.railTop}>
          <LucianSpaceSwitcher
            open={wsMenuOpen}
            onOpenChange={(next) => {
              setWsMenuOpen(next);
              if (next) setPageMenuOpen(false);
            }}
            activeName={activeWs?.name || "My Space"}
            activeMeta={activeWs?.roleLabel || "Private"}
            activeKind={activeWs?.kind || "personal"}
            activeId={activeWs?.id || "personal"}
            triggerIcon={
              <WebIcon
                name={
                  activeWs?.kind === "global"
                    ? "bookOpen"
                    : activeWs?.kind === "shared"
                      ? "users"
                      : "layers"
                }
                size={14}
              />
            }
            sections={spaceSwitcherSections}
          />

          {/* Single Unified Smart Search */}
          <form
            className={styles.searchForm}
            onSubmit={(e) => {
              e.preventDefault();
              void executeContentSearch();
            }}
          >
            <div className={styles.searchBox}>
              <WebIcon name="search" size={13} />
              <input
                type="search"
                aria-label="Search knowledge"
                placeholder="Search pages & content…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery("")}
                >
                  <WebIcon name="close" size={12} />
                </button>
              )}
            </div>
            {isSearching && (
              <label className={styles.searchScopeToggle}>
                <input
                  type="checkbox"
                  checked={searchAllSpaces}
                  onChange={(e) => setSearchAllSpaces(e.target.checked)}
                />
                <span>Search all spaces</span>
              </label>
            )}
          </form>

          {/* Primary Actions Row */}
          {!overview && !activeWs.readOnly && (
            <div className={styles.railPrimaryActions}>
              <LucianMorphingNewMenu
                label="New page"
                align="left"
                compact
                items={morphingNewActions}
                onBeforeOpen={() => {
                  setWsMenuOpen(false);
                  setPageMenuOpen(false);
                }}
                testId="knowledge-rail-new-menu"
              />
              <button
                type="button"
                className={styles.btn}
                title="Upload files (or drag and drop anywhere)"
                aria-label="Upload file"
                onClick={() => fileInputRef.current?.click()}
              >
                <WebIcon name="upload" size={13} />
              </button>
            </div>
          )}
        </div>

        {/* Navigation & Library Tree */}
        <div className={styles.treeWrap}>
          {isSearching ? (
            <div className={styles.searchResultsWrap}>
              {titleMatches.length > 0 && (
                <>
                  <div className={styles.railGroupTitle}>Matching pages</div>
                  {titleMatches.map((path) => {
                    const cat = CATEGORY_BY_ID[categorizePath(path)];
                    return (
                      <button
                        key={`title:${path}`}
                        type="button"
                        className={styles.treeRow}
                        onClick={() => openPage(path)}
                      >
                        <WebIcon name={cat.icon} size={13} />
                        <span className={styles.treeLabel}>{libraryPageTitle(path)}</span>
                        <span className={styles.treeCount}>{cat.singular}</span>
                      </button>
                    );
                  })}
                </>
              )}

              <div className={styles.railGroupTitle} style={{ marginTop: titleMatches.length ? 10 : 0 }}>
                {searchingContent ? "Searching inside pages…" : `Inside pages (${contentHits.length})`}
              </div>
              {contentHits.map((hit) => (
                <button
                  key={`${hit.wsId}:${hit.path}:${hit.line}`}
                  type="button"
                  className={styles.searchHit}
                  onClick={() => openPage(hit.path, hit.wsId)}
                >
                  <span className={styles.searchHitMeta}>
                    <span className={styles.treeLabel}>
                      {searchAllSpaces ? `${hit.wsName} · ${friendlyPageTitle(hit.path)}` : friendlyPageTitle(hit.path)}
                    </span>
                    {devView && <span>L{hit.line}</span>}
                  </span>
                  <span className={styles.searchHitText}>{hit.text}</span>
                </button>
              ))}
              {!searchingContent && titleMatches.length === 0 && contentHits.length === 0 && (
                <p className={styles.cardSub} style={{ padding: "8px 6px" }}>
                  No pages or text matched “{searchQuery.trim()}”.
                </p>
              )}
            </div>
          ) : (
            <>
              {/* Top Space Views */}
              <div className={styles.railQuickNav}>
                <button
                  type="button"
                  className={`${styles.treeRow} ${activeTab === "documents" && !selectedPath ? styles.treeRowActive : ""}`}
                  onClick={() => {
                    if (!confirmDiscardDraft()) return;
                    setActiveTab("documents");
                    setSelectedPath(null);
                    setEditing(false);
                    setMobileRailOpen(false);
                  }}
                >
                  <WebIcon name="home" size={14} />
                  <span className={styles.treeLabel}>Overview</span>
                </button>
                <button
                  type="button"
                  className={`${styles.treeRow} ${activeTab === "graph" ? styles.treeRowActive : ""}`}
                  onClick={() => {
                    if (!confirmDiscardDraft()) return;
                    setActiveTab("graph");
                    setMobileRailOpen(false);
                  }}
                >
                  <WebIcon name="network" size={14} />
                  <span className={styles.treeLabel}>Connections Map</span>
                  {mappablePageCount > 0 && <span className={styles.treeCount}>{mappablePageCount}</span>}
                </button>
              </div>

              <div className={styles.railDivider} />

              {treeLoading || wsLoading ? (
                <div style={{ padding: "6px 4px" }}>
                  <LucianSkeletonList count={4} variant="session" label="Loading navigation…" />
                </div>
              ) : devView ? (
                <>
                  <div className={styles.railGroupTitle}>
                    <span>Raw files ({files.length})</span>
                    <span className={styles.devPill}>Dev</span>
                  </div>
                  {rawUiTreeNodes.length ? (
                    <TreeView
                      key="dev-file-tree"
                      nodes={rawUiTreeNodes}
                      expandedIds={expandedDirIds}
                      onExpandedChange={handleExpandedDirsChange}
                      selectedId={activeTab === "documents" ? selectedPath : null}
                      onSelect={handleTreeSelect}
                      embedded
                      compact
                      aria-label="Raw workspace files"
                    />
                  ) : (
                    <p className={styles.cardSub} style={{ padding: "8px 6px" }}>
                      No files in this space.
                    </p>
                  )}
                </>
              ) : categoryTreeNodes.length > 0 ? (
                <TreeView
                  key="library-category-tree"
                  nodes={categoryTreeNodes}
                  expandedIds={expandedCategoryIds}
                  onExpandedChange={handleExpandedCategoriesChange}
                  selectedId={activeTab === "documents" ? selectedPath : null}
                  onSelect={handleTreeSelect}
                  embedded
                  compact
                  aria-label="Knowledge library"
                />
              ) : (
                <p className={styles.cardSub} style={{ padding: "10px 8px" }}>
                  No pages yet. Click “New page” to get started.
                </p>
              )}
            </>
          )}
        </div>

        {/* Pinned Sidebar Footer: Activity & Settings + Subtle Developer View Switch */}
        <div className={styles.railFooter}>
          <button
            type="button"
            className={`${styles.treeRow} ${activeTab === "sync" ? styles.treeRowActive : ""}`}
            onClick={() => {
              if (!confirmDiscardDraft()) return;
              setActiveTab("sync");
              setMobileRailOpen(false);
            }}
          >
            <WebIcon name="sliders" size={14} />
            <span className={styles.treeLabel}>Activity &amp; Settings</span>
          </button>

          <LucianSwitch
            checked={devView}
            onChange={toggleDevView}
            className={styles.devSwitchRow}
            title="Show raw file paths, Markdown/YAML, and Git details"
            label={
              <span className={styles.devSwitchLabel}>
                <WebIcon name="terminal" size={12} />
                <span>Developer view</span>
              </span>
            }
          />
        </div>
      </aside>

      {/* ── Main Content Stage (Single Clean Top Bar!) ── */}
      <section className={styles.main}>
        <header className={styles.topBar}>
          <div className={styles.topBarLeft}>
            <button
              type="button"
              className={styles.mobileRailBtn}
              aria-label="Toggle library sidebar"
              onClick={() => setMobileRailOpen((v) => !v)}
            >
              <WebIcon name="sidebar" size={15} />
            </button>

            <LucianGlidingTooltipGroup
              className={styles.historyBtns}
              placement="bottom"
              testId="knowledge-history-tooltips"
            >
              <button
                type="button"
                className={styles.iconGhostBtn}
                aria-label="Back in reading history"
                data-u437-tip="Back"
                data-u437-keys="Alt|←"
                disabled={!canGoBack}
                onClick={() => goHistory(-1)}
              >
                <WebIcon name="arrowLeft" size={13} />
              </button>
              <button
                type="button"
                className={styles.iconGhostBtn}
                aria-label="Forward in reading history"
                data-u437-tip="Forward"
                data-u437-keys="Alt|→"
                disabled={!canGoForward}
                onClick={() => goHistory(1)}
              >
                <WebIcon name="chevronRight" size={13} />
              </button>
            </LucianGlidingTooltipGroup>

            <LucianBreadcrumb ariaLabel="Location" items={breadcrumbSteps} />
          </div>

          <LucianGlidingTooltipGroup
            className={styles.topBarActions}
            placement="bottom"
            testId="knowledge-action-tooltips"
          >
            <button
              type="button"
              className={`${styles.btn} ${copilotOpen ? styles.btnPrimary : ""}`}
              aria-pressed={copilotOpen}
              data-u437-tip={copilotOpen ? "Hide Ask Tina" : "Ask Tina about this space"}
              onClick={() => setCopilotOpen((v) => !v)}
            >
              <WebIcon name="tinaAsk" size={14} />
              <span>Ask Tina</span>
            </button>

            {activeTab === "documents" && selectedPath && doc?.writable && !editing && !isFilePreview && (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                data-u437-tip="Edit page"
                onClick={() => {
                  setDraft(doc.content);
                  setEditing(true);
                }}
              >
                <WebIcon name="edit" size={13} />
                <span>Edit</span>
              </button>
            )}

            {activeTab === "documents" && selectedPath && (
              <div style={{ position: "relative" }} onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className={styles.iconGhostBtn}
                  aria-label="Page actions"
                  aria-haspopup="menu"
                  aria-expanded={pageMenuOpen}
                  data-u437-tip={pageMenuOpen ? undefined : "Page options"}
                  onClick={() => setPageMenuOpen((v) => !v)}
                >
                  <WebIcon name="moreHorizontal" size={16} />
                </button>
                {pageMenuOpen && (
                  <div className={styles.pageMenu} role="menu" aria-label="Page options">
                    {doc?.writable && !isFilePreview && (
                      <button type="button" role="menuitem" className={styles.pageMenuItem} onClick={openMoveDialog}>
                        <WebIcon name="folder" size={13} />
                        <span>Rename or move</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.pageMenuItem}
                      onClick={() => {
                        setPageMenuOpen(false);
                        if (typeof window !== "undefined") {
                          void navigator.clipboard?.writeText(window.location.href);
                          setNotice("Copied page link to clipboard.");
                        }
                      }}
                    >
                      <WebIcon name="copy" size={13} />
                      <span>Copy link</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.pageMenuItem}
                      onClick={() => {
                        setPageMenuOpen(false);
                        setActiveTab("sync");
                      }}
                    >
                      <WebIcon name="clock" size={13} />
                      <span>View version history</span>
                    </button>
                    {doc?.writable && (
                      <>
                        <div className={styles.wsDropdownDivider} />
                        <button
                          type="button"
                          role="menuitem"
                          className={`${styles.pageMenuItem} ${styles.pageMenuDanger}`}
                          onClick={() => void handleDeleteDoc()}
                        >
                          <WebIcon name="trash" size={13} />
                          <span>Delete page</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
          </LucianGlidingTooltipGroup>
        </header>

        {(error || notice) && (
          <div className={styles.bannerRow}>
            {error && (
              <div role="alert" className={`${styles.alert} ${styles.alertDanger}`}>
                <span>{error}</span>
                <button type="button" onClick={() => setError(null)} aria-label="Dismiss error">
                  <WebIcon name="close" size={13} />
                </button>
              </div>
            )}
            {notice && (
              <div role="status" className={`${styles.alert} ${styles.alertSuccess}`}>
                <span>{notice}</span>
                <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss notice">
                  <WebIcon name="close" size={13} />
                </button>
              </div>
            )}
          </div>
        )}

        {/* ── VIEW 1: LIBRARY OVERVIEW OR PAGE READER / EDITOR ── */}
        {activeTab === "documents" && (
          <div className={styles.docPane}>
            {!selectedPath ? (
              <div className={styles.docScroll}>
                <div className={styles.overviewWrap}>
                  <header className={styles.overviewHero}>
                    <div>
                      <h1 className={styles.overviewTitle}>{activeWs.name}</h1>
                      <p className={styles.overviewSub}>{(!libraryLoading && purpose) || "Documents and notes from your meetings."}</p>
                    </div>
                    {!activeWs.readOnly && (
                      <div className={styles.libraryActions}>
                        <button type="button" className={styles.btn} onClick={() => fileInputRef.current?.click()}>
                          <WebIcon name="upload" size={14} /> Upload file
                        </button>
                        <LucianMorphingNewMenu
                          label="New page"
                          align="right"
                          items={morphingNewActions}
                          onBeforeOpen={() => {
                            setWsMenuOpen(false);
                            setPageMenuOpen(false);
                          }}
                          testId="knowledge-hero-new-menu"
                        />
                      </div>
                    )}
                  </header>

                  {featuredPath && (
                    <section className={styles.featuredMeeting} aria-labelledby="knowledge-featured-title">
                      <div className={styles.featuredCopy}>
                        <h2 id="knowledge-featured-title">{featuredTitle}</h2>
                        <p>
                          <WebIcon name="video" size={15} />
                          {meetingTitles.get(featuredSource?.meeting ?? "") || "Meeting note"}
                        </p>
                        <button type="button" className={styles.knowledgeLink} onClick={() => openPage(featuredPath)}>
                          Open meeting note
                        </button>
                      </div>
                      <div className={styles.featuredSources}>
                        <h3>Transcript sources</h3>
                        {featuredSource?.meeting && featuredSource.answer
                          ? <MeetingSourceList key={featuredPath} meeting={featuredSource.meeting} check={checkedSource} limit={3} />
                          : <p className={styles.sourceHint}>Open the note to see its meeting context.</p>}
                      </div>
                    </section>
                  )}

                  <section className={styles.overviewSection} aria-labelledby="knowledge-library-title">
                    <div className={styles.overviewSectionHead}>
                      <h2 id="knowledge-library-title">Documents</h2>
                      <button type="button" className={styles.btn} aria-pressed={meetingNotesOnly}
                        onClick={() => { setMeetingNotesOnly(!meetingNotesOnly); setLibraryLimit(24); }}>Meeting notes</button>
                    </div>
                    {libraryLoading ? (
                      <LucianSkeletonList count={4} variant="row" label="Loading library…" />
                    ) : error && !userVisibleFiles.length ? (
                      <button type="button" className={styles.btn} onClick={() => void loadTreeAndMeta(activeWs)}>
                        Retry loading documents
                      </button>
                    ) : libraryRows.length ? (
                      <>
                        <table className={styles.libraryTable}>
                          <thead><tr><th scope="col">Name</th><th scope="col">Type</th><th scope="col">Source meeting</th></tr></thead>
                          <tbody>
                            {libraryRows.slice(0, libraryLimit).map(({ path, wsId, wsName }) => {
                              const local = wsId === activeWs.id;
                              const category = CATEGORY_BY_ID[categorizePath(path)];
                              const reference = meetingWikiReference(path, local && path === featuredPath ? featuredContent : undefined);
                              const sourceTitle = reference.meeting && (meetingTitles.get(reference.meeting) || "Linked meeting");
                              return (
                                <tr key={`${wsId}:${path}`}>
                                  <td>
                                    <button type="button" className={styles.libraryDocument} onClick={() => openPage(path, wsId)}>
                                      <WebIcon name={category.icon} size={15} />
                                      <span>{local ? libraryPageTitle(path) : `${friendlyPageTitle(path)} in ${wsName}`}</span>
                                    </button>
                                    {devView && <span className={styles.devPathLine}>{path}</span>}
                                  </td>
                                  <td>{category.singular}</td>
                                  <td>{sourceTitle || "—"}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                        {libraryRows.length > libraryLimit && (
                          <button type="button" className={styles.btn}
                            onClick={() => setLibraryLimit(libraryLimit + 24)}>Show more documents</button>
                        )}
                      </>
                    ) : !searchingContent && !query && !meetingNotesOnly && !activeWs.readOnly ? (
                      <div className={styles.emptyLibraryWrap}>
                        <LucianEmptyState
                          title="This space is empty"
                          doneTitle="Opening new page…"
                          description="Start with a page or upload files so Tina can organize notes and cite them."
                          actionLabel="Create first page"
                          onAction={() => {
                            setNewDocKind("wiki");
                            setNewDocOpen(true);
                          }}
                          secondaryLabel="Upload a file"
                          onSecondaryAction={() => fileInputRef.current?.click()}
                          testId="knowledge-empty-state"
                        />
                      </div>
                    ) : (
                      <p className={styles.sourceHint} role="status">
                        {searchingContent ? "Searching inside pages…"
                          : query ? "No documents match your search."
                          : meetingNotesOnly ? "No meeting notes in this space."
                          : "There are no documents in this space yet."}
                      </p>
                    )}
                  </section>

                  <div className={styles.libraryFooter}>
                    {activeWs.kind !== "global" && (
                      <>
                        <button type="button" className={styles.btn} onClick={() => setActiveTab("sync")}>
                          <WebIcon name="sliders" size={13} /> Space settings
                        </button>
                        <button type="button" className={styles.btn} disabled={busy}
                          onClick={() => handleToggleMount(activeWs)}
                          title="Choose whether Tina can read and cite pages from this space">
                          {activeWs.mounted ? "Tina can read this space" : "Tina access paused"}
                        </button>
                      </>
                    )}
                    {hasGlobal && activeWs.kind !== "global" && (
                      <button type="button" className={styles.btn}
                        onClick={() => { setSelectedWsId("global"); setSelectedPath(null); }}>
                        Templates &amp; Guides
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              /* ── CLEAN PAGE READER / EDITOR / UPLOADED FILE VIEW ── */
              <div className={styles.docBodySplit}>
                <div ref={docScrollRef} className={styles.docScroll}>
                  <div className={styles.docInner} style={editing ? { maxWidth: 960 } : undefined}>
                    {docLoading || loadedDocKey !== `${activeWs.slug ?? ""}/${selectedPath}` ? (
                      <LucianSkeletonList count={4} variant="chat" label="Opening page…" />
                    ) : isFilePreview ? (
                      <div className={styles.fileCard}>
                        <div className={styles.fileCardHead}>
                          <div className={styles.fileExtBadge}>{fileExtensionBadge(selectedPath)}</div>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <h1 className={styles.pageTitle} style={{ fontSize: 24, margin: 0 }}>
                              {friendlyPageTitle(selectedPath)}
                            </h1>
                            <p className={styles.cardSub} style={{ marginTop: 4 }}>
                              Uploaded to {activeWs?.name}. Tina can read this file to answer questions or write
                              summaries for you.
                            </p>
                            {devView && <div className={styles.devPathLine}>{selectedPath}</div>}
                          </div>
                        </div>
                        <div className={styles.inlineForm}>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnPrimary}`}
                            onClick={() => {
                              setCopilotSeedPrompt(
                                `Summarize the uploaded file "${friendlyPageTitle(selectedPath)}" (${selectedPath}) and list its key takeaways.`,
                              );
                              setCopilotOpen(true);
                            }}
                          >
                            <WebIcon name="tinaAsk" size={14} />
                            <span>Ask Tina to summarize this file</span>
                          </button>
                        </div>
                        {doc?.content && (
                          <div className={styles.filePreviewBox}>
                            <div className={styles.outlineHead}>File preview</div>
                            <pre className={styles.filePreviewPre}>{doc.content.slice(0, 8000)}</pre>
                          </div>
                        )}
                      </div>
                    ) : editing && doc ? (
                      <KnowledgeDocEditor
                        path={selectedPath}
                        slug={activeWs?.slug}
                        initialContent={doc.content}
                        draft={draft}
                        onDraftChange={setDraft}
                        files={files}
                        busy={busy}
                        devView={devView}
                        commitOnSave={commitOnSave}
                        onCommitOnSaveChange={setCommitOnSave}
                        commitMsg={commitMsg}
                        onCommitMsgChange={setCommitMsg}
                        onSave={() => void handleSaveDoc()}
                        onCancel={() => {
                          if (!confirmDiscardDraft()) return;
                          setEditing(false);
                          setDraft(doc.content);
                        }}
                        onNavigateDoc={handleDocNavigate}
                      />
                    ) : doc && parsedDoc ? (
                      <>
                        {/* Clean Notion-Style Page Header */}
                        <div className={styles.pageHeader}>
                          <div className={styles.pageMetaRow}>
                            {openPageCategory && (
                              <span className={styles.categoryPill}>
                                <WebIcon name={openPageCategory.icon} size={12} />
                                <span>{openPageCategory.singular}</span>
                              </span>
                            )}
                            {!doc.writable && <span className={styles.wsTag}>View only</span>}
                            {humanMeta.map((m) => (
                              <span key={m.label} className={styles.humanMetaPill}>
                                <span className={styles.humanMetaLabel}>{m.label}</span>
                                <span>{m.value}</span>
                              </span>
                            ))}
                          </div>

                          <h1 className={styles.pageTitle}>{parsedDoc.displayTitle}</h1>

                          {devView && (
                            <div className={styles.devMetaBar} aria-label="Developer metadata">
                              <span className={styles.devPathLine}>{selectedPath}</span>
                              {parsedDoc.fields.map(([k, v], i) => (
                                <span key={`${k}-${i}`} className={styles.fmItem}>
                                  <span className={styles.fmKey}>{k}</span>
                                  <span className={styles.fmVal}>{v}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        {selectedSource?.meeting && (
                          <div className={styles.meetingProvenance}>
                            <div>
                              <span>Source meeting</span>
                              <strong>{meetingTitles.get(selectedSource.meeting) || "Linked meeting"}</strong>
                            </div>
                            <div className={styles.libraryActions}>
                              <button type="button" className={styles.knowledgeLink} onClick={() => {
                                setContextView("sources");
                                setCopilotOpen(false);
                                requestAnimationFrame(() => {
                                  contextRef.current?.focus({ preventScroll: true });
                                  contextRef.current?.scrollIntoView?.({ block: "nearest" });
                                });
                              }}>View sources</button>
                              {selectedSource.answer ? (
                                <a className={styles.knowledgeLink}
                                  href={"/meetings/" + selectedSource.meeting + "?answer=" + selectedSource.answer}>
                                  Open source meeting
                                </a>
                              ) : onOpenMeeting && (
                                <button type="button" className={styles.knowledgeLink}
                                  onClick={() => onOpenMeeting(selectedSource.meeting!)}>Open source meeting</button>
                              )}
                            </div>
                            {selectedSource.answer && checkedSource?.state !== "verified" && (
                              <p role="status" className={styles.sourceHint}>
                                {checkedSource?.state === "stale" ? "Meeting sources have changed. Check before using this note."
                                  : checkedSource?.state === "unavailable" ? "Could not verify the meeting sources."
                                  : "Checking meeting sources…"}
                              </p>
                            )}
                          </div>
                        )}
                        <div ref={docProseRef} className={styles.docProse}>
                          <DocNavContext.Provider value={handleDocNavigate}>
                            <DocMetaContext.Provider value={{ path: selectedPath, slug: activeWs?.slug }}>
                              <MdxDoc>{parsedDoc.bodyWithoutLeadingH1}</MdxDoc>
                            </DocMetaContext.Provider>
                          </DocNavContext.Provider>
                        </div>
                        <LucianSelectionTooltip
                          containerRef={docProseRef}
                          onAskQuote={(quote) => {
                            setCopilotSeedPrompt(
                              `About "${parsedDoc.displayTitle}":\n> ${quote}\n\nExplain or summarize the context around this excerpt.`,
                            );
                            setCopilotOpen(true);
                          }}
                        />
                      </>
                    ) : (
                      <p className={styles.cardSub}>This page could not be opened.</p>
                    )}
                  </div>
                </div>

                {showOutlineRail && (
                  <aside ref={contextRef} tabIndex={-1} className={styles.outlineRail} aria-label="Page context">
                    <div className={styles.contextActions}>
                      {selectedSource?.meeting ? (
                        <div className={styles.contextTabs}>
                          <LucianSlidingTabs<"outline" | "sources">
                            ariaLabel="Page context view"
                            value={contextView === "sources" ? "sources" : "outline"}
                            onChange={(next) => setContextView(next)}
                            tabs={CONTEXT_RAIL_TABS}
                          />
                        </div>
                      ) : (
                        <button
                          type="button"
                          className={styles.contextButton}
                          aria-pressed={contextView === "outline"}
                          onClick={() => setContextView(contextView === "outline" ? null : "outline")}
                        >
                          Outline
                        </button>
                      )}
                      <button
                        type="button"
                        className={styles.contextButton}
                        aria-label="Ask Tina about this page"
                        onClick={() => setCopilotOpen(true)}
                      >
                        Ask Tina
                      </button>
                    </div>
                    {contextView === "sources" && selectedSource?.meeting && (
                      <section className={styles.outlineSection} aria-label="Transcript sources">
                        {selectedSource.answer
                          ? <MeetingSourceList meeting={selectedSource.meeting} check={checkedSource} />
                          : <p className={styles.sourceHint}>Open the source meeting to browse its transcript.</p>}
                      </section>
                    )}
                    {(contextView === "outline" || (selectedSource?.meeting && contextView !== "sources")) && (
                      <div className={styles.contextContent}>
                        {outlineHeadings.length > 0 && (
                          <div className={styles.outlineSection}>
                            <LucianScrollToc
                              headings={outlineHeadings}
                              scrollContainerRef={docScrollRef}
                              contentRef={docProseRef}
                              docKey={!docLoading && loadedDocKey === `${activeWs.slug ?? ""}/${selectedPath}` ? loadedDocKey : null}
                              onSelectHeading={scrollToHeading}
                            />
                          </div>
                        )}

                        <div className={styles.outlineSection}>
                          <div className={styles.outlineHead}>Mentioned in ({backlinks.length})</div>
                          {backlinksLoading ? (
                            <span className={styles.cardSub}>Checking links…</span>
                          ) : backlinks.length === 0 ? (
                            <span className={styles.cardSub}>No other pages link here yet.</span>
                          ) : (
                            backlinks.map((bl) => (
                              <button
                                key={`${bl.path}:${bl.line}`}
                                type="button"
                                className={styles.inspectorLinkRow}
                                onClick={() => openPage(bl.path)}
                              >
                                <WebIcon name="link" size={12} />
                                <span className={styles.treeLabel}>{friendlyPageTitle(bl.path)}</span>
                              </button>
                            ))
                          )}
                        </div>
                      </div>
                    )}
                  </aside>
                )}
              </div>
            )}
          </div>
        )}

        {/* ── VIEW 2: CONNECTIONS MAP ── */}
        {activeTab === "graph" && activeWs && (
          <KnowledgeGraphCanvas
            activeSpaceId={activeWs.id}
            slug={activeWs.slug}
            workspaceName={activeWs.name}
            availableSpaces={workspaces.map((w) => ({ id: w.id, slug: w.slug, name: w.name }))}
            isReadOnly={activeWs.readOnly}
            devView={devView}
            copilotOpen={copilotOpen}
            externalRefreshKey={graphRefreshKey}
            onOpenDocument={(path, wsId) => openPage(path, wsId)}
            onAskTina={(prompt) => {
              setCopilotSeedPrompt(prompt);
              setCopilotOpen(true);
            }}
            onCreateEntity={() => {
              setNewDocKind("project");
              setNewDocOpen(true);
            }}
          />
        )}

        {/* ── VIEW 3: ACTIVITY & SETTINGS ── */}
        {activeTab === "sync" && activeWs && (
          <div className={styles.syncScroll}>
            <div className={styles.syncGrid}>
              {activeWs.kind !== "global" ? (
                <>
                  {/* Card 1: Space Info & AI Access */}
                  <section className={styles.card}>
                    <div className={styles.cardHead}>
                      <div>
                        <h3 className={styles.cardTitle}>
                          <WebIcon name="sliders" size={15} />
                          <span>Space Settings</span>
                        </h3>
                        <p className={styles.cardSub}>
                          Describe what belongs in this space so Tina organizes notes and answers accurately.
                        </p>
                      </div>
                    </div>

                    <div className={styles.settingToggleRow}>
                      <div>
                        <div className={styles.settingLabel}>Let Tina read this space</div>
                        <div className={styles.cardSub}>
                          When on, Tina automatically searches pages here during meetings and chat.
                        </div>
                      </div>
                      <LucianSwitch
                        checked={activeWs.mounted}
                        disabled={busy}
                        ariaLabel="Let Tina read this space"
                        onChange={() => void handleToggleMount(activeWs)}
                      />
                    </div>

                    <form
                      className={styles.inlineForm}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void runAction(async () => {
                          const saved = await writeWorkspacePurpose(
                            purposeDraft,
                            activeWs.slug ? { slug: activeWs.slug } : undefined,
                          );
                          setPurpose(saved);
                        }, "Saved space description.");
                      }}
                    >
                      <input
                        type="text"
                        className={styles.input}
                        style={{ flex: 1, minWidth: 220 }}
                        aria-label="Space description"
                        placeholder="e.g., Product roadmap, team notes, and weekly decisions"
                        value={purposeDraft}
                        onChange={(e) => setPurposeDraft(e.target.value)}
                      />
                      <button type="submit" className={styles.btn} disabled={busy}>
                        Save description
                      </button>
                    </form>

                    {activeWs.kind !== "shared" && activeWs.slotSlug && (
                      <form
                        className={styles.inlineForm}
                        onSubmit={(e) => {
                          e.preventDefault();
                          void runAction(async () => {
                            await renameWorkspace(activeWs.slotSlug!, renameDraft.trim());
                            await loadWorkspaces();
                          }, "Space renamed.");
                        }}
                      >
                        <input
                          type="text"
                          className={styles.input}
                          style={{ maxWidth: 260 }}
                          aria-label="Space name"
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                        />
                        <button type="submit" className={styles.btn} disabled={busy}>
                          Rename space
                        </button>
                      </form>
                    )}
                  </section>

                  {/* Section 2: Share with Team */}
                  <section className={styles.card}>
                    <div className={styles.cardHead}>
                      <div>
                        <h3 className={styles.cardTitle}>
                          <WebIcon name="users" size={15} />
                          <span>Share with Team</span>
                        </h3>
                        <p className={styles.cardSub}>
                          {activeWs.kind === "personal"
                            ? "My Space is your personal private library. Create a Team Space or an additional Private Space to invite teammates."
                            : "Invite teammates to read, edit, and collaborate on pages in this space."}
                        </p>
                      </div>
                      {activeWs.kind === "shared" && spaceMembers.length > 0 && (
                        <span className={`${styles.wsTag} ${styles.wsTagShared}`}>
                          {spaceMembers.length} {spaceMembers.length === 1 ? "member" : "members"}
                        </span>
                      )}
                    </div>

                    {activeWs.kind === "personal" ? (
                      <div className={styles.inlineForm}>
                        <button
                          type="button"
                          className={styles.btn}
                          disabled={busy}
                          onClick={() => {
                            setNewWsShared(true);
                            setCreateWsOpen(true);
                          }}
                        >
                          <WebIcon name="plus" size={13} />
                          <span>Create team space</span>
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className={styles.inlineForm}>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnPrimary}`}
                            disabled={busy}
                            onClick={() =>
                              void runAction(async () => {
                                let wsId = activeWs.kind === "shared" ? activeWs.slug! : null;
                                if (!wsId && activeWs.slotSlug) {
                                  const promoted = await shareEnableWorkspace(activeWs.slotSlug);
                                  wsId = promoted.workspace_id;
                                  await loadWorkspaces();
                                  setSelectedWsId(`shared:${wsId}`);
                                }
                                if (!wsId) return;
                                const minted = await mintInvite({
                                  workspace_id: wsId,
                                  role: "contributor",
                                  mode: "open",
                                  expires_in_sec: 7 * 86400,
                                  max_uses: 25,
                                });
                                const origin = typeof window !== "undefined" ? window.location.origin : "";
                                setInviteLink(`${origin}/?invite=${encodeURIComponent(minted.token)}`);
                              }, "Share invite link created (valid 7 days).")
                            }
                          >
                            <WebIcon name="share" size={13} />
                            <span>Create share link</span>
                          </button>
                        </div>

                        {inviteLink && (
                          <LucianCopyInvite
                            value={inviteLink}
                            copied={inviteCopied}
                            ariaLabel="Share invite link"
                            onClick={() => {
                              void copyTextToClipboard(inviteLink).then((ok) => {
                                if (!ok) {
                                  setInviteCopied(false);
                                  setError(
                                    "Could not copy automatically. Select the invite link field and copy it manually.",
                                  );
                                  return;
                                }
                                setError(null);
                                setInviteCopied(true);
                                setNotice("Copied invite link to clipboard.");
                                if (inviteCopyTimerRef.current) window.clearTimeout(inviteCopyTimerRef.current);
                                inviteCopyTimerRef.current = window.setTimeout(() => {
                                  inviteCopyTimerRef.current = 0;
                                  setInviteCopied(false);
                                }, 2000);
                              });
                            }}
                          />
                        )}
                      </>
                    )}
                  </section>
                </>
              ) : (
                <section className={styles.card}>
                  <h3 className={styles.cardTitle}>
                    <WebIcon name="bookOpen" size={15} />
                    <span>Templates &amp; Guides (View only)</span>
                  </h3>
                  <p className={styles.cardSub}>
                    This built-in library contains shared handbooks and templates managed by your organization. Tina
                    reads these guides automatically across every space.
                  </p>
                </section>
              )}

              {/* Section 3: Recent Activity (4 states: loading, error, empty, full) */}
              <section className={styles.card} aria-label="Recent Activity">
                <div className={styles.cardHead}>
                  <div>
                    <h3 className={styles.cardTitle}>
                      <WebIcon name="clock" size={15} />
                      <span>Recent Activity</span>
                    </h3>
                    <div className={styles.cardSub}>
                      {gitLoading && !gitState ? (
                        "Checking recent updates…"
                      ) : gitError && !gitState ? (
                        "Could not load recent updates"
                      ) : gitState ? (
                        devView ? (
                          <span className={styles.syncMetaRow}>
                            <span className={styles.sha}>{gitState.branch}</span>
                            <span>{gitState.commits.length} recent commit(s)</span>
                          </span>
                        ) : (
                          `${gitState.commits.length} recent update(s) saved in this space`
                        )
                      ) : (
                        "Checking recent updates…"
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={gitLoading}
                    onClick={() => void loadGitAndSync(activeWs)}
                  >
                    <WebIcon name="refresh" size={13} />
                    <span>{gitLoading ? "Refreshing…" : "Refresh"}</span>
                  </button>
                </div>

                {!gitState && !gitError ? (
                  <LucianSkeletonList count={3} variant="row" label="Loading recent updates" />
                ) : gitError && !gitState ? (
                  <div className={styles.activityErrorBox} role="alert" data-testid="activity-error-state">
                    <div className={styles.activityErrorCopy}>
                      <div className={styles.dangerRowTitle}>Unable to load activity history</div>
                      <p className={styles.cardSub}>{gitError}</p>
                    </div>
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => void loadGitAndSync(activeWs)}
                    >
                      <WebIcon name="refresh" size={13} />
                      <span>Retry</span>
                    </button>
                  </div>
                ) : (
                  <>
                    {gitError && (
                      <div className={styles.activityErrorBox} role="alert" data-testid="activity-refresh-error">
                        <div className={styles.activityErrorCopy}>
                          <div className={styles.dangerRowTitle}>Could not refresh latest updates</div>
                          <p className={styles.cardSub}>{gitError}</p>
                        </div>
                        <button
                          type="button"
                          className={styles.btn}
                          disabled={gitLoading}
                          onClick={() => void loadGitAndSync(activeWs)}
                        >
                          <WebIcon name="refresh" size={13} />
                          <span>Retry</span>
                        </button>
                      </div>
                    )}
                    <LucianActivityChangelog
                      key={activeWs.id}
                      commits={gitState?.commits ?? []}
                      expandedSha={expandedSha}
                      devView={devView}
                      onToggleCommit={(sha) => void handleToggleCommitRow(sha)}
                      emptySlot={
                        <div className={styles.activityEmptyWrap}>
                          <LucianEmptyState
                            testId="activity-empty-state"
                            title="No saved updates yet"
                            description="Pages you create, edit, or upload in this space will appear on this timeline."
                            actionLabel={activeWs.readOnly ? "Browse documents" : "Create a page"}
                            onAction={() => {
                              if (activeWs.readOnly) {
                                setActiveTab("documents");
                              } else {
                                setNewDocKind("wiki");
                                setNewDocOpen(true);
                              }
                            }}
                          />
                        </div>
                      }
                      renderExpandedBody={(commit) => {
                        const diffVisible = devView || showDiffSha === commit.sha;
                        const diffErr = diffErrorsBySha[commit.sha];
                        return (
                          <>
                            {commit.files && commit.files.length > 0 && (
                              <div className={styles.chipRow} style={{ padding: "8px 12px", marginTop: 0 }}>
                                {commit.files.map((fp) => (
                                  <button
                                    key={fp}
                                    type="button"
                                    className={styles.chip}
                                    onClick={() => openPage(fp)}
                                  >
                                    {devView ? fp : friendlyPageTitle(fp)}
                                  </button>
                                ))}
                              </div>
                            )}
                            {!diffVisible ? (
                              <div style={{ padding: "8px 12px 10px" }}>
                                <button
                                  type="button"
                                  className={styles.tinyBtn}
                                  onClick={() => {
                                    setShowDiffSha(commit.sha);
                                    void loadDiffIfNeeded(commit.sha);
                                  }}
                                >
                                  Show technical diff
                                </button>
                              </div>
                            ) : diffErr ? (
                              <div className={styles.diffErrorRow} role="alert" data-testid="activity-diff-error">
                                <span>Could not load diff: {diffErr}</span>
                                <button
                                  type="button"
                                  className={styles.tinyBtn}
                                  onClick={() => void loadDiffIfNeeded(commit.sha, true)}
                                >
                                  Retry diff
                                </button>
                              </div>
                            ) : (
                              <pre className={styles.diffPre}>
                                {diffsBySha[commit.sha]
                                  ? renderDiffLines(diffsBySha[commit.sha])
                                  : "Loading diff…"}
                              </pre>
                            )}
                          </>
                        );
                      }}
                    />
                  </>
                )}
              </section>

              {/* Section 4: Collapsible GitHub Sync (Advanced) */}
              {activeWs.kind !== "global" && (
                <section className={styles.card} aria-label="GitHub Sync">
                  <div className={styles.accordionHead}>
                    <h3 className={styles.accordionHeading}>
                      <button
                        type="button"
                        className={styles.accordionBtn}
                        aria-expanded={advancedSyncOpen}
                        aria-controls="github-sync-panel"
                        aria-describedby="github-sync-desc"
                        onClick={() => setAdvancedSyncOpen((v) => !v)}
                      >
                        <span className={styles.cardTitle}>
                          <WebIcon name="github" size={15} />
                          <span>GitHub Sync</span>
                          <span className={styles.syncCardTag}>Advanced</span>
                        </span>
                        <WebIcon name={advancedSyncOpen ? "chevronUp" : "chevronDown"} size={15} />
                      </button>
                    </h3>
                    <p id="github-sync-desc" className={styles.cardSub}>
                      {remoteStatus?.has_home
                        ? `Connected to ${remoteStatus.url} (${remoteStatus.ahead} ahead / ${remoteStatus.behind} behind)`
                        : "Optional: back up or sync this space with a GitHub repository."}
                    </p>
                  </div>

                  {advancedSyncOpen && (
                    <div id="github-sync-panel" className={styles.accordionBody}>
                      <div className={styles.inlineForm}>
                        <span className={styles.wsTag}>
                          {gitToken.set ? `GitHub connected (${gitToken.masked})` : "No GitHub token"}
                        </span>
                        {onOpenGitHubSettings && (
                          <button type="button" className={styles.btn} onClick={onOpenGitHubSettings}>
                            <span>Manage GitHub token</span>
                          </button>
                        )}
                      </div>

                      {remoteStatus?.has_home ? (
                        <div className={styles.inlineForm}>
                          <button
                            type="button"
                            className={styles.btn}
                            disabled={busy}
                            onClick={() =>
                              void runAction(async () => {
                                const r = await pullWorkspace({ slug: activeWs.slug });
                                await loadGitAndSync(activeWs);
                                await loadTreeAndMeta(activeWs, true);
                                setNotice(
                                  r.updated
                                    ? `Pulled latest updates from GitHub (${r.head_sha.slice(0, 7)}).`
                                    : "Already up to date with GitHub.",
                                );
                              })
                            }
                          >
                            <WebIcon name="download" size={13} />
                            <span>Pull from GitHub</span>
                          </button>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnPrimary}`}
                            disabled={busy}
                            onClick={() =>
                              void runAction(async () => {
                                const r = await pushWorkspace({ slug: activeWs.slug });
                                await loadGitAndSync(activeWs);
                                setNotice(`Pushed updates to GitHub (${r.head_sha.slice(0, 7)}).`);
                              })
                            }
                          >
                            <WebIcon name="upload" size={13} />
                            <span>Push to GitHub</span>
                          </button>
                          {remoteStatus.url && (
                            <a
                              href={remoteStatus.url.replace(/\.git$/, "")}
                              target="_blank"
                              rel="noreferrer"
                              className={styles.btn}
                            >
                              <WebIcon name="externalLink" size={13} />
                              <span>Open repository</span>
                            </a>
                          )}
                        </div>
                      ) : (
                        <form
                          className={styles.inlineForm}
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (!publishRepoName.trim()) return;
                            void runAction(async () => {
                              const r = await publishWorkspace(
                                publishRepoName.trim(),
                                publishPrivate,
                                undefined,
                                undefined,
                                activeWs.slug,
                              );
                              await loadGitAndSync(activeWs);
                              setNotice(`Published to ${r.repo_url}`);
                            });
                          }}
                        >
                          <input
                            type="text"
                            className={styles.input}
                            style={{ maxWidth: 260 }}
                            aria-label="GitHub repository name"
                            placeholder="tina-knowledge"
                            value={publishRepoName}
                            onChange={(e) => setPublishRepoName(e.target.value)}
                          />
                          <LucianCheckbox
                            checked={publishPrivate}
                            disabled={busy}
                            onChange={(e) => setPublishPrivate(e.target.checked)}
                          >
                            Private repository
                          </LucianCheckbox>
                          <button
                            type="submit"
                            className={`${styles.btn} ${styles.btnPrimary}`}
                            disabled={busy || !publishRepoName.trim()}
                          >
                            <WebIcon name="github" size={13} />
                            <span>Publish to GitHub</span>
                          </button>
                        </form>
                      )}
                    </div>
                  )}
                </section>
              )}

              {/* Section 5 (Conditional): Archived Spaces */}
              {archivedSpaces.length > 0 && (
                <section
                  ref={archivedSectionRef}
                  className={styles.card}
                  aria-label="Archived spaces"
                >
                  <div className={styles.cardHead}>
                    <div>
                      <h3 className={styles.cardTitle}>
                        <WebIcon name="rotateCcw" size={15} />
                        <span>Archived Spaces</span>
                      </h3>
                      <p className={styles.cardSub}>
                        Archived private spaces are hidden from your sidebar and paused from Tina access. Restore a space
                        to continue using it, or delete it permanently.
                      </p>
                    </div>
                    <span className={styles.wsTag}>{archivedSpaces.length}</span>
                  </div>

                  <div className={styles.archivedList}>
                    {archivedSpaces.map((entry) => (
                      <div key={entry.slotSlug} className={styles.archivedRow}>
                        <div className={styles.archivedMeta}>
                          <span className={styles.dangerRowTitle}>{entry.name}</span>
                          {devView && <span className={styles.sha}>{entry.slotSlug}</span>}
                        </div>
                        <div className={styles.archivedActions}>
                          <button
                            type="button"
                            className={styles.btn}
                            disabled={busy}
                            onClick={() => handleRestoreArchivedSpace(entry)}
                          >
                            <WebIcon name="rotateCcw" size={13} />
                            <span>Restore</span>
                          </button>
                          <button
                            type="button"
                            className={`${styles.btn} ${styles.btnDanger}`}
                            disabled={busy}
                            onClick={() =>
                              openLifecycleModal({
                                action: "delete",
                                kind: "archived",
                                slug: entry.slotSlug,
                                name: entry.name,
                                rawName: entry.rawName,
                              })
                            }
                          >
                            <WebIcon name="trash" size={13} />
                            <span>Delete</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Section 6 (Bottom anchor): Space Lifecycle & Danger Zone */}
              {activeWs.kind !== "global" && (
                <section
                  className={`${styles.card} ${activeWs.kind !== "personal" ? styles.cardDanger : ""}`}
                  aria-label={activeWs.kind === "personal" ? "Space lifecycle" : "Danger Zone"}
                >
                  <div className={styles.cardHead}>
                    <div>
                      <h3 className={styles.cardTitle}>
                        <WebIcon
                          name={activeWs.kind === "personal" ? "shield" : "alertTriangle"}
                          size={15}
                        />
                        <span>{activeWs.kind === "personal" ? "Space Lifecycle" : "Danger Zone"}</span>
                      </h3>
                      <p className={styles.cardSub}>
                        {activeWs.kind === "personal"
                          ? "Manage archiving and permanent deletion rules for this space."
                          : activeWs.kind === "shared"
                            ? "Manage team access, leave this space, or permanently delete it."
                            : "Archive this space to hide it without losing data, or permanently delete it."}
                      </p>
                    </div>
                  </div>

                  {activeWs.kind === "personal" && (
                    <div className={styles.protectedNotice}>
                      <WebIcon name="info" size={15} />
                      <div>
                        <div className={styles.dangerRowTitle}>Default personal space cannot be deleted</div>
                        <p className={styles.cardSub}>
                          My Space is your baseline personal library and is protected from archiving or deletion.
                          Additional private spaces and team spaces can be archived, unshared, left, or deleted anytime.
                        </p>
                      </div>
                    </div>
                  )}

                  {activeWs.kind === "extra" && activeWs.slotSlug && (
                    <div className={styles.dangerList}>
                      <div className={styles.dangerRow}>
                        <div className={styles.dangerRowMeta}>
                          <div className={styles.dangerRowTitle}>Archive space</div>
                          <p className={styles.cardSub}>
                            Hide this space from your library and pause Tina access while keeping all pages and
                            history. Restore or delete it anytime under Archived Spaces.
                          </p>
                        </div>
                        <button
                          type="button"
                          className={styles.btn}
                          disabled={busy}
                          onClick={() => handleArchiveSpace(activeWs)}
                        >
                          <WebIcon name="pause" size={13} />
                          <span>Archive space</span>
                        </button>
                      </div>

                      <div className={styles.dangerRow}>
                        <div className={styles.dangerRowMeta}>
                          <div className={styles.dangerRowTitle}>Delete space</div>
                          <p className={styles.cardSub}>
                            Permanently remove &ldquo;{activeWs.name}&rdquo; along with all pages, uploaded files, and
                            version history. This cannot be undone.
                          </p>
                        </div>
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnDanger}`}
                          disabled={busy}
                          onClick={() =>
                            openLifecycleModal({
                              action: "delete",
                              kind: "extra",
                              slug: activeWs.slotSlug!,
                              name: activeWs.name,
                              rawName: activeWs.rawName,
                            })
                          }
                        >
                          <WebIcon name="trash" size={13} />
                          <span>Delete space</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {activeWs.kind === "shared" && activeWs.slug && (
                    <div className={styles.dangerList}>
                      {activeWs.role === "owner" ? (
                        <>
                          <div className={styles.dangerRow}>
                            <div className={styles.dangerRowMeta}>
                              <div className={styles.dangerRowTitle}>Stop sharing (Convert to Private)</div>
                              <p className={styles.cardSub}>
                                Revoke access for all teammates and move this space back into your private spaces. All
                                pages and history stay intact.
                              </p>
                            </div>
                            <button
                              type="button"
                              className={styles.btn}
                              disabled={busy}
                              onClick={() =>
                                openLifecycleModal({
                                  action: "unshare",
                                  workspaceId: activeWs.slug!,
                                  name: activeWs.name,
                                  rawName: activeWs.rawName,
                                })
                              }
                            >
                              <WebIcon name="user" size={13} />
                              <span>Stop sharing</span>
                            </button>
                          </div>

                          <div className={styles.dangerRow}>
                            <div className={styles.dangerRowMeta}>
                              <div className={styles.dangerRowTitle}>Leave space</div>
                              <p className={styles.cardSub}>
                                {canOwnerLeaveShared
                                  ? "Remove yourself from this team space. Other owners and members keep access."
                                  : "You are the sole owner of this space. Add another owner in Settings → Team before leaving, or stop sharing / delete it instead."}
                              </p>
                            </div>
                            <button
                              type="button"
                              className={styles.btn}
                              disabled={busy || !canOwnerLeaveShared}
                              title={
                                canOwnerLeaveShared
                                  ? "Remove yourself from this team space"
                                  : "Assign another owner before leaving, or stop sharing / delete this space"
                              }
                              onClick={() =>
                                openLifecycleModal({
                                  action: "leave",
                                  workspaceId: activeWs.slug!,
                                  name: activeWs.name,
                                })
                              }
                            >
                              <WebIcon name="logout" size={13} />
                              <span>Leave space</span>
                            </button>
                          </div>

                          <div className={styles.dangerRow}>
                            <div className={styles.dangerRowMeta}>
                              <div className={styles.dangerRowTitle}>Delete team space</div>
                              <p className={styles.cardSub}>
                                Immediately revoke access for all teammates and permanently delete &ldquo;
                                {activeWs.name}&rdquo; including all pages, uploaded files, and version history.
                              </p>
                            </div>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnDanger}`}
                              disabled={busy}
                              onClick={() =>
                                openLifecycleModal({
                                  action: "delete",
                                  kind: "shared",
                                  slug: activeWs.slug!,
                                  name: activeWs.name,
                                  rawName: activeWs.rawName,
                                })
                              }
                            >
                              <WebIcon name="trash" size={13} />
                              <span>Delete space</span>
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          <div className={styles.dangerRow}>
                            <div className={styles.dangerRowMeta}>
                              <div className={styles.dangerRowTitle}>Leave space</div>
                              <p className={styles.cardSub}>
                                Remove yourself from &ldquo;{activeWs.name}&rdquo;. Other teammates keep access and no
                                pages are deleted.
                              </p>
                            </div>
                            <button
                              type="button"
                              className={`${styles.btn} ${styles.btnDanger}`}
                              disabled={busy}
                              onClick={() =>
                                openLifecycleModal({
                                  action: "leave",
                                  workspaceId: activeWs.slug!,
                                  name: activeWs.name,
                                })
                              }
                            >
                              <WebIcon name="logout" size={13} />
                              <span>Leave space</span>
                            </button>
                          </div>

                          <div className={styles.protectedNotice}>
                            <WebIcon name="info" size={15} />
                            <p className={styles.cardSub}>
                              Only a space owner can stop sharing or permanently delete a team space.
                            </p>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </section>
              )}
            </div>
          </div>
        )}
      </section>

      {/* ── #075 Floating Per-File Upload Progress Panel ── */}
      <LucianUploadProgressPanel
        items={uploadTasks}
        onRetry={(id) => void handleRetryUpload(id)}
        onDismiss={() => {
          setUploadPanelHovered(false);
          setUploadTasks([]);
        }}
        onHoverChange={setUploadPanelHovered}
      />

      {/* ── Right Docked Inline Ask Tina Drawer ── */}
      {activeWs && (
        <KnowledgeCopilotDrawer
          open={copilotOpen}
          workspaceName={activeWs.name}
          slug={activeWs.slug}
          docPath={selectedPath}
          docTitle={openPageTitle}
          isReadOnly={activeWs.readOnly}
          devView={devView}
          initialPrompt={copilotSeedPrompt}
          onConsumeInitialPrompt={() => setCopilotSeedPrompt(null)}
          onClose={() => setCopilotOpen(false)}
          onWorkspaceMutated={handleWorkspaceMutated}
          onOpenFullAsk={(prompt) => onAskTina(prompt, "draft")}
        />
      )}

      {/* ── Modal 1: Create New Page ── */}
      {newDocOpen && (
        <div
          className={styles.modalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label="Create new page"
          onClick={() => setNewDocOpen(false)}
        >
          <form className={styles.modalCard} onClick={(e) => e.stopPropagation()} onSubmit={handleCreateDoc}>
            <h3 className={styles.modalTitle}>Create a new page</h3>
            <p className={styles.cardSub}>Choose a template and give your page a clear name.</p>
            <div className={styles.templateCardGrid}>
              {NEW_PAGE_CARDS.map((card) => (
                <button
                  key={card.kind}
                  type="button"
                  className={`${styles.templateCard} ${newDocKind === card.kind ? styles.templateCardActive : ""}`}
                  onClick={() => {
                    setNewDocKind(card.kind);
                    setNewDocError(null);
                  }}
                >
                  <WebIcon name={card.icon} size={16} />
                  <span className={styles.templateCardTitle}>{card.title}</span>
                  <span className={styles.templateCardDesc}>{card.desc}</span>
                </button>
              ))}
            </div>
            <input
              type="text"
              className={styles.input}
              placeholder="Page title (e.g., Q4 Product Plan)"
              aria-label="Page title"
              value={newDocTitle}
              onChange={(e) => {
                setNewDocTitle(e.target.value);
                setNewDocError(null);
              }}
              autoFocus
            />
            {devView && (
              <input
                type="text"
                className={styles.input}
                placeholder={buildNewPageTemplate(newDocKind, newDocTitle || "untitled").path}
                aria-label="Custom file path"
                value={newDocCustomPath}
                onChange={(e) => {
                  setNewDocCustomPath(e.target.value);
                  setNewDocError(null);
                }}
              />
            )}
            {newDocError && (
              <div className={`${styles.alert} ${styles.alertDanger}`} role="alert">
                <span>{newDocError}</span>
              </div>
            )}
            <div className={styles.inlineForm} style={{ justifyContent: "flex-end" }}>
              <button type="button" className={styles.btn} onClick={() => setNewDocOpen(false)}>
                Cancel
              </button>
              <button
                type="submit"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={busy || !newDocTitle.trim()}
              >
                {busy ? "Creating…" : "Create page"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ── Modal 2: Rename or Move Page ── */}
      {moveOpen && selectedPath && (
        <div
          className={styles.modalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label="Rename or move page"
          onClick={() => setMoveOpen(false)}
        >
          <div className={styles.modalCard} onClick={(e) => e.stopPropagation()}>
            <h3 className={styles.modalTitle}>Rename or move page</h3>
            {devView ? (
              <>
                <p className={styles.cardSub}>Current path: {selectedPath}</p>
                <input
                  type="text"
                  className={styles.input}
                  aria-label="Destination path"
                  value={moveDest}
                  onChange={(e) => {
                    setMoveDest(e.target.value);
                    setMovePreview(null);
                  }}
                />
              </>
            ) : (
              <>
                <label className={styles.fieldLabel}>
                  <span>Page name</span>
                  <input
                    type="text"
                    className={styles.input}
                    aria-label="New page name"
                    value={moveName}
                    onChange={(e) => {
                      setMoveName(e.target.value);
                      setMovePreview(null);
                    }}
                    autoFocus
                  />
                </label>
                <label className={styles.fieldLabel}>
                  <span>Section</span>
                  <select
                    className={styles.input}
                    aria-label="Destination section"
                    value={moveSection}
                    onChange={(e) => {
                      setMoveSection(e.target.value as "wiki" | "notes" | "project" | "person" | "task");
                      setMovePreview(null);
                    }}
                  >
                    <option value="wiki">Pages &amp; Notes</option>
                    <option value="notes">Quick Notes</option>
                    <option value="project">Projects</option>
                    <option value="person">People</option>
                    <option value="task">Tasks</option>
                  </select>
                </label>
              </>
            )}

            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
              <input
                type="checkbox"
                checked={moveUpdateLinks}
                onChange={(e) => {
                  setMoveUpdateLinks(e.target.checked);
                  setMovePreview(null);
                }}
              />
              <span>Automatically update links from other pages</span>
            </label>

            {devView && movePreview && (
              <div className={styles.card} style={{ padding: "10px 12px" }}>
                <span className={styles.cardSub}>
                  Preview ready: {movePreview.changes.length} file(s) will have links updated.
                </span>
                {movePreview.warnings.map((w, i) => (
                  <span key={i} style={{ fontSize: 12, color: "var(--tw-danger)" }}>
                    {w}
                  </span>
                ))}
              </div>
            )}

            {moveError && (
              <div className={`${styles.alert} ${styles.alertDanger}`} role="alert">
                <span>{moveError}</span>
              </div>
            )}

            <div className={styles.inlineForm} style={{ justifyContent: "flex-end" }}>
              <button type="button" className={styles.btn} onClick={() => setMoveOpen(false)}>
                Cancel
              </button>
              {devView && moveUpdateLinks && !movePreview ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={busy || !effectiveMoveDest || effectiveMoveDest === selectedPath}
                  onClick={() => void handlePreviewMove()}
                >
                  Preview link updates
                </button>
              ) : (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={busy || !effectiveMoveDest || effectiveMoveDest === selectedPath}
                  onClick={() => void handleConfirmMove()}
                >
                  {busy ? "Moving…" : "Save changes"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── Modal 3: Create New Space ── */}
      {createWsOpen && (
        <div
          className={styles.modalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label="Create new space"
          onClick={() => setCreateWsOpen(false)}
        >
          <form className={styles.modalCard} onClick={(e) => e.stopPropagation()} onSubmit={handleCreateWorkspace}>
            <h3 className={styles.modalTitle}>Create a new space</h3>
            <p className={styles.cardSub}>Keep a private library for yourself or start a shared space with your team.</p>
            <div className={styles.templateCardGrid}>
              <button
                type="button"
                className={`${styles.templateCard} ${!newWsShared ? styles.templateCardActive : ""}`}
                onClick={() => setNewWsShared(false)}
              >
                <WebIcon name="user" size={16} />
                <span className={styles.templateCardTitle}>Private Space</span>
                <span className={styles.templateCardDesc}>Only visible to you</span>
              </button>
              <button
                type="button"
                className={`${styles.templateCard} ${newWsShared ? styles.templateCardActive : ""}`}
                onClick={() => setNewWsShared(true)}
              >
                <WebIcon name="users" size={16} />
                <span className={styles.templateCardTitle}>Team Space</span>
                <span className={styles.templateCardDesc}>Invite teammates to edit</span>
              </button>
            </div>
            <input
              type="text"
              className={styles.input}
              placeholder="Space name (e.g., Product Team)"
              aria-label="New space name"
              value={newWsName}
              onChange={(e) => {
                setNewWsName(e.target.value);
                setCreateWsError(null);
              }}
              autoFocus
            />
            {createWsError && (
              <div className={`${styles.alert} ${styles.alertDanger}`} role="alert">
                <span>{createWsError}</span>
              </div>
            )}
            <div className={styles.inlineForm} style={{ justifyContent: "flex-end" }}>
              <button type="button" className={styles.btn} onClick={() => setCreateWsOpen(false)}>
                Cancel
              </button>
              <button type="submit" className={`${styles.btn} ${styles.btnPrimary}`} disabled={busy || !newWsName.trim()}>
                {busy ? "Creating…" : "Create space"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ── Modal 4: Space Lifecycle Confirmation (Delete / Stop Sharing / Leave) ── */}
      {lifecycleModal && (
        <div
          className={styles.modalBackdrop}
          role="dialog"
          aria-modal="true"
          aria-label={
            lifecycleModal.action === "delete"
              ? `Delete ${lifecycleModal.name}`
              : lifecycleModal.action === "unshare"
                ? `Stop sharing ${lifecycleModal.name}`
                : `Leave ${lifecycleModal.name}`
          }
          onClick={closeLifecycleModal}
        >
          <form
            className={styles.modalCard}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleConfirmLifecycleModal}
          >
            <h3 className={styles.modalTitle}>
              {lifecycleModal.action === "delete" ? (
                <span className="u269-head">
                  <i className="u269-badge" aria-hidden="true">
                    !
                  </i>
                  <span>
                    {lifecycleModal.kind === "shared"
                      ? `Delete team space "${lifecycleModal.name}"?`
                      : `Delete "${lifecycleModal.name}"?`}
                  </span>
                </span>
              ) : lifecycleModal.action === "unshare" ? (
                `Stop sharing "${lifecycleModal.name}"?`
              ) : (
                `Leave "${lifecycleModal.name}"?`
              )}
            </h3>

            {lifecycleModal.action === "delete" && (
              <>
                <div className={`${styles.alert} ${styles.alertDanger}`}>
                  <span>
                    {lifecycleModal.kind === "shared"
                      ? "All teammates will immediately lose access, and every page, uploaded file, and version history in this team space will be permanently deleted. This action cannot be undone."
                      : "Every page, uploaded file, and version history in this space will be permanently deleted. This action cannot be undone."}
                  </span>
                </div>
                <LucianTypeNameConfirm
                  expectedName={lifecycleModal.name}
                  value={deleteConfirmInput}
                  disabled={busy}
                  inputAriaLabel="Confirm space name"
                  onChange={(next) => {
                    setDeleteConfirmInput(next);
                    setLifecycleError(null);
                  }}
                />
              </>
            )}

            {lifecycleModal.action === "unshare" && (
              <p className={styles.cardSub}>
                All teammates will immediately lose access and active share links will stop working. The space will be
                moved back into your Private spaces with all pages and history intact.
              </p>
            )}

            {lifecycleModal.action === "leave" && (
              <p className={styles.cardSub}>
                You will be removed from &ldquo;{lifecycleModal.name}&rdquo; and it will no longer appear in your
                Knowledge library or Tina context. Other teammates keep access and no pages are deleted.
              </p>
            )}

            {lifecycleError && (
              <div className={`${styles.alert} ${styles.alertDanger}`} role="alert">
                <span>{lifecycleError}</span>
              </div>
            )}

            <div className={styles.inlineForm} style={{ justifyContent: "flex-end" }}>
              <button type="button" className={styles.btn} disabled={busy} onClick={closeLifecycleModal}>
                Cancel
              </button>
              {lifecycleModal.action === "delete" && (
                <button
                  type="submit"
                  className={`${styles.btn} ${styles.btnDangerSolid}`}
                  disabled={busy || !isDeleteConfirmMatch}
                >
                  <WebIcon name="trash" size={13} />
                  <span>{busy ? "Deleting…" : "Permanently delete"}</span>
                </button>
              )}
              {lifecycleModal.action === "unshare" && (
                <button type="submit" className={`${styles.btn} ${styles.btnDanger}`} disabled={busy}>
                  <WebIcon name="user" size={13} />
                  <span>{busy ? "Converting…" : "Stop sharing"}</span>
                </button>
              )}
              {lifecycleModal.action === "leave" && (
                <button type="submit" className={`${styles.btn} ${styles.btnDanger}`} disabled={busy}>
                  <WebIcon name="logout" size={13} />
                  <span>{busy ? "Leaving…" : "Leave space"}</span>
                </button>
              )}
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
