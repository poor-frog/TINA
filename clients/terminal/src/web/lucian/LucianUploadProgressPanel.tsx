"use client";
// Lucian UX/UI Prompt #075 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#075
import { useEffect, useRef, useState } from "react";
import "./lucian-075.css";

export interface UploadTaskItem {
  id: string;
  file: File;
  name: string;
  size: number;
  workspaceName: string;
  workspaceId: string;
  slug?: string;
  progress: number;
  status: "uploading" | "ok" | "bad";
  error?: string;
}

export interface LucianUploadProgressPanelProps {
  items: ReadonlyArray<UploadTaskItem>;
  onRetry: (id: string) => void;
  onDismiss: () => void;
  onHoverChange?: (active: boolean) => void;
  testId?: string;
}

const EXT_COLORS: Record<string, string> = {
  pdf: "linear-gradient(140deg,#FF6B8B,#E5484D)",
  png: "linear-gradient(140deg,#60A5FA,#2563EB)",
  jpg: "linear-gradient(140deg,#34D399,#059669)",
  jpeg: "linear-gradient(140deg,#34D399,#059669)",
  md: "linear-gradient(140deg,#38BDF8,#0284C7)",
  txt: "linear-gradient(140deg,#94A3B8,#475569)",
  csv: "linear-gradient(140deg,#4ADE80,#16A34A)",
  docx: "linear-gradient(140deg,#818CF8,#4F46E5)",
  zip: "linear-gradient(140deg,#FFB547,#EA580C)",
};

function formatFileSize(bytes: number): string {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function extMeta(name: string): { label: string; color: string } {
  const raw = (name.split(".").pop() || "").toLowerCase();
  const label = raw ? raw.slice(0, 4).toUpperCase() : "FILE";
  const color = EXT_COLORS[raw] ?? "linear-gradient(140deg,#64748B,#334155)";
  return { label, color };
}

export function LucianUploadProgressPanel({
  items,
  onRetry,
  onDismiss,
  onHoverChange,
  testId = "lucian-upload-progress",
}: LucianUploadProgressPanelProps) {
  const [folded, setFolded] = useState(false);
  const prevIdsRef = useRef<Set<string>>(new Set());
  const prevBadCountRef = useRef(0);

  const activeItems = items.filter((item) => item.status === "uploading");
  const activeCount = activeItems.length;
  const okCount = items.filter((item) => item.status === "ok").length;
  const badCount = items.filter((item) => item.status === "bad").length;

  // Automatically unfold when a new upload batch starts or a new file fails
  useEffect(() => {
    const prevIds = prevIdsRef.current;
    const hasNewTask = items.some((item) => !prevIds.has(item.id));
    if (hasNewTask || badCount > prevBadCountRef.current) {
      setFolded(false);
    }
    prevIdsRef.current = new Set(items.map((item) => item.id));
    prevBadCountRef.current = badCount;
  }, [badCount, items]);

  if (items.length === 0) return null;

  const allDone = okCount === items.length;
  const hasFailuresOnly = activeCount === 0 && badCount > 0;

  const totalWeight = items.reduce((sum, item) => sum + Math.max(1, item.size), 0);
  const doneWeight = items.reduce(
    (sum, item) => sum + Math.max(1, item.size) * (item.status === "ok" ? 1 : item.progress),
    0,
  );
  const overall = totalWeight > 0 ? Math.min(1, Math.max(0, doneWeight / totalWeight)) : 0;
  const totalSize = items.reduce((sum, item) => sum + item.size, 0);

  const activeWsNames = Array.from(new Set(activeItems.map((item) => item.workspaceName)));
  const activeWsLabel =
    activeWsNames.length > 1
      ? `${activeWsNames.length} spaces`
      : activeWsNames[0] ?? items[0]?.workspaceName ?? "Knowledge";

  let headline = `Uploaded ${okCount} ${okCount === 1 ? "file" : "files"}`;
  let subline = `Total ${formatFileSize(totalSize)}`;
  if (activeCount > 0) {
    headline = `Uploading ${activeCount} ${activeCount === 1 ? "file" : "files"}`;
    subline = `${Math.round(overall * 100)}% · ${activeWsLabel}`;
  } else if (badCount > 0) {
    headline = `${badCount} ${badCount === 1 ? "file" : "files"} failed`;
    subline = okCount > 0 ? `${okCount} uploaded · press retry on failed items` : "Press retry to upload again";
  }

  return (
    <aside
      className={[
        "ux",
        "u075-dock",
        allDone && "is-done",
        hasFailuresOnly && "is-fail",
        folded && "is-fold",
      ]
        .filter(Boolean)
        .join(" ")}
      aria-label="Uploads"
      data-testid={testId}
      onMouseEnter={() => onHoverChange?.(true)}
      onMouseLeave={() => onHoverChange?.(false)}
      onFocus={() => onHoverChange?.(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          onHoverChange?.(false);
        }
      }}
    >
      <section className="u075-pan">
        <div className="u075-hd-row">
          <button
            type="button"
            className="u075-hd"
            aria-expanded={!folded}
            title={folded ? "Expand upload details" : "Collapse upload details"}
            onClick={() => setFolded((v) => !v)}
          >
            <span
              className="u075-ring"
              aria-hidden="true"
              style={{ "--p": overall.toFixed(3) } as React.CSSProperties}
            >
              <svg viewBox="0 0 38 38">
                <circle className="t" cx="19" cy="19" r="16" />
                <circle className="p" cx="19" cy="19" r="16" pathLength={100} />
              </svg>
              <i>
                <svg viewBox="0 0 18 18">
                  <path d="M4 9.4l3.2 3.2L14 5.6" />
                </svg>
              </i>
            </span>
            <span className="u075-ht" aria-live="polite">
              <b>{headline}</b>
              <small>{subline}</small>
            </span>
            <svg className="u075-chev" viewBox="0 0 18 18" aria-hidden="true">
              <path d="M5 7l4 4 4-4" />
            </svg>
          </button>

          {activeCount === 0 && (
            <button
              type="button"
              className="u075-close"
              aria-label="Dismiss upload panel"
              onClick={onDismiss}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </button>
          )}
        </div>

        <div className="u075-body" aria-hidden={folded || undefined} inert={folded || undefined}>
          <ul>
            {items.map((item) => {
              const ext = extMeta(item.name);
              const pct = Math.round((item.status === "ok" ? 1 : item.progress) * 100);
              return (
                <li
                  key={item.id}
                  className={["u075-f", item.status === "ok" && "ok", item.status === "bad" && "bad"]
                    .filter(Boolean)
                    .join(" ")}
                >
                  <span
                    className="u075-ic"
                    style={{ "--c": ext.color } as React.CSSProperties}
                    aria-hidden="true"
                  >
                    {ext.label}
                  </span>
                  <span className="u075-fx">
                    <b>
                      <span title={item.name}>{item.name}</span>
                      <small>
                        {item.status === "bad"
                          ? "Failed"
                          : item.status === "ok"
                            ? formatFileSize(item.size)
                            : `${pct}%`}
                      </small>
                    </b>
                    {item.status === "bad" && item.error && (
                      <span className="u075-err" title={item.error}>
                        {item.error}
                      </span>
                    )}
                    <span
                      className="u075-bar"
                      role="progressbar"
                      aria-label={`${item.name} progress`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={pct}
                      style={{ "--p": (item.status === "ok" ? 1 : item.progress).toFixed(3) } as React.CSSProperties}
                    >
                      <i />
                    </span>
                  </span>
                  <span className="u075-st">
                    {item.status === "bad" ? (
                      <button
                        type="button"
                        className="u075-retry"
                        aria-label={`Retry ${item.name}`}
                        title={`Retry ${item.name}`}
                        onClick={() => onRetry(item.id)}
                      >
                        <svg viewBox="0 0 16 16" fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v2.5h-2.5" />
                        </svg>
                      </button>
                    ) : item.status === "uploading" ? (
                      <span className="u075-spin" aria-hidden="true" />
                    ) : (
                      <svg viewBox="0 0 18 18" aria-hidden="true">
                        <path d="M4 9.4l3.2 3.2L14 5.6" />
                      </svg>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      </section>
    </aside>
  );
}
