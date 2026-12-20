"use client";
/** Routines — a center Operations Register table (created in Chat via /routine). The left "Routines" item
 *  opens the table and shows a compact list. Mutations use the existing routines API and source preconditions. */
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { useService } from "../platform";
import { LayoutServiceId, type TabDescriptor } from "../workbench/layout";
import { registerList, registerTab } from "../contributions";
import { meetingsOnly } from "../app/mode";
import { Icon } from "../ui-kit";
import { usePreviewPinTab } from "./previewPinTab";
import nativeStyles from "./routines.module.css";
import webStyles from "./routinesWeb.module.css";
// Data-access lives in its own SoC module (scoped to the authed user — no client subject, P20),
// proven in isolation by routinesApi.test.ts.
import {
  ROUTINES_CHANGED_EVENT,
  listRoutines,
  deleteRoutine,
  setRoutineEnabled,
  saveRoutine,
  type Routine,
} from "./routinesApi";
import { presentError } from "./apiClient";

const BOARD: TabDescriptor = { id: "board:routines", title: "Routines", kind: "routines", params: {}, context: null };

function RoutinesBoardNav() {
  const nav = usePreviewPinTab<HTMLButtonElement>(BOARD);
  return (
    <button onClick={nav.onClick} onDoubleClick={nav.onDoubleClick} style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "8px 9px", borderRadius: 7, border: "1px solid var(--line2)", background: "var(--panel)", color: "var(--t1)", fontSize: 13, cursor: "pointer", marginBottom: 8 }}>
      <Icon name="zap" size={14} />Routines board
    </button>
  );
}

function RoutineNavRow({ routine }: { routine: Routine }) {
  const nav = usePreviewPinTab<HTMLDivElement>(BOARD);
  return (
    <div onClick={nav.onClick} onDoubleClick={nav.onDoubleClick} style={{ padding: "6px 9px", borderRadius: 6, cursor: "pointer", fontSize: 12.5, color: "var(--t2)" }}>{routine.name}</div>
  );
}

// ── center BOARD (kind "routines") ────────────────────────────────────────────────
type StatusFilter = "all" | "enabled" | "disabled";

export function RoutinesBoard({ web }: {
  web?: {
    onCreate: () => void;
    loading: ReactNode;
    beforeTable?: ReactNode;
    refreshVersion?: number;
    onMutated?: () => void;
    renderFilters: (
      value: StatusFilter, onChange: (value: StatusFilter) => void, counts?: Record<StatusFilter, number>,
    ) => ReactNode;
  };
} = {}) {
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [draft, setDraft] = useState<Routine | null>(null);
  const [deleteCandidate, setDeleteCandidate] = useState<Routine | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);
  const [busy, setBusy] = useState(false);
  const mutationLock = useRef(false);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  useEffect(() => {
    if (draft || busy || deleteCandidate) return;
    let alive = true;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const rows = await listRoutines();
        if (alive) {
          setRoutines(rows);
          setLoaded(true);
          setLoadError(null);
        }
      } catch (e) {
        if (alive) setLoadError(presentError(e).headline);
      } finally {
        pending = false;
        if (alive) setLoading(false);
      }
    };
    refresh();
    const timer = window.setInterval(refresh, 15000);
    window.addEventListener('focus', refresh);
    window.addEventListener(ROUTINES_CHANGED_EVENT, refresh);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener(ROUTINES_CHANGED_EVENT, refresh);
    };
  }, [draft, busy, deleteCandidate, refreshVersion, web?.refreshVersion]);
  async function mutate(action: () => Promise<void>, closeDraft = false) {
    if (mutationLock.current) return;
    mutationLock.current = true;
    setBusy(true);
    setMutationError(null);
    try {
      await action();
      if (closeDraft) setDraft(null);
      setDeleteCandidate(null);
      try {
        setRoutines(await listRoutines());
        setLoadError(null);
      } catch (e) {
        setLoadError(presentError(e).headline);
      }
      web?.onMutated?.();
    } catch (e) {
      setMutationError(presentError(e).headline);
    } finally {
      mutationLock.current = false;
      setBusy(false);
    }
  }
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const isWeb = Boolean(web);
  const styles = isWeb ? webStyles : nativeStyles;
  useEffect(() => {
    if (!isWeb) return;
    const sync = () => {
      const status = new URLSearchParams(window.location.search).get("routineStatus");
      setStatusFilter(status === "enabled" || status === "disabled" ? status : "all");
    };
    sync();
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, [isWeb]);
  const changeFilter = (filter: StatusFilter) => {
    setStatusFilter(filter);
    if (!isWeb) return;
    const url = new URL(window.location.href);
    if (filter === "all") url.searchParams.delete("routineStatus");
    else url.searchParams.set("routineStatus", filter);
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
  };
  const enabledCount = routines.filter((routine) => routine.enabled).length;
  const error = mutationError ?? loadError;
  const nextRun = (r: Routine) => {
    if (!r.enabled) return "Paused";
    if (!r.next_run) return "Not scheduled";
    try { return new Date(r.next_run * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: r.timezone || "UTC", timeZoneName: "short" }); }
    catch { return "Invalid time zone"; }
  };
  const visibleRoutines = routines.filter((r) => {
    const matchesStatus = statusFilter === "all" || (statusFilter === "enabled" ? r.enabled : !r.enabled);
    const haystack = [r.name, r.plan_summary, r.prompt, r.cron, r.timezone, r.workspace_label].filter(Boolean).join(" ").toLowerCase();
    return (matchesStatus && haystack.includes(query.trim().toLowerCase())) || draft?.id === r.id || deleteCandidate?.id === r.id;
  });
  const draftForm = (r: Routine) => <form className={styles.editForm} onSubmit={e => { e.preventDefault(); void mutate(() => saveRoutine(r), true); }}>
    <label className={styles.field}>Display name<input aria-label="Display name" autoFocus={isWeb} disabled={busy} maxLength={120} value={r.name} onChange={e => setDraft({ ...r, name: e.target.value })} /></label>
    <label className={styles.field}>Cron schedule<input aria-label="Cron schedule" disabled={busy} value={r.cron} onChange={e => setDraft({ ...r, cron: e.target.value })} /></label>
    <label className={styles.field}>IANA time zone<input aria-label="IANA time zone" disabled={busy} value={r.timezone || "UTC"} placeholder="Asia/Ho_Chi_Minh" onChange={e => setDraft({ ...r, timezone: e.target.value })} /></label>
    <label className={`${styles.field} ${styles.fullField}`}>Task instructions<textarea aria-label="Task instructions" rows={4} disabled={busy} maxLength={50000} value={r.prompt || ""} onChange={e => setDraft({ ...r, prompt: e.target.value })} /></label>
    <p className={styles.formNote}>The display name can change; the routine ID and source file stay the same.</p>
    <div className={styles.formActions}><button className={styles.primaryButton} disabled={busy || !r.name.trim() || !r.prompt?.trim()}>{busy ? "Saving…" : "Save"}</button><button type="button" className={styles.secondaryButton} disabled={busy} onClick={() => { setDraft(null); setMutationError(null); }}>Cancel</button></div>
  </form>;

  const BoardElement = isWeb ? "section" : "main";
  return (
    <BoardElement className={`${styles.page} ${isWeb ? webStyles.screen : ""}`} aria-label="Routines">
      <div className={styles.content}>
        {!isWeb && <div className={styles.eyebrow}>AUTOMATIONS / ROUTINES</div>}
        <header className={styles.heading}>
          <div>
            <h1>Routines</h1>
            <p>{isWeb
              ? "Manage when scheduled agents run in your workspace."
              : <>Create scheduled agents in Chat with <code>/routine</code>. Times follow each routine’s listed time zone.</>}</p>
          </div>
          {web ? (
            <button type="button" className="tina-web-btn-primary" onClick={web.onCreate}>
              <Icon name="plus" size={16} />New routine
            </button>
          ) : <span className={styles.total}>{routines.length} {routines.length === 1 ? "routine" : "routines"}</span>}
        </header>

        {web?.beforeTable}

        <div className={styles.toolbar}>
          {web?.renderFilters(statusFilter, changeFilter, loaded ? {
            all: routines.length, enabled: enabledCount, disabled: routines.length - enabledCount,
          } : undefined)}
          <label className={styles.search}>
            {isWeb ? <Icon name="search" size={16} /> : <span aria-hidden="true">⌕</span>}
            <input aria-label="Search routines" type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search routines…" />
          </label>
          {!isWeb && (
            <div className={styles.filters} aria-label="Filter routines">
              {(["all", "enabled", "disabled"] as const).map((filter) => (
                <button key={filter} type="button" aria-pressed={statusFilter === filter}
                  className={statusFilter === filter ? styles.selectedFilter : ""} onClick={() => changeFilter(filter)}>
                  {filter === "all" ? "All" : filter === "enabled" ? "Enabled" : "Disabled"}
                </button>
              ))}
            </div>
          )}
        </div>

        {error && (
          <div className={styles.error} role="alert">
            <span>{error}{mutationError && draft ? " Your draft is preserved. Cancel and reopen to load the latest version." : ""}</span>
            {loadError && !draft && !deleteCandidate && (
              <button type="button" className={styles.secondaryButton} disabled={loading || busy} onClick={() => {
                setLoading(true);
                setRefreshVersion((version) => version + 1);
              }}>Reload routines</button>
            )}
          </div>
        )}

        <div className={styles.tableWrap} aria-busy={loading || busy}>
          <table className={styles.table} role="table" aria-label="Scheduled routines">
            <thead><tr role="row">
              <th scope="col">Routine</th><th scope="col">Schedule</th><th scope="col">Time zone</th><th scope="col">Workspace</th>
              <th scope="col">Next run</th><th scope="col">Status</th><th scope="col">Actions</th>
            </tr></thead>
            <tbody>
              {!loaded && loading ? (
                <tr><td colSpan={7}>{web?.loading ?? <div className={styles.empty} role="status">Loading routines…</div>}</td></tr>
              ) : !visibleRoutines.length ? (
                <tr><td colSpan={7}>
                  <div className={styles.empty}>
                    <strong>{!loaded && loadError ? "Routines unavailable" : routines.length ? "No routines match your filters" : "No routines yet"}</strong>
                    {loaded && (routines.length ? (
                      isWeb ? (
                        <button type="button" className={styles.secondaryButton} onClick={() => { setQuery(""); changeFilter("all"); }}>
                          Clear filters
                        </button>
                      ) : <span>Try another search or status filter.</span>
                    ) : (
                      <span>{isWeb ? "Select New routine or use " : "Use "}<code>/routine</code> in Chat to schedule your first one.</span>
                    ))}
                  </div>
                </td></tr>
              ) : visibleRoutines.map((r) => (
                <Fragment key={r.id}>
                  <tr className={styles.dataRow} role="row">
                    <td role="cell"><div className={styles.routineName}>
                      <span className={styles.routineMark}><Icon name="zap" size={16} /></span>
                      <span className={styles.routineCopy}>
                        <strong>{r.name}</strong>
                        <small title={r.plan_summary || r.prompt || ""}>{r.plan_summary || r.prompt || "No task summary available"}</small>
                      </span>
                    </div></td>
                    <td role="cell" data-label="Schedule"><code className={styles.cron}>{r.cron}</code></td>
                    <td role="cell" data-label="Time zone"><span className={styles.timezone}>{r.timezone || "UTC"}</span>
                      {!isWeb && <small className={styles.cellHint}>Local time</small>}
                    </td>
                    <td role="cell" data-label="Workspace"><span className={styles.workspace}>{r.workspace_label || "Legacy API"}</span></td>
                    <td role="cell" data-label="Next run"><span className={styles.nextRun}>{nextRun(r)}</span>
                      {!isWeb && r.enabled && !!r.next_run && <small className={styles.cellHint}>{r.timezone || "UTC"}</small>}
                    </td>
                    <td role="cell"><button type="button" role="switch" aria-label={`${r.enabled ? "Disable" : "Enable"} ${r.name}`} aria-checked={r.enabled}
                      className={`${styles.statusSwitch} ${r.enabled ? styles.isEnabled : ""}`}
                      disabled={busy || !!draft || !!deleteCandidate || !r.editable}
                      onClick={() => void mutate(() => setRoutineEnabled(r.id, !r.enabled, r.expected_sha256))}>
                      {!isWeb && <span className={styles.statusDot} />}{r.enabled ? "Enabled" : "Disabled"}
                    </button></td>
                    <td role="cell"><div className={styles.actions}>
                      <button type="button" aria-label={`Edit ${r.name}`} disabled={busy || !!draft || !!deleteCandidate || !r.editable}
                        onClick={() => { setMutationError(null); setDraft({ ...r, timezone: r.timezone || "UTC", prompt: r.prompt || "" }); }}>
                        Edit
                      </button>
                      <button type="button" aria-label={`Delete ${r.name}`} disabled={busy || !!draft || !!deleteCandidate}
                        onClick={(event) => {
                          if (!isWeb) {
                            void mutate(() => deleteRoutine(r.id, r.expected_sha256));
                            return;
                          }
                          deleteTrigger.current = event.currentTarget;
                          setMutationError(null);
                          setDeleteCandidate(r);
                        }}>
                        Delete
                      </button>
                    </div></td>
                  </tr>
                  {!r.editable && <tr className={styles.legacyRow}><td colSpan={7}>Legacy routine: it can be deleted here, but editing and persistent enable/disable require a routine created with <code>/routine</code>.</td></tr>}
                  {draft?.id === r.id && <tr className={styles.draftRow}><td colSpan={7}>{draftForm(draft)}</td></tr>}
                  {deleteCandidate?.id === r.id && (
                    <tr className={styles.draftRow}><td colSpan={7}>
                      <div className={webStyles.confirm} role="group" aria-label={`Confirm deletion of ${r.name}`}>
                        <p>Delete <strong>{r.name}</strong> and stop its future runs?</p>
                        <button type="button" className={styles.secondaryButton} autoFocus disabled={busy} onClick={() => {
                          setDeleteCandidate(null);
                          setMutationError(null);
                          window.requestAnimationFrame(() => deleteTrigger.current?.focus());
                        }}>Keep routine</button>
                        <button type="button" className={`${styles.secondaryButton} ${webStyles.deleteConfirm}`} disabled={busy}
                          onClick={() => void mutate(() => deleteRoutine(r.id, r.expected_sha256))}>
                          {busy ? "Deleting…" : "Delete routine"}
                        </button>
                      </div>
                    </td></tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
        <p className={styles.footerNote}>Disabling or deleting prevents future runs. A task already accepted by an agent may still finish.</p>
        {isWeb && <p className={styles.footerNote}>Scheduled times use each routine’s time zone. You can also create routines in Chat with <code>/routine</code>.</p>}
      </div>
    </BoardElement>
  );
}

// ── left launcher (opens the board, shows a compact list) ─────────────────────────
function RoutinesLeft() {
  const layout = useService(LayoutServiceId);
  const [routines, setRoutines] = useState<Routine[]>([]);
  useEffect(() => {
    layout.openTab(BOARD);
    let alive = true;
    const load = () => {
      void listRoutines()
        .then((rows) => { if (alive) setRoutines(rows); })
        .catch(() => {/* the board view surfaces the error loudly */});
    };
    load();
    window.addEventListener(ROUTINES_CHANGED_EVENT, load);
    return () => {
      alive = false;
      window.removeEventListener(ROUTINES_CHANGED_EVENT, load);
    };
  }, [layout]);
  return (
    <div style={{ padding: "8px" }}>
      <RoutinesBoardNav />
      <div style={{ fontSize: 11, color: "var(--t3)", textTransform: "uppercase", letterSpacing: ".04em", padding: "6px 4px 4px" }}>Scheduled agents</div>
      {routines.map((r) => <RoutineNavRow key={r.id} routine={r} />)}
      {routines.length === 0 && <div style={{ padding: "8px 4px", color: "var(--t3)", fontSize: 12 }}>No routines yet. Create one with <code style={{ fontFamily: "var(--mono)", color: "var(--accent)" }}>/routine</code> in Chat.</div>}
    </div>
  );
}

// Agent surface — absent in meetings-only mode (NEXT_PUBLIC_TERMINAL_MODE=meetings).
if (!meetingsOnly()) {
  registerTab("routines", () => <RoutinesBoard />);
  registerList({ id: "routines", label: "Routines", icon: "zap", order: 40, component: RoutinesLeft });
}
