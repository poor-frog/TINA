"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { WebIcon } from "./Icons";
import styles from "./meetingDetail.module.css";

type Source = {
  id: string;
  kind: "transcript" | "document";
  quote: string;
  path?: string;
  speaker_name?: string | null;
  paragraph?: number;
};
type Answer = { claims: { text: string; source_ids: string[] }[]; sources: Source[] };
type Job = {
  id: string;
  status: "running" | "completed" | "failed";
  workspace?: string;
  path?: string;
  answer?: Answer;
};
type Workspace = { slug: string; name: string | null };

const SYSTEM_BASENAMES = new Set(["readme.md", "index.md", "_index.md"]);
const PRIMARY_ROOTS = new Set(["notes", "docs", "wiki", "sources", "concepts"]);

function isSystemDraftDocument(docPath: string): boolean {
  const base = docPath.split("/").pop()?.toLowerCase() ?? "";
  return SYSTEM_BASENAMES.has(base);
}

function documentSortRank(docPath: string): number {
  const first = docPath.split("/")[0]?.toLowerCase() ?? "";
  if (PRIMARY_ROOTS.has(first)) return 0;
  if (docPath.toLowerCase().startsWith("kg/entities/meeting/")) return 1;
  return 2;
}

/** Hide boilerplate index/README files when real documents exist, and place notes/docs first. */
export function filterDraftDocuments(paths: string[]): string[] {
  const clean = paths.filter((item) => !isSystemDraftDocument(item));
  const chosen = clean.length > 0 ? clean : paths;
  return [...chosen].sort((a, b) => {
    const rankDiff = documentSortRank(a) - documentSortRank(b);
    return rankDiff !== 0 ? rankDiff : a.localeCompare(b);
  });
}

/** Turn a raw workspace Markdown path into a scannable label while keeping the raw path as option value. */
export function formatDraftDocumentLabel(docPath: string): string {
  const parts = docPath.split("/").filter(Boolean);
  const rawFile = parts.pop() ?? docPath;
  const stem = rawFile.replace(/\.md$/i, "");
  const folder = parts.length > 0 ? parts[parts.length - 1] : "";

  const dateMatch = stem.match(/^(\d{4}-\d{2}-\d{2})[-_]+(.+)$/);
  const datePrefix = dateMatch ? dateMatch[1] : "";
  let body = dateMatch ? dateMatch[2] : stem;

  // Trim auto-generated 4-char disambiguation suffix on dated note slugs without stripping 4-digit years (-2025, -2026).
  if (datePrefix && body.length >= 16) {
    body = body.replace(/-(?!(?:19|20)\d{2}$)[0-9a-f]{4}$/i, "");
  } else if (body.length >= 16) {
    // Only strip non-year hex suffixes that include at least one hex letter a-f.
    body = body.replace(/-(?=[0-9a-f]*[a-f])[0-9a-f]{4}$/i, "");
  }

  let readable = body.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  if (readable) {
    readable = readable.charAt(0).toUpperCase() + readable.slice(1);
  }
  if (readable.length > 68) {
    readable = `${readable.slice(0, 67).trimEnd()}…`;
  }

  const baseLabel = datePrefix ? `${datePrefix} ${readable}` : readable || stem;
  return folder ? `${baseLabel} (${folder})` : baseLabel;
}

function submitErrorMessage(status: number): string {
  if (status === 403) return "You do not have permission to read the selected document. Pick another document.";
  if (status === 409) return "This meeting is still in progress. Wait until it ends to generate a draft.";
  if (status === 503) return "The draft service is busy. Try again in a few seconds.";
  return "Could not generate the draft. Check document access and try again.";
}

export function PostMeetingDraft({ meetingId }: { meetingId: string }) {
  const url = `/api/post-meeting-draft/${encodeURIComponent(meetingId)}`;
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [workspace, setWorkspace] = useState("");
  const [documents, setDocuments] = useState<string[] | null>(null);
  const [path, setPath] = useState("");
  const [job, setJob] = useState<Job | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [source, setSource] = useState<Source | null>(null);
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<number | null>(null);
  const submittingRef = useRef(false);
  const submitAbortRef = useRef<AbortController | null>(null);
  const jobRef = useRef<Job | null>(job);
  jobRef.current = job;

  useEffect(() => {
    return () => {
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
      submittingRef.current = false;
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const refresh = useCallback(async (signal: AbortSignal) => {
    try {
      const response = await fetch(url, { signal, cache: "no-store" });
      if ([401, 403, 404, 409].includes(response.status)) {
        if (!signal.aborted) {
          setWorkspaces(null);
          setJob(null);
          setSource(null);
          setError("");
        }
        return;
      }
      if (!response.ok) throw new Error();
      const result: { workspaces: Workspace[]; job: Job | null } = await response.json();
      if (signal.aborted || !Array.isArray(result.workspaces)) return;
      setWorkspaces(result.workspaces);
      setJob(result.job);
      setError("");
      setWorkspace((value) => value || result.job?.workspace || result.workspaces[0]?.slug || "");
    } catch {
      if (!signal.aborted) setError("Could not load draft status.");
    }
  }, [url]);

  useEffect(() => {
    submitAbortRef.current?.abort();
    submitAbortRef.current = null;
    submittingRef.current = false;
    setWorkspaces(null);
    setWorkspace("");
    setDocuments(null);
    setPath("");
    setJob(null);
    setSubmitting(false);
    setError("");
    setSource(null);
    setCopied(false);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  // Single-flight polling while a draft job is running so slow responses never overlap.
  useEffect(() => {
    if (job?.status !== "running") return;
    const controller = new AbortController();
    let timer: number | undefined;
    const poll = async () => {
      await refresh(controller.signal);
      if (!controller.signal.aborted) {
        timer = window.setTimeout(() => void poll(), 2500);
      }
    };
    timer = window.setTimeout(() => void poll(), 2500);
    return () => {
      if (timer) window.clearTimeout(timer);
      controller.abort();
    };
  }, [job?.status, refresh]);

  useEffect(() => {
    if (!workspace) return;
    const controller = new AbortController();
    setDocuments(null);
    setPath("");
    fetch(`${url}?workspace=${encodeURIComponent(workspace)}`, { signal: controller.signal, cache: "no-store" })
      .then((response) => {
        if (!response.ok) throw new Error();
        return response.json() as Promise<{ documents: string[] }>;
      })
      .then((result) => {
        if (controller.signal.aborted) return;
        const filtered = filterDraftDocuments(Array.isArray(result.documents) ? result.documents : []);
        setDocuments(filtered);
        const currentJob = jobRef.current;
        if (currentJob?.path && currentJob.workspace === workspace && filtered.includes(currentJob.path)) {
          setPath((current) => current || currentJob.path || "");
        }
        setError("");
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setDocuments([]);
          setError("Could not load documents in this workspace.");
        }
      });
    return () => controller.abort();
  }, [workspace, url]);

  // Pre-select the last-used document in the same workspace so retrying takes one click.
  useEffect(() => {
    if (!documents?.length || !job?.path || job.workspace !== workspace) return;
    if (documents.includes(job.path)) {
      setPath((current) => current || job.path || "");
    }
  }, [documents, job?.path, job?.workspace, workspace]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submittingRef.current || submitting || job?.status === "running" || !path) return;
    submittingRef.current = true;
    const controller = new AbortController();
    submitAbortRef.current = controller;
    setSubmitting(true);
    setError("");
    setSource(null);
    setCopied(false);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace, path }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!response.ok) {
        setError(submitErrorMessage(response.status));
        return;
      }
      const result: { job: Job } = await response.json();
      if (controller.signal.aborted) return;
      setJob(result.job);
    } catch {
      if (!controller.signal.aborted) {
        setError("Could not reach the draft service. Try again in a few seconds.");
      }
    } finally {
      if (submitAbortRef.current === controller) {
        submitAbortRef.current = null;
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }

  async function copy() {
    const answer = job?.answer;
    if (!answer) return;
    try {
      await navigator.clipboard.writeText(
        answer.claims
          .map((claim) => {
            const refs = claim.source_ids
              .map((id) => answer.sources.findIndex((item) => item.id === id))
              .filter((idx) => idx >= 0)
              .map((idx) => `[${idx + 1}]`)
              .join(" ");
            return refs ? `- ${claim.text} ${refs}` : `- ${claim.text}`;
          })
          .join("\n"),
      );
      setCopied(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      setError("Could not copy automatically. Select the draft text to copy it.");
    }
  }

  if (workspaces === null) return null;
  const busy = submitting || job?.status === "running";
  const answer = job?.answer;
  const submitLabel = busy
    ? "Generating…"
    : job?.status === "failed" || job?.status === "completed"
      ? "Regenerate draft"
      : "Generate draft";

  return (
    <section className={styles.skillCard} aria-label="Post-meeting draft">
      <div className={styles.summaryHead}>
        <div>
          <span className={styles.skillMeta}>Document comparison</span>
          <h3>Post-meeting draft</h3>
        </div>
        {!!answer?.claims.length && (
          <button type="button" className={styles.ghostBtn} onClick={() => void copy()}>
            <WebIcon name={copied ? "check" : "copy"} size={13} /> {copied ? "Copied" : "Copy"}
          </button>
        )}
      </div>
      <p>Compare the meeting transcript against a workspace Markdown document with cited evidence.</p>
      {workspaces.length ? (
        <form className={styles.draftForm} onSubmit={(event) => void submit(event)}>
          <label>
            Workspace
            <select
              value={workspace}
              onChange={(event) => {
                setWorkspace(event.currentTarget.value);
                setSource(null);
                setCopied(false);
              }}
              disabled={busy}
            >
              {workspaces.map((item) => <option key={item.slug} value={item.slug}>{item.name || item.slug}</option>)}
            </select>
          </label>
          <label>
            Reference document
            <select value={path} onChange={(event) => setPath(event.currentTarget.value)} disabled={busy || !documents?.length}>
              <option value="">{documents === null ? "Loading documents…" : documents.length ? "Select a document" : "No Markdown documents found"}</option>
              {(() => {
                if (!documents?.length) return null;
                const rawLabels = documents.map((item) => formatDraftDocumentLabel(item));
                const counts = new Map<string, number>();
                for (const lbl of rawLabels) counts.set(lbl, (counts.get(lbl) ?? 0) + 1);
                return documents.map((item, idx) => {
                  const base = rawLabels[idx];
                  const label = (counts.get(base) ?? 0) > 1 ? `${base} — ${item}` : base;
                  return (
                    <option key={item} value={item} title={item}>
                      {label}
                    </option>
                  );
                });
              })()}
            </select>
          </label>
          <button type="submit" className={styles.primaryBtn} disabled={busy || !path}>{submitLabel}</button>
        </form>
      ) : <p className={styles.citedMetaText}>Requires a workspace with at least one readable Markdown document.</p>}
      {busy && <p role="status" className={styles.citedMetaText}>Generating draft (usually takes 15 to 30 seconds). You can leave this page and check back shortly.</p>}
      {job?.status === "failed" && !busy && (
        <p role="status" className={styles.citedWarnText}>
          {job.path
            ? `Could not generate draft for “${formatDraftDocumentLabel(job.path)}” (the document may have changed, lacked matching context, or the job timed out). Pick another document or click Regenerate draft.`
            : "Could not generate draft (insufficient context or job timed out). Pick another document and try again."}
        </p>
      )}
      {error && <p role="alert" className={styles.citedErrorText}>{error}</p>}
      {answer && (
        <>
          {job?.path && (
            <p className={styles.citedMetaText} title={job.path}>
              Reference document: {formatDraftDocumentLabel(job.path)}
            </p>
          )}
          {!answer.claims.length && <p className={styles.citedMetaText}>Not enough matching evidence across the meeting and document to build a draft.</p>}
          <ul className={styles.draftClaims}>
            {answer.claims.map((claim, index) => (
              <li key={index}>
                {claim.text}{" "}
                {claim.source_ids.map((id) => {
                  const sourceIndex = answer.sources.findIndex((item) => item.id === id);
                  const item = answer.sources[sourceIndex];
                  if (!item) return null;
                  return (
                    <button
                      key={id}
                      type="button"
                      className={styles.ghostBtn}
                      aria-expanded={source?.id === id}
                      onClick={() => setSource((current) => current?.id === id ? null : item)}
                    >
                      {item.kind === "transcript" ? "Transcript" : "Document"} {sourceIndex + 1}
                    </button>
                  );
                })}
              </li>
            ))}
          </ul>
          {source && (
            <blockquote className={styles.draftSource}>
              <strong>{source.kind === "document" ? (source.path ? formatDraftDocumentLabel(source.path) : "Document") : source.speaker_name || "Meeting transcript"}</strong>
              <p>{source.quote}</p>
            </blockquote>
          )}
        </>
      )}
    </section>
  );
}
