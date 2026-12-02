"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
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

  // Trim auto-generated 4-hex disambiguation suffix on long note slugs.
  if (body.length >= 16) {
    body = body.replace(/-[0-9a-f]{4}$/i, "");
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
  if (status === 403) return "Bạn không có quyền đọc tài liệu đã chọn. Hãy đổi tài liệu khác.";
  if (status === 409) return "Cuộc họp chưa kết thúc nên chưa thể tạo bản nháp.";
  if (status === 503) return "Dịch vụ tạo bản nháp đang bận. Thử lại sau vài giây.";
  return "Chưa tạo được bản nháp. Kiểm tra quyền đọc tài liệu rồi thử lại.";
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

  const refresh = useCallback(async (signal: AbortSignal) => {
    try {
      const response = await fetch(url, { signal, cache: "no-store" });
      if ([401, 403, 404, 409].includes(response.status)) {
        setWorkspaces(null);
        setJob(null);
        setSource(null);
        return;
      }
      if (!response.ok) throw new Error();
      const result: { workspaces: Workspace[]; job: Job | null } = await response.json();
      if (signal.aborted || !Array.isArray(result.workspaces)) return;
      setWorkspaces(result.workspaces);
      setJob(result.job);
      setWorkspace((value) => value || result.job?.workspace || result.workspaces[0]?.slug || "");
    } catch {
      if (!signal.aborted) setError("Chưa tải được trạng thái bản nháp.");
    }
  }, [url]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  useEffect(() => {
    if (job?.status !== "running") return;
    const controller = new AbortController();
    const interval = window.setInterval(() => void refresh(controller.signal), 2500);
    return () => {
      window.clearInterval(interval);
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
        setError("");
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setDocuments([]);
          setError("Chưa tải được tài liệu trong workspace này.");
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
    if (submitting || job?.status === "running" || !path) return;
    setSubmitting(true);
    setError("");
    setSource(null);
    setCopied(false);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace, path }),
      });
      if (!response.ok) {
        setError(submitErrorMessage(response.status));
        return;
      }
      const result: { job: Job } = await response.json();
      setJob(result.job);
    } catch {
      setError("Không kết nối được tới dịch vụ tạo bản nháp. Thử lại sau vài giây.");
    } finally {
      setSubmitting(false);
    }
  }

  async function copy() {
    const answer = job?.answer;
    if (!answer) return;
    try {
      await navigator.clipboard.writeText(answer.claims.map((claim) =>
        `- ${claim.text} ${claim.source_ids.map((id) => `[${answer.sources.findIndex((item) => item.id === id) + 1}]`).join(" ")}`,
      ).join("\n"));
      setCopied(true);
    } catch {
      setError("Chưa sao chép được. Bạn có thể bôi đen nội dung bản nháp để sao chép.");
    }
  }

  if (workspaces === null) return null;
  const busy = submitting || job?.status === "running";
  const answer = job?.answer;
  const submitLabel = busy
    ? "Đang tạo…"
    : job?.status === "failed" || job?.status === "completed"
      ? "Tạo lại bản nháp"
      : "Tạo bản nháp";

  return (
    <section className={styles.skillCard} aria-label="Bản nháp sau họp">
      <div className={styles.summaryHead}>
        <div>
          <span className={styles.skillMeta}>Đối chiếu tài liệu</span>
          <h4>Bản nháp sau họp</h4>
        </div>
        {!!answer?.claims.length && (
          <button type="button" className={styles.ghostBtn} onClick={() => void copy()}>
            <WebIcon name={copied ? "check" : "copy"} size={13} /> {copied ? "Đã sao chép" : "Sao chép"}
          </button>
        )}
      </div>
      <p>So sánh transcript cuộc họp với 1 tài liệu Markdown trong workspace và gắn trích dẫn đối chứng.</p>
      {workspaces.length ? (
        <form className={styles.draftForm} onSubmit={(event) => void submit(event)}>
          <label>
            Workspace
            <select value={workspace} onChange={(event) => setWorkspace(event.currentTarget.value)} disabled={busy}>
              {workspaces.map((item) => <option key={item.slug} value={item.slug}>{item.name || item.slug}</option>)}
            </select>
          </label>
          <label>
            Tài liệu đối chiếu
            <select value={path} onChange={(event) => setPath(event.currentTarget.value)} disabled={busy || !documents?.length}>
              <option value="">{documents === null ? "Đang tải tài liệu…" : documents.length ? "Chọn tài liệu" : "Chưa có tài liệu Markdown"}</option>
              {documents?.map((item) => (
                <option key={item} value={item} title={item}>
                  {formatDraftDocumentLabel(item)}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className={styles.primaryBtn} disabled={busy || !path}>{submitLabel}</button>
        </form>
      ) : <p className={styles.summaryText}>Cần một workspace có tài liệu Markdown mà bạn có quyền đọc.</p>}
      {busy && <p role="status" className={styles.summaryText}>Đang tạo bản nháp (thường mất 15 đến 30 giây). Bạn có thể rời trang rồi quay lại xem kết quả.</p>}
      {job?.status === "failed" && !busy && (
        <p role="status" className={styles.summaryText}>
          {job.path
            ? `Chưa tạo được bản nháp cho “${formatDraftDocumentLabel(job.path)}” (tài liệu vừa đổi, chưa đủ dữ liệu đối chiếu hoặc tác vụ hết thời gian). Chọn tài liệu khác hoặc bấm Tạo lại bản nháp.`
            : "Chưa tạo được bản nháp (chưa đủ dữ liệu đối chiếu hoặc tác vụ hết thời gian). Chọn tài liệu khác rồi thử lại."}
        </p>
      )}
      {error && <p role="alert" className={styles.summaryText}>{error}</p>}
      {answer && (
        <>
          {job?.path && (
            <p className={styles.summaryText} title={job.path}>
              Tài liệu đối chiếu: {formatDraftDocumentLabel(job.path)}
            </p>
          )}
          {!answer.claims.length && <p className={styles.summaryText}>Chưa đủ căn cứ từ cuộc họp và tài liệu để soạn bản nháp.</p>}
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
                      {item.kind === "transcript" ? "Transcript" : "Tài liệu"} {sourceIndex + 1}
                    </button>
                  );
                })}
              </li>
            ))}
          </ul>
          {source && (
            <blockquote className={styles.draftSource}>
              <strong>{source.kind === "document" ? (source.path ? formatDraftDocumentLabel(source.path) : "Tài liệu") : source.speaker_name || "Transcript cuộc họp"}</strong>
              <p>{source.quote}</p>
            </blockquote>
          )}
        </>
      )}
    </section>
  );
}
