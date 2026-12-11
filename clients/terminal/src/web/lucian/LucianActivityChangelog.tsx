"use client";
// Lucian UX/UI Prompt #271 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#271
import { useMemo, useRef, useState, type ReactNode } from "react";
import "./lucian-271.css";

export type ActivityActorBucket = "all" | "you" | "system" | "member";

export interface ActivityCommitEntry {
  sha: string;
  msg: string;
  when: string;
  kind?: "you" | "system" | "member" | string;
  author?: string | null;
  files?: string[];
}

export interface LucianActivityChangelogProps {
  commits: ReadonlyArray<ActivityCommitEntry>;
  expandedSha: string | null;
  devView: boolean;
  onToggleCommit: (sha: string) => void;
  renderExpandedBody: (commit: ActivityCommitEntry) => ReactNode;
  emptySlot?: ReactNode;
  testId?: string;
}

const FILTER_OPTIONS: ReadonlyArray<{ id: ActivityActorBucket; label: string }> = [
  { id: "all", label: "All" },
  { id: "you", label: "You" },
  { id: "system", label: "Tina AI" },
  { id: "member", label: "Team" },
];

function bucketOf(commit: ActivityCommitEntry): Exclude<ActivityActorBucket, "all"> {
  if (commit.kind === "member") return "member";
  if (commit.kind === "system") return "system";
  return "you";
}

function actorLabel(commit: ActivityCommitEntry): string {
  if (commit.kind === "member") return commit.author || "Teammate";
  if (commit.kind === "system") return "Tina";
  return "You";
}

export function LucianActivityChangelog({
  commits,
  expandedSha,
  devView,
  onToggleCommit,
  renderExpandedBody,
  emptySlot,
  testId = "lucian-activity-changelog",
}: LucianActivityChangelogProps) {
  const [filter, setFilter] = useState<ActivityActorBucket>("all");
  const chipRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const counts = useMemo(() => {
    let you = 0;
    let system = 0;
    let member = 0;
    for (const c of commits) {
      const b = bucketOf(c);
      if (b === "you") you += 1;
      else if (b === "system") system += 1;
      else member += 1;
    }
    return { all: commits.length, you, system, member };
  }, [commits]);

  const activeIdx = FILTER_OPTIONS.findIndex((o) => o.id === filter);
  const visibleCount = counts[filter];

  let lastVisibleIdx = -1;
  for (let i = commits.length - 1; i >= 0; i -= 1) {
    if (filter === "all" || bucketOf(commits[i]) === filter) {
      lastVisibleIdx = i;
      break;
    }
  }

  return (
    <div className="ux u271-wrap" data-testid={testId}>
      {commits.length > 0 && (
        <div className="u271-cs" role="radiogroup" aria-label="Filter activity by author">
          <span
            className="u271-pl"
            aria-hidden="true"
            style={{ transform: `translateX(calc(${activeIdx * 100}% + ${activeIdx * 4}px))` }}
          />
          {FILTER_OPTIONS.map((opt, idx) => {
            const selected = opt.id === filter;
            return (
              <button
                key={opt.id}
                ref={(el) => {
                  chipRefs.current[idx] = el;
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                className={["u271-ch", selected && "is-on"].filter(Boolean).join(" ")}
                onClick={() => setFilter(opt.id)}
                onKeyDown={(e) => {
                  const delta = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
                  if (!delta) return;
                  e.preventDefault();
                  const nextIdx = (idx + delta + FILTER_OPTIONS.length) % FILTER_OPTIONS.length;
                  setFilter(FILTER_OPTIONS[nextIdx].id);
                  chipRefs.current[nextIdx]?.focus({ preventScroll: true });
                }}
              >
                <span>{opt.label}</span>
                <i>{counts[opt.id]}</i>
              </button>
            );
          })}
        </div>
      )}

      {commits.length === 0 ? (
        emptySlot ?? <p className="u271-empty">No saved updates yet in this space.</p>
      ) : (
        <>
          <div className="u271-tl" data-single={visibleCount <= 1 ? "true" : undefined}>
            {commits.map((commit, idx) => {
              const bucket = bucketOf(commit);
              const off = filter !== "all" && bucket !== filter;
              const open = expandedSha === commit.sha;
              const isLastVisible = idx === lastVisibleIdx;
              return (
                <div
                  key={commit.sha}
                  className={["u271-en", off && "is-off", isLastVisible && "is-last-vis"].filter(Boolean).join(" ")}
                  aria-hidden={off || undefined}
                  inert={off || undefined}
                >
                  <div>
                    <div className="u271-in" data-actor={bucket}>
                      <span
                        className={["u271-dt", idx === 0 && "is-new"].filter(Boolean).join(" ")}
                        aria-hidden="true"
                      />
                      <div className="u271-card">
                        <button
                          type="button"
                          className="u271-btn"
                          aria-expanded={open}
                          tabIndex={off ? -1 : 0}
                          onClick={() => onToggleCommit(commit.sha)}
                        >
                          <div className="u271-mt">
                            <span className="u271-tg">{actorLabel(commit)}</span>
                            {devView && <span className="u271-sha">{commit.sha.slice(0, 7)}</span>}
                            <time className="u271-when">{commit.when}</time>
                            {idx === 0 && <span className="u271-nw">Latest</span>}
                          </div>
                          <span className="u271-msg">{commit.msg}</span>
                        </button>
                        {open && <div className="u271-body">{renderExpandedBody(commit)}</div>}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          {visibleCount === 0 && (
            <p className="u271-empty" role="status">
              No updates from {FILTER_OPTIONS[activeIdx]?.label} yet.
            </p>
          )}
        </>
      )}
    </div>
  );
}
