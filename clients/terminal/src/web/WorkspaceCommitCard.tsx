"use client";
/** WorkspaceCommitCard — Interactive git-commit summary card for agent workspace mutations.
 *  Extracts touched files from structured toolSteps (and falls back to readWorkspaceGit for
 *  older history turns), opens files directly in Knowledge, copies the commit SHA, and lazy-loads
 *  a bounded syntax-colored unified diff via readWorkspaceGitDiff. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { WebIcon } from "./Icons";
import { normalizeAgentToolName } from "./AgentActivitySteps";
import { friendlyPageTitle } from "./knowledgeFriendly";
import { buildGenUiCardPlan, type GenUiCardPlanOptions } from "./genUiCardPlan";
import { isAllowedToolUiPayload, type ToolStepRecord } from "../surfaces/chatMeta";
import { readWorkspaceGit, readWorkspaceGitDiff } from "../surfaces/workspaceApi";
import { OPEN_ENTITY_EVENT } from "../canvas/actions";
import styles from "./WorkspaceCommitCard.module.css";

export type CommittedFileKind = "added" | "updated" | "moved" | "deleted" | "task";

export interface CommittedFileEntry {
  path: string;
  label: string;
  kind: CommittedFileKind;
  slug?: string;
  openable: boolean;
}

const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const DIFF_PREVIEW_LINES = 80;
const DIFF_TABLE_PREVIEW_ROWS = 40;

export interface VisualDiffRow {
  kind: "change" | "context";
  oldLine?: number;
  newLine?: number;
  before?: string;
  after?: string;
}

export interface ParsedDiffFile {
  path: string;
  added: number;
  removed: number;
  rows: VisualDiffRow[];
}

export interface ParsedUnifiedDiff {
  files: ParsedDiffFile[];
  totalAdded: number;
  totalRemoved: number;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Parse unified git diff text into structured Before/After rows per file for Visual Diff Table rendering. */
export function parseUnifiedDiff(raw: string): ParsedUnifiedDiff {
  if (!raw.trim()) return { files: [], totalAdded: 0, totalRemoved: 0 };
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let oldNum = 1;
  let newNum = 1;
  let totalAdded = 0;
  let totalRemoved = 0;

  const ensureFile = (path = "Changes"): ParsedDiffFile => {
    if (!current) {
      current = { path, added: 0, removed: 0, rows: [] };
      files.push(current);
    }
    return current;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      current = { path: m?.[2] || m?.[1] || "Changes", added: 0, removed: 0, rows: [] };
      files.push(current);
      i += 1;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const clean = line.slice(4).trim().replace(/^b\//, "");
      if (clean && clean !== "/dev/null") {
        if (!current) {
          current = { path: clean, added: 0, removed: 0, rows: [] };
          files.push(current);
        } else if (current.path === "Changes") {
          current.path = clean;
        }
      }
      i += 1;
      continue;
    }
    if (
      line.startsWith("--- ") ||
      line.startsWith("index ") ||
      line.startsWith("new file ") ||
      line.startsWith("deleted file ") ||
      line.startsWith("similarity ") ||
      line.startsWith("rename ") ||
      line.startsWith("\\ No newline")
    ) {
      i += 1;
      continue;
    }
    const hunk = HUNK_HEADER_RE.exec(line);
    if (hunk) {
      ensureFile();
      oldNum = Number(hunk[1]) || 1;
      newNum = Number(hunk[2]) || 1;
      i += 1;
      continue;
    }
    if (line.startsWith("-") || line.startsWith("+")) {
      const target = ensureFile();
      const dels: Array<{ line: number; text: string }> = [];
      const adds: Array<{ line: number; text: string }> = [];
      while (i < lines.length && lines[i].startsWith("-") && !lines[i].startsWith("--- ")) {
        dels.push({ line: oldNum++, text: lines[i].slice(1) });
        target.removed += 1;
        totalRemoved += 1;
        i += 1;
      }
      while (i < lines.length && lines[i].startsWith("+") && !lines[i].startsWith("+++ ")) {
        adds.push({ line: newNum++, text: lines[i].slice(1) });
        target.added += 1;
        totalAdded += 1;
        i += 1;
      }
      const pairCount = Math.max(dels.length, adds.length);
      for (let p = 0; p < pairCount; p += 1) {
        const d = dels[p];
        const a = adds[p];
        target.rows.push({
          kind: "change",
          ...(d ? { oldLine: d.line, before: d.text } : {}),
          ...(a ? { newLine: a.line, after: a.text } : {}),
        });
      }
      continue;
    }
    if (line.startsWith(" ")) {
      const target = ensureFile();
      target.rows.push({
        kind: "context",
        oldLine: oldNum++,
        newLine: newNum++,
        before: line.slice(1),
        after: line.slice(1),
      });
    }
    i += 1;
  }

  return {
    files: files.filter((f) => f.rows.length > 0),
    totalAdded,
    totalRemoved,
  };
}

function readStringArg(args: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (!args) return "";
  for (const k of keys) {
    const val = args[k];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function normalizeWorkspaceSlug(raw: string): string | undefined {
  const s = raw.trim();
  if (!s || s === "personal" || s === "*") return undefined;
  return s;
}

function isSafeRelativePath(cleanPath: string): boolean {
  return (
    cleanPath.length > 0 &&
    !cleanPath.includes("..") &&
    !cleanPath.includes("\\") &&
    !/[\x00-\x1f]/.test(cleanPath)
  );
}

/** Extract deduplicated workspace mutations from a turn's structured toolSteps. */
export function extractCommittedFiles(toolSteps?: ToolStepRecord[]): CommittedFileEntry[] {
  if (!toolSteps?.length) return [];
  const byKey = new Map<string, CommittedFileEntry>();

  for (const step of toolSteps) {
    if (step.status === "error") continue;
    const norm = normalizeAgentToolName(step.tool);
    const args = step.args;
    const slug = normalizeWorkspaceSlug(readStringArg(args, ["workspace", "slug"]));

    let kind: CommittedFileKind | null = null;
    let rawPath = "";
    if (norm === "create_wiki") {
      kind = "added";
      rawPath = readStringArg(args, ["path", "file_path"]);
    } else if (norm === "update_wiki" || norm === "patch_wiki" || norm === "Write" || norm === "Edit" || norm === "FileChange") {
      kind = "updated";
      rawPath = readStringArg(args, ["path", "file_path", "target"]);
    } else if (norm === "move_wiki") {
      kind = "moved";
      rawPath = readStringArg(args, ["to_path", "new_path", "destination", "path"]);
    } else if (norm === "delete_wiki") {
      kind = "deleted";
      rawPath = readStringArg(args, ["path", "file_path"]);
    } else if (norm === "create_task" || norm === "update_task") {
      kind = "task";
      rawPath = readStringArg(args, ["path", "file_path"]) || readStringArg(args, ["title", "id"]);
    } else if (norm === "sync_meeting_tasks") {
      kind = "task";
      const midVal = args?.meeting_id;
      const midStr = typeof midVal === "number" || (typeof midVal === "string" && midVal.trim())
        ? String(midVal).trim()
        : "";
      rawPath = midStr ? `Synced tasks from meeting #${midStr}` : "Synced meeting tasks";
    }

    if (!kind || !rawPath) continue;
    const cleanPath = rawPath.replace(/^\/+/, "");
    const openable = kind !== "deleted" && isSafeRelativePath(cleanPath) && /\.md$/i.test(cleanPath);
    const key = `${slug ?? ""}:${cleanPath}`;
    const existing = byKey.get(key);
    // Preserve "added" if created and immediately patched in the same turn; let "deleted" win.
    const nextKind: CommittedFileKind =
      kind === "deleted"
        ? "deleted"
        : existing?.kind === "added" && kind === "updated"
          ? "added"
          : kind;
    byKey.set(key, {
      path: cleanPath,
      label: /\.md$/i.test(cleanPath) ? friendlyPageTitle(cleanPath) : cleanPath,
      kind: nextKind,
      ...(slug ? { slug } : {}),
      openable,
    });
  }

  return Array.from(byKey.values());
}

const OTHER_WRITE_TOOLS = new Set([
  "create_wiki",
  "update_wiki",
  "patch_wiki",
  "move_wiki",
  "delete_wiki",
  "Write",
  "Edit",
  "FileChange",
]);

/** Return true when every workspace write in `toolSteps` is already rendered as a visible
 *  GenUI mutation card (`task_mutation` or non-dry-run `meeting_sync_result`) in `buildGenUiCardPlan`,
 *  preventing both double-suppression and duplicate WorkspaceCommitCard stacks. */
export function isCommitCoveredByGenUiCards(
  toolSteps?: ToolStepRecord[],
  planOpts?: GenUiCardPlanOptions,
): boolean {
  if (!toolSteps?.length) return false;
  const mutationKeys: string[] = [];

  for (let idx = 0; idx < toolSteps.length; idx += 1) {
    const step = toolSteps[idx];
    if (step.status === "error") continue;
    const norm = normalizeAgentToolName(step.tool);
    if (OTHER_WRITE_TOOLS.has(norm)) return false;

    const validGenUi = isAllowedToolUiPayload(step.tool, step.data);
    const key = step.callId || `${norm}-${idx}`;

    if (norm === "create_task" || norm === "update_task") {
      if (!validGenUi || step.data?.kind !== "task_mutation") return false;
      mutationKeys.push(key);
    } else if (norm === "sync_meeting_tasks") {
      if (!validGenUi || step.data?.kind !== "meeting_sync_result") return false;
      if (step.data.dry_run) continue;
      mutationKeys.push(key);
    }
  }

  if (mutationKeys.length === 0) return false;
  const plan = buildGenUiCardPlan(toolSteps, planOpts);
  const visibleKeys = new Set(plan.visible.map((e) => e.key));
  return mutationKeys.every((k) => visibleKeys.has(k));
}

const KIND_META: Record<CommittedFileKind, { badge: string; sr: string; cls: string }> = {
  added: { badge: "A", sr: "Added", cls: styles.kindAdded },
  updated: { badge: "M", sr: "Updated", cls: styles.kindUpdated },
  moved: { badge: "R", sr: "Moved", cls: styles.kindMoved },
  deleted: { badge: "D", sr: "Deleted", cls: styles.kindDeleted },
  task: { badge: "T", sr: "Task", cls: styles.kindTask },
};

export interface WorkspaceCommitCardProps {
  commit: string;
  toolSteps?: ToolStepRecord[];
  slug?: string;
  compact?: boolean;
  summaryLabel?: string;
  onOpenDoc?: (path: string, slug?: string) => void;
}

export function WorkspaceCommitCard({
  commit,
  toolSteps,
  slug,
  compact = false,
  summaryLabel,
  onOpenDoc,
}: WorkspaceCommitCardProps) {
  const [expanded, setExpanded] = useState(!compact);
  const [copiedSha, setCopiedSha] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffMode, setDiffMode] = useState<"visual" | "raw">("visual");
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [diffText, setDiffText] = useState<string | null>(null);
  const [diffExpanded, setDiffExpanded] = useState(false);
  const [gitFiles, setGitFiles] = useState<CommittedFileEntry[] | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const diffSeqRef = useRef(0);
  const prevCommitKeyRef = useRef(`${commit}|${slug ?? ""}`);
  const bodyId = useId();
  const diffId = useId();

  useEffect(() => {
    const nextKey = `${commit}|${slug ?? ""}`;
    if (prevCommitKeyRef.current === nextKey) return;
    prevCommitKeyRef.current = nextKey;
    diffSeqRef.current += 1;
    setDiffOpen(false);
    setDiffLoading(false);
    setDiffError(null);
    setDiffText(null);
    setDiffExpanded(false);
    setGitFiles(null);
    setCopiedSha(false);
  }, [commit, slug]);

  useEffect(() => {
    return () => {
      diffSeqRef.current += 1;
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const isRealSha = COMMIT_SHA_RE.test(commit.trim());
  const shortSha = isRealSha ? commit.trim().slice(0, 7) : "";

  const derivedFiles = useMemo(() => extractCommittedFiles(toolSteps), [toolSteps]);
  const files = derivedFiles.length > 0 ? derivedFiles : (gitFiles ?? []);

  // If toolSteps had no file list (e.g., older history turn), resolve files lazily from git log on expand.
  useEffect(() => {
    if (!expanded || !isRealSha || derivedFiles.length > 0 || gitFiles !== null) return;
    let alive = true;
    void readWorkspaceGit(slug ? { slug } : undefined)
      .then((state) => {
        if (!alive) return;
        const match = state.commits.find((c) => c.sha.startsWith(shortSha) || commit.startsWith(c.sha));
        const list: CommittedFileEntry[] = (match?.files ?? [])
          .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
          .slice(0, 20)
          .map((p) => {
            const clean = p.replace(/^\/+/, "");
            const isTaskFile = /^kg\/entities\/task\/(?!index\.md$|log\.md$)[^/]+\.md$/i.test(clean);
            return {
              path: clean,
              label: /\.md$/i.test(clean) ? friendlyPageTitle(clean) : clean,
              kind: isTaskFile ? "task" : "updated",
              ...(slug ? { slug } : {}),
              openable: isSafeRelativePath(clean) && /\.md$/i.test(clean),
            };
          });
        setGitFiles(list);
      })
      .catch(() => {
        if (alive) setGitFiles([]);
      });
    return () => {
      alive = false;
    };
  }, [commit, derivedFiles.length, expanded, gitFiles, isRealSha, shortSha, slug]);

  const handleCopySha = useCallback(() => {
    if (!isRealSha) return;
    const cb = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!cb?.writeText) return;
    void cb.writeText(commit.trim()).then(() => {
      setCopiedSha(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedSha(false);
      }, 1600);
    }).catch(() => undefined);
  }, [commit, isRealSha]);

  const handleOpenFile = useCallback(
    (entry: CommittedFileEntry) => {
      if (!entry.openable) return;
      if (onOpenDoc) {
        onOpenDoc(entry.path, entry.slug ?? slug);
        return;
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent(OPEN_ENTITY_EVENT, {
            detail: { path: entry.path, slug: entry.slug ?? slug },
          }),
        );
      }
    },
    [onOpenDoc, slug],
  );

  const loadDiff = useCallback(async () => {
    if (!isRealSha) return;
    const seq = ++diffSeqRef.current;
    setDiffLoading(true);
    setDiffError(null);
    try {
      const inferredSlug = files.find((f) => f.slug)?.slug;
      const targetSlug = slug ?? inferredSlug;
      let res: { diff?: string };
      try {
        res = await readWorkspaceGitDiff({
          sha: commit.trim(),
          ...(targetSlug ? { slug: targetSlug } : {}),
        });
      } catch (firstErr) {
        if (!slug && inferredSlug) {
          res = await readWorkspaceGitDiff({ sha: commit.trim() });
        } else {
          throw firstErr;
        }
      }
      if (diffSeqRef.current !== seq) return;
      setDiffText(res.diff || "");
    } catch {
      if (diffSeqRef.current !== seq) return;
      setDiffError("Diff unavailable for this commit.");
    } finally {
      if (diffSeqRef.current === seq) setDiffLoading(false);
    }
  }, [commit, files, isRealSha, slug]);

  const toggleDiff = useCallback(async () => {
    if (!isRealSha) return;
    if (diffOpen) {
      setDiffOpen(false);
      return;
    }
    setExpanded(true);
    setDiffOpen(true);
    if (diffText !== null || diffLoading) return;
    await loadDiff();
  }, [diffLoading, diffOpen, diffText, isRealSha, loadDiff]);

  const diffLines = useMemo(() => (diffText ? diffText.replace(/\r\n/g, "\n").split("\n") : []), [diffText]);
  const visibleDiffLines = diffExpanded ? diffLines : diffLines.slice(0, DIFF_PREVIEW_LINES);
  const parsedDiff = useMemo(() => parseUnifiedDiff(diffText ?? ""), [diffText]);
  const totalVisualRows = useMemo(
    () => parsedDiff.files.reduce((sum, f) => sum + f.rows.length, 0),
    [parsedDiff],
  );
  const canRenderVisual = parsedDiff.files.length > 0;
  const activeDiffMode = diffMode === "visual" && canRenderVisual ? "visual" : "raw";

  const summaryText =
    summaryLabel ||
    (files.length > 0
      ? `Updated ${files.length} ${files.length === 1 ? "file" : "files"}`
      : "Workspace updated");

  return (
    <div
      className={`${styles.card} ${compact ? styles.compact : ""}`}
      data-testid="workspace-commit-card"
    >
      <div className={styles.header}>
        <button
          type="button"
          className={styles.headerToggle}
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className={styles.commitDot} aria-hidden="true">
            <WebIcon name="check" size={11} />
          </span>
          <span className={styles.summary} title={summaryText}>{summaryText}</span>
          <span className={`${styles.chevron} ${expanded ? styles.chevronOpen : ""}`} aria-hidden="true">
            <WebIcon name="chevronDown" size={12} />
          </span>
        </button>

        <span className={styles.headerMeta}>
          {isRealSha && (
            <button
              type="button"
              className={styles.shaBtn}
              aria-label={copiedSha ? `Copied commit ${shortSha}` : `Copy commit SHA ${shortSha}`}
              title={copiedSha ? "Copied commit SHA" : `Copy ${commit.trim()}`}
              onClick={handleCopySha}
            >
              <span>{copiedSha ? "Copied" : shortSha}</span>
            </button>
          )}
          {isRealSha && (
            <button
              type="button"
              className={`${styles.diffBtn} ${diffOpen ? styles.diffBtnActive : ""}`}
              aria-expanded={diffOpen}
              aria-controls={diffId}
              onClick={() => void toggleDiff()}
            >
              <span>{diffOpen ? "Hide diff" : "Diff"}</span>
            </button>
          )}
        </span>
      </div>

      {expanded && (
        <div id={bodyId} className={styles.body}>
          {files.length > 0 ? (
            <ul className={styles.fileList} aria-label="Committed workspace files">
              {files.map((f) => {
                const meta = KIND_META[f.kind];
                return (
                  <li key={`${f.slug ?? ""}:${f.path}`} className={styles.fileRow}>
                    <span className={`${styles.kindPill} ${meta.cls}`} aria-label={meta.sr} title={meta.sr}>
                      {meta.badge}
                    </span>
                    <span className={styles.fileCopy}>
                      <span className={styles.fileLabel} title={f.path}>
                        {f.label}
                      </span>
                      {f.label !== f.path && (
                        <span className={styles.filePath} title={f.path}>
                          {f.path}
                        </span>
                      )}
                    </span>
                    {f.openable && (
                      <button
                        type="button"
                        className={styles.openBtn}
                        aria-label={`Open ${f.label} in Knowledge`}
                        onClick={() => handleOpenFile(f)}
                      >
                        <span>Open</span>
                        <WebIcon name="chevronRight" size={11} />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className={styles.emptyFiles}>Changes committed to Knowledge workspace.</div>
          )}

          {diffOpen && (
            <div id={diffId} className={styles.diffBox} data-testid="commit-diff-viewer">
              {diffLoading ? (
                <div className={styles.diffNotice} role="status">Loading commit diff…</div>
              ) : diffError ? (
                <div className={styles.diffErrorRow} role="alert">
                  <span>{diffError}</span>
                  <button
                    type="button"
                    className={styles.diffRetryBtn}
                    onClick={() => void loadDiff()}
                  >
                    Retry diff
                  </button>
                </div>
              ) : diffLines.length === 0 ? (
                <div className={styles.diffNotice}>No text diff available.</div>
              ) : (
                <>
                  <div className={styles.diffToolbar}>
                    <span className={styles.diffStats}>
                      {parsedDiff.totalAdded > 0 && (
                        <span className={styles.diffStatAdd}>+{parsedDiff.totalAdded}</span>
                      )}
                      {parsedDiff.totalRemoved > 0 && (
                        <span className={styles.diffStatDel}>−{parsedDiff.totalRemoved}</span>
                      )}
                      {parsedDiff.files.length > 0 && (
                        <span className={styles.diffStatFiles}>
                          {parsedDiff.files.length} {parsedDiff.files.length === 1 ? "file" : "files"}
                        </span>
                      )}
                    </span>
                    {canRenderVisual && (
                      <span className={styles.diffModeGroup} role="group" aria-label="Diff view mode">
                        <button
                          type="button"
                          className={`${styles.diffModeBtn} ${activeDiffMode === "visual" ? styles.diffModeBtnActive : ""}`}
                          aria-pressed={activeDiffMode === "visual"}
                          onClick={() => setDiffMode("visual")}
                        >
                          Visual
                        </button>
                        <button
                          type="button"
                          className={`${styles.diffModeBtn} ${activeDiffMode === "raw" ? styles.diffModeBtnActive : ""}`}
                          aria-pressed={activeDiffMode === "raw"}
                          onClick={() => setDiffMode("raw")}
                        >
                          Raw
                        </button>
                      </span>
                    )}
                  </div>

                  {activeDiffMode === "visual" ? (
                    <div className={styles.diffTableWrap} data-testid="commit-diff-table">
                      {(() => {
                        let remaining = diffExpanded ? Number.POSITIVE_INFINITY : DIFF_TABLE_PREVIEW_ROWS;
                        return parsedDiff.files.map((file, fileIdx) => {
                          if (remaining <= 0) return null;
                          const slice = file.rows.slice(0, remaining);
                          remaining -= slice.length;
                          return (
                            <div key={`${file.path}-${fileIdx}`} className={styles.diffFileSection}>
                              {parsedDiff.files.length > 1 && (
                                <div className={styles.diffFileHead}>
                                  <span className={styles.diffFileName}>{file.path}</span>
                                  <span className={styles.diffStats}>
                                    {file.added > 0 && <span className={styles.diffStatAdd}>+{file.added}</span>}
                                    {file.removed > 0 && <span className={styles.diffStatDel}>−{file.removed}</span>}
                                  </span>
                                </div>
                              )}
                              <table className={styles.diffTable}>
                                <thead>
                                  <tr>
                                    <th scope="col" className={styles.diffThNum} aria-label="Before line">#</th>
                                    <th scope="col" className={styles.diffTh}>Before</th>
                                    <th scope="col" className={styles.diffThNum} aria-label="After line">#</th>
                                    <th scope="col" className={styles.diffTh}>After</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {slice.map((row, rowIdx) => {
                                    const hasDel = row.kind === "change" && row.before !== undefined;
                                    const hasAdd = row.kind === "change" && row.after !== undefined;
                                    return (
                                      <tr key={rowIdx} className={styles.diffTr}>
                                        <td className={`${styles.diffTdNum} ${hasDel ? styles.diffCellDel : ""}`}>
                                          {row.oldLine ?? ""}
                                        </td>
                                        <td className={`${styles.diffTd} ${hasDel ? styles.diffCellDel : row.kind === "change" ? styles.diffCellEmpty : ""}`}>
                                          {row.before !== undefined && (
                                            <>
                                              {hasDel && <span className={styles.diffSign}>-</span>}
                                              <span>{row.before}</span>
                                            </>
                                          )}
                                        </td>
                                        <td className={`${styles.diffTdNum} ${hasAdd ? styles.diffCellAdd : ""}`}>
                                          {row.newLine ?? ""}
                                        </td>
                                        <td className={`${styles.diffTd} ${hasAdd ? styles.diffCellAdd : row.kind === "change" ? styles.diffCellEmpty : ""}`}>
                                          {row.after !== undefined && (
                                            <>
                                              {hasAdd && <span className={styles.diffSign}>+</span>}
                                              <span>{row.after}</span>
                                            </>
                                          )}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          );
                        });
                      })()}
                    </div>
                  ) : (
                    <pre className={styles.diffPre}>
                      <code>
                        {visibleDiffLines.map((line, idx) => {
                          const cls = line.startsWith("@@")
                            ? styles.diffHunk
                            : line.startsWith("+++") || line.startsWith("---")
                              ? styles.diffMeta
                              : line.startsWith("+")
                                ? styles.diffAdd
                                : line.startsWith("-")
                                  ? styles.diffDel
                                  : styles.diffCtx;
                          return (
                            <span key={idx} className={cls}>
                              {line}
                            </span>
                          );
                        })}
                      </code>
                    </pre>
                  )}

                  {(activeDiffMode === "visual"
                    ? totalVisualRows > DIFF_TABLE_PREVIEW_ROWS
                    : diffLines.length > DIFF_PREVIEW_LINES) && (
                    <button
                      type="button"
                      className={styles.diffExpandBtn}
                      aria-expanded={diffExpanded}
                      onClick={() => setDiffExpanded((v) => !v)}
                    >
                      {diffExpanded
                        ? "Collapse diff"
                        : activeDiffMode === "visual"
                          ? `Show full diff (${totalVisualRows} rows)`
                          : `Show full diff (${diffLines.length} lines)`}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
