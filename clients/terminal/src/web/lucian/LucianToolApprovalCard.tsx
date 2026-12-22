"use client";
// Lucian UX/UI Prompt #455 upgraded with Beautiful UI Approval Card (#04), Expired Approval (#05),
// and Fine-tune Card (#22) inline parameter inspector for tool-approval.v2 Transform & Resume.
import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  ClockAlert,
  Lock,
  Play,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Wrench,
} from "lucide-react";
import { normalizeUiToolName } from "../../surfaces/chatMeta";
import type { ToolApprovalDecision, ToolApprovalParameter, ToolApprovalState } from "../../workbench/toolApproval";
import "./lucian-455.css";

type ApprovalRiskLevel = "destructive" | "write" | "external";

type FieldKind = "string" | "number" | "boolean" | "json";

type EditableField = {
  key: string;
  label: string;
  kind: FieldKind;
  locked: boolean;
  initialRaw: unknown;
  initialDraft: string;
};

const WRITE_TOOL_RE =
  /^(?:create|update|patch|move|sync|send|post|put|write|edit|run|exec|bash|schedule|archive|publish|commit)/i;
const DESTRUCTIVE_TOOL_RE = /(?:delete|remove|drop|purge|destroy|wipe|revoke)/i;

function classifyApprovalRisk(tool: string): { level: ApprovalRiskLevel; label: string } {
  const norm = normalizeUiToolName(tool);
  if (norm === "delete_wiki" || DESTRUCTIVE_TOOL_RE.test(norm)) {
    return { level: "destructive", label: "Destructive" };
  }
  if (WRITE_TOOL_RE.test(norm)) {
    return { level: "write", label: "Write action" };
  }
  return { level: "external", label: "External tool" };
}

function mapState(status: ToolApprovalState["status"]): "ask" | "run" | "ok" | "no" | "expired" {
  if (status === "pending") return "ask";
  if (status === "submitting") return "run";
  if (status === "approved" || status === "transformed" || status === "resumed") return "ok";
  if (status === "expired") return "expired";
  return "no";
}

function statusText(status: ToolApprovalState["status"], reason?: string): string {
  switch (status) {
    case "submitting":
      return "Sending decision…";
    case "approved":
      return "Approved for this call";
    case "transformed":
      return reason ? `Approved with edits · ${reason}` : "Approved with edits";
    case "resumed":
      return "Checkpoint resumed";
    case "denied":
      return reason ? `Denied · ${reason}` : "Denied";
    case "expired":
      return "Approval expired; the tool was not called";
    case "cancelled":
      return "Approval cancelled";
    default:
      return "";
  }
}

function remainingSeconds(expiresAt: number | undefined, nowMs: number): number | null {
  if (!expiresAt || !Number.isFinite(expiresAt) || expiresAt <= 0) return null;
  const targetMs = expiresAt > 1e12 ? expiresAt : expiresAt * 1000;
  const diff = Math.ceil((targetMs - nowMs) / 1000);
  if (diff <= 0 || diff > 3600) return null;
  return diff;
}

function inferField(
  key: string,
  label: string,
  param: ToolApprovalParameter | undefined,
  rawArgs: Record<string, unknown> | undefined,
): EditableField {
  const hasRaw = Boolean(rawArgs && Object.prototype.hasOwnProperty.call(rawArgs, key));
  const rawVal = hasRaw ? rawArgs![key] : param?.value;
  const locked = Boolean(
    param?.redacted ||
      param?.editable === false ||
      param?.value === "[redacted]" ||
      rawVal === "[redacted]",
  );
  if (locked) {
    return { key, label, kind: "string", locked: true, initialRaw: "[redacted]", initialDraft: "[redacted]" };
  }
  if (typeof rawVal === "boolean") {
    return { key, label, kind: "boolean", locked: false, initialRaw: rawVal, initialDraft: rawVal ? "true" : "false" };
  }
  if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
    return { key, label, kind: "number", locked: false, initialRaw: rawVal, initialDraft: String(rawVal) };
  }
  if (rawVal !== null && typeof rawVal === "object") {
    return {
      key,
      label,
      kind: "json",
      locked: false,
      initialRaw: rawVal,
      initialDraft: JSON.stringify(rawVal, null, 2),
    };
  }
  const strVal = typeof rawVal === "string" ? rawVal : String(rawVal ?? "");
  return { key, label, kind: "string", locked: false, initialRaw: strVal, initialDraft: strVal };
}

function buildEditableFields(approval: ToolApprovalState): EditableField[] {
  const rawArgs = approval.editable_arguments;
  const byName = new Map<string, ToolApprovalParameter>();
  for (const param of approval.parameters) byName.set(param.name, param);

  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const param of approval.parameters) {
    if (!seen.has(param.name)) {
      seen.add(param.name);
      orderedKeys.push(param.name);
    }
  }
  if (rawArgs) {
    for (const key of Object.keys(rawArgs)) {
      if (!seen.has(key)) {
        seen.add(key);
        orderedKeys.push(key);
      }
    }
  }
  return orderedKeys.map((key) => {
    const param = byName.get(key);
    return inferField(key, param?.display_name ?? key, param, rawArgs);
  });
}

function serializeForCompare(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function LucianToolApprovalCard({
  approval,
  onDecision,
  onRetry,
  retryDisabled = false,
  keyboardShortcuts = true,
}: {
  approval: ToolApprovalState;
  onDecision: (approvalId: string, decision: ToolApprovalDecision) => void;
  onRetry?: () => void;
  retryDisabled?: boolean;
  keyboardShortcuts?: boolean;
}) {
  const dataState = mapState(approval.status);
  const isPending = dataState === "ask";
  const isExpired = dataState === "expired";
  const canResume = Boolean(
    approval.resumable &&
      approval.interrupt_id &&
      (approval.status === "expired" || approval.status === "cancelled"),
  );
  const risk = classifyApprovalRisk(approval.tool);
  const isDestructive = risk.level === "destructive";
  const normTool = normalizeUiToolName(approval.tool);
  const toolSlug = `${approval.server}/${approval.tool}`;
  const lineStatus = statusText(approval.status, approval.reason);

  const fields = useMemo(() => buildEditableFields(approval), [approval]);
  const canEdit = Boolean(
    approval.version === 2 && approval.editable_arguments && fields.some((f) => !f.locked),
  );

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [countdownPaused, setCountdownPaused] = useState(false);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [editReason, setEditReason] = useState("");
  const [editError, setEditError] = useState<string | null>(null);

  useEffect(() => {
    setNowMs(Date.now());
  }, [approval.expires_at]);

  useEffect(() => {
    if (!isPending && approval.status !== "submitting") {
      setEditing(false);
      setEditError(null);
    }
  }, [isPending, approval.status]);

  useEffect(() => {
    if (!isPending || !approval.expires_at || countdownPaused || editing) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isPending, approval.expires_at, countdownPaused, editing]);

  useEffect(() => {
    if (!isPending || editing || !keyboardShortcuts || typeof document === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      if (e.key !== "Enter" && e.key !== "Escape") return;

      // Only handle global shortcuts when this is the sole pending approval card in the DOM.
      const pendingCards = document.querySelectorAll('[data-testid="lucian-tool-approval"] section[data-s="ask"]');
      if (pendingCards.length !== 1) return;

      const active = document.activeElement as HTMLElement | null;
      if (active) {
        const tag = active.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          tag === "BUTTON" ||
          tag === "A" ||
          active.isContentEditable ||
          Boolean(active.closest('[role="dialog"], [role="menu"], [role="listbox"]'))
        ) {
          return;
        }
      }

      if (e.key === "Enter") {
        e.preventDefault();
        onDecision(approval.approval_id, "approve");
      } else if (e.key === "Escape") {
        e.preventDefault();
        onDecision(approval.approval_id, "deny");
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [approval.approval_id, editing, isPending, keyboardShortcuts, onDecision]);

  const openEditor = () => {
    const initial: Record<string, string> = {};
    for (const f of fields) {
      if (!f.locked) initial[f.key] = f.initialDraft;
    }
    setDrafts(initial);
    setEditReason("");
    setEditError(null);
    setEditing(true);
  };

  const closeEditor = () => {
    setEditing(false);
    setEditError(null);
  };

  const submitTransform = () => {
    const patch: Record<string, unknown> = {};
    for (const f of fields) {
      if (f.locked) continue;
      const rawDraft = drafts[f.key] ?? f.initialDraft;
      let parsed: unknown = rawDraft;
      if (f.kind === "boolean") {
        parsed = rawDraft === "true";
      } else if (f.kind === "number") {
        const num = Number(rawDraft.trim());
        if (!rawDraft.trim() || !Number.isFinite(num)) {
          setEditError(`"${f.label}" must be a valid finite number.`);
          return;
        }
        parsed = num;
      } else if (f.kind === "json") {
        try {
          parsed = JSON.parse(rawDraft);
        } catch {
          setEditError(`"${f.label}" must be valid JSON.`);
          return;
        }
        if (parsed === null || typeof parsed !== "object") {
          setEditError(`"${f.label}" must be a JSON object or array.`);
          return;
        }
      }
      if (serializeForCompare(parsed) !== serializeForCompare(f.initialRaw)) {
        patch[f.key] = parsed;
      }
    }

    if (Object.keys(patch).length === 0) {
      setEditError("No parameter changes to submit.");
      return;
    }
    const cleanReason = editReason.trim().slice(0, 240);
    setEditError(null);
    // Keep editor open while submitting so user drafts survive transient POST failures.
    onDecision(approval.approval_id, {
      decision: "transform",
      argument_patch: patch,
      ...(cleanReason ? { reason: cleanReason } : {}),
    });
  };

  const handleEditorKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeEditor();
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.stopPropagation();
      submitTransform();
    }
  };

  const handleResume = () => {
    if (!approval.interrupt_id) return;
    onDecision(approval.approval_id, {
      decision: "resume",
      interrupt_id: approval.interrupt_id,
    });
  };

  const secsLeft = isPending ? remainingSeconds(approval.expires_at, nowMs) : null;

  return (
    <div className="ux u455" data-testid="lucian-tool-approval">
      <section
        className="u455-c"
        data-s={dataState}
        data-risk={risk.level}
        data-editing={editing ? "true" : undefined}
        data-destructive={isDestructive ? "true" : undefined}
        role="group"
        aria-label={`Approval required: ${approval.title}`}
        onMouseEnter={() => setCountdownPaused(true)}
        onMouseLeave={() => setCountdownPaused(false)}
        onFocusCapture={() => setCountdownPaused(true)}
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setCountdownPaused(false);
          }
        }}
      >
        <div className="u455-full-wrap" aria-hidden={!isPending || undefined}>
          <div className="u455-full-inner">
            <div className="u455-full">
              <div className="u455-hd">
                <span className="u455-tl" aria-hidden="true">
                  {isDestructive ? (
                    <Trash2 size={16} strokeWidth={1.9} />
                  ) : risk.level === "write" ? (
                    <ShieldAlert size={16} strokeWidth={1.9} />
                  ) : (
                    <ShieldCheck size={16} strokeWidth={1.9} />
                  )}
                </span>
                <span className="u455-tt">
                  <span className="u455-tt-row">
                    <b>{approval.title}</b>
                    <span className={`u455-risk u455-risk-${risk.level}`}>{risk.label}</span>
                  </span>
                  <small>{approval.description || "Tina needs your permission to run this action"}</small>
                </span>
              </div>

              {approval.message && !editing && <div className="u455-msg">{approval.message}</div>}

              {!editing && approval.parameters.length > 0 && (
                <dl className="u455-params">
                  {approval.parameters.map((param) => {
                    const isLocked = Boolean(param.redacted || param.editable === false || param.value === "[redacted]");
                    return (
                      <div key={param.name} className="u455-param-row">
                        <dt>
                          {param.display_name}
                          {isLocked && (
                            <span className="u455-lock-pill" aria-label="Protected parameter">
                              <Lock size={9} strokeWidth={2.2} aria-hidden="true" />
                            </span>
                          )}
                        </dt>
                        <dd className={isLocked ? "u455-param-redacted" : undefined}>{param.value}</dd>
                      </div>
                    );
                  })}
                </dl>
              )}

              {editing && (
                <div
                  className="u455-inspector"
                  data-testid="approval-transform-editor"
                  onKeyDown={handleEditorKeyDown}
                >
                  <div className="u455-inspector-hd">
                    <SlidersHorizontal size={12} strokeWidth={2} aria-hidden="true" />
                    <span>Edit parameters before running</span>
                  </div>
                  <div className="u455-inspector-rows">
                    {fields.map((field) => (
                      <div key={field.key} className="u455-field-row" data-locked={field.locked ? "true" : undefined}>
                        <label htmlFor={`u455-f-${approval.approval_id}-${field.key}`} className="u455-field-label">
                          <span>{field.label}</span>
                          {field.locked && (
                            <span className="u455-protected-tag">
                              <Lock size={9} strokeWidth={2.2} aria-hidden="true" />
                              Protected
                            </span>
                          )}
                        </label>
                        {field.locked ? (
                          <input
                            id={`u455-f-${approval.approval_id}-${field.key}`}
                            type="text"
                            className="u455-field-input u455-field-input-locked"
                            value="[redacted]"
                            disabled
                            readOnly
                            aria-readonly="true"
                          />
                        ) : field.kind === "boolean" ? (
                          <select
                            id={`u455-f-${approval.approval_id}-${field.key}`}
                            className="u455-field-input"
                            value={drafts[field.key] ?? field.initialDraft}
                            onChange={(e) => setDrafts((prev) => ({ ...prev, [field.key]: e.target.value }))}
                          >
                            <option value="true">true</option>
                            <option value="false">false</option>
                          </select>
                        ) : field.kind === "json" || (drafts[field.key] ?? field.initialDraft).length > 80 || (drafts[field.key] ?? field.initialDraft).includes("\n") ? (
                          <textarea
                            id={`u455-f-${approval.approval_id}-${field.key}`}
                            className="u455-field-input u455-field-textarea"
                            rows={field.kind === "json" ? 3 : 2}
                            value={drafts[field.key] ?? field.initialDraft}
                            onChange={(e) => setDrafts((prev) => ({ ...prev, [field.key]: e.target.value }))}
                          />
                        ) : (
                          <input
                            id={`u455-f-${approval.approval_id}-${field.key}`}
                            type={field.kind === "number" ? "number" : "text"}
                            step={field.kind === "number" ? "any" : undefined}
                            className="u455-field-input"
                            value={drafts[field.key] ?? field.initialDraft}
                            onChange={(e) => setDrafts((prev) => ({ ...prev, [field.key]: e.target.value }))}
                          />
                        )}
                      </div>
                    ))}
                    <div className="u455-field-row">
                      <label htmlFor={`u455-reason-${approval.approval_id}`} className="u455-field-label">
                        <span>Reason (optional)</span>
                      </label>
                      <input
                        id={`u455-reason-${approval.approval_id}`}
                        type="text"
                        maxLength={240}
                        placeholder="Why are you changing these parameters?"
                        className="u455-field-input"
                        value={editReason}
                        onChange={(e) => setEditReason(e.target.value)}
                      />
                    </div>
                  </div>
                  {editError && (
                    <div role="alert" data-testid="approval-transform-error" className="u455-err">
                      {editError}
                    </div>
                  )}
                </div>
              )}

              <div className="u455-meta">
                <span className="u455-meta-left">
                  <span className="u455-tool-chip" title={toolSlug}>
                    <Wrench size={11} strokeWidth={1.75} aria-hidden="true" />
                    <span>{approval.server}</span>
                    <span className="u455-meta-sep" aria-hidden="true">·</span>
                    <code>{normTool}</code>
                  </span>
                  {approval.resumable && approval.interrupt_id && (
                    <span className="u455-resumable-chip">Resumable</span>
                  )}
                </span>
                {secsLeft !== null && secsLeft <= 180 && (
                  <span
                    className={`u455-timer${secsLeft <= 15 ? " u455-timer-urgent" : ""}`}
                    aria-live="off"
                    data-paused={countdownPaused || editing ? "true" : undefined}
                  >
                    {countdownPaused || editing ? `Paused · ${secsLeft}s` : `Expires in ${secsLeft}s`}
                  </span>
                )}
              </div>

              {approval.error && (
                <div role="alert" className="u455-err">
                  {approval.error}
                </div>
              )}

              {isPending && !editing && (
                <div className="u455-ft">
                  {canEdit && (
                    <button
                      type="button"
                      className="u455-b u455-edit"
                      data-testid="approval-edit-btn"
                      aria-label="Edit parameters"
                      onClick={openEditor}
                    >
                      <SlidersHorizontal size={12} strokeWidth={2} aria-hidden="true" />
                      <span>Edit</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="u455-b u455-no"
                    aria-label="Deny"
                    onClick={() => onDecision(approval.approval_id, "deny")}
                  >
                    <span>Deny</span>
                    <kbd className="u455-kbd" aria-hidden="true">Esc</kbd>
                  </button>
                  <button
                    type="button"
                    className="u455-b u455-ok"
                    aria-label="Approve once"
                    onClick={() => onDecision(approval.approval_id, "approve")}
                  >
                    <span>Approve once</span>
                    <kbd className="u455-kbd u455-kbd-ok" aria-hidden="true">↵</kbd>
                  </button>
                </div>
              )}

              {isPending && editing && (
                <div className="u455-ft">
                  <button
                    type="button"
                    className="u455-b u455-no"
                    onClick={closeEditor}
                  >
                    <span>Cancel</span>
                    <kbd className="u455-kbd" aria-hidden="true">Esc</kbd>
                  </button>
                  <button
                    type="button"
                    className="u455-b u455-ok"
                    data-testid="approval-apply-transform-btn"
                    onClick={submitTransform}
                  >
                    <span>Approve edits</span>
                    <kbd className="u455-kbd u455-kbd-ok" aria-hidden="true">⌘↵</kbd>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {(isExpired || (approval.status === "cancelled" && canResume)) && (
          <div className="u455-expired" data-testid="expired-approval-card">
            <span className="u455-expired-icon" aria-hidden="true">
              <ClockAlert size={16} strokeWidth={1.85} />
            </span>
            <div className="u455-expired-body">
              <div className="u455-expired-top">
                <strong className="u455-expired-title">{approval.title}</strong>
                <span className="u455-expired-badge">{approval.status === "cancelled" ? "Cancelled" : "Expired"}</span>
              </div>
              <p className="u455-expired-note" role="status">
                {lineStatus}
              </p>
              <span className="u455-expired-tool">
                <code>{toolSlug}</code>
              </span>
            </div>
            <div className="u455-expired-actions">
              {canResume && (
                <button
                  type="button"
                  className="u455-rerun u455-resume-btn"
                  data-testid="approval-resume-btn"
                  onClick={handleResume}
                >
                  <Play size={12} strokeWidth={2} aria-hidden="true" />
                  <span>Resume</span>
                </button>
              )}
              {onRetry && !canResume && (
                <button
                  type="button"
                  className="u455-rerun"
                  disabled={retryDisabled}
                  onClick={onRetry}
                >
                  <RotateCw size={12} strokeWidth={1.85} aria-hidden="true" />
                  <span>Re-run</span>
                </button>
              )}
            </div>
          </div>
        )}

        {!isPending && !isExpired && !(approval.status === "cancelled" && canResume) && (
          <p className="u455-line" role="status">
            <span className="u455-li" aria-hidden="true">
              <i className="u455-sp" />
              <span className="u455-ck">
                <svg viewBox="0 0 24 24">
                  <path d="m6 12.5 4 4 8-9" />
                </svg>
              </span>
              <span className="u455-xx">
                <svg viewBox="0 0 24 24">
                  <path d="M7 7l10 10M17 7 7 17" />
                </svg>
              </span>
            </span>
            <code className="u455-lc">{toolSlug}</code>
            <span className="u455-lt">{lineStatus}</span>
          </p>
        )}
      </section>
    </div>
  );
}
