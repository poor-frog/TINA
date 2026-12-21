"use client";
// Lucian UX/UI Prompt #455 upgraded with Beautiful UI Approval Card + Expired Approval patterns.
import { useEffect, useState } from "react";
import { ClockAlert, RotateCw, ShieldAlert, ShieldCheck, Trash2, Wrench } from "lucide-react";
import { normalizeUiToolName } from "../../surfaces/chatMeta";
import type { ToolApprovalDecision, ToolApprovalState } from "../../workbench/toolApproval";
import "./lucian-455.css";

type ApprovalRiskLevel = "destructive" | "write" | "external";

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
  if (status === "approved") return "ok";
  if (status === "expired") return "expired";
  return "no";
}

function statusText(status: ToolApprovalState["status"]): string {
  switch (status) {
    case "submitting":
      return "Sending decision…";
    case "approved":
      return "Approved for this call";
    case "denied":
      return "Denied";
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
  const risk = classifyApprovalRisk(approval.tool);
  const isDestructive = risk.level === "destructive";
  const normTool = normalizeUiToolName(approval.tool);
  const toolSlug = `${approval.server}/${approval.tool}`;
  const lineStatus = statusText(approval.status);

  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isPending || !approval.expires_at) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isPending, approval.expires_at]);

  useEffect(() => {
    if (!isPending || !keyboardShortcuts || typeof document === "undefined") return;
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
  }, [approval.approval_id, isPending, keyboardShortcuts, onDecision]);

  const secsLeft = isPending ? remainingSeconds(approval.expires_at, nowMs) : null;

  return (
    <div className="ux u455" data-testid="lucian-tool-approval">
      <section
        className="u455-c"
        data-s={dataState}
        data-risk={risk.level}
        data-destructive={isDestructive ? "true" : undefined}
        role="group"
        aria-label={`Approval required: ${approval.title}`}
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

              {approval.message && <div className="u455-msg">{approval.message}</div>}

              {approval.parameters.length > 0 && (
                <dl className="u455-params">
                  {approval.parameters.map((param) => (
                    <div key={param.name} className="u455-param-row">
                      <dt>{param.display_name}</dt>
                      <dd>{param.value}</dd>
                    </div>
                  ))}
                </dl>
              )}

              <div className="u455-meta">
                <span className="u455-tool-chip" title={toolSlug}>
                  <Wrench size={11} strokeWidth={1.75} aria-hidden="true" />
                  <span>{approval.server}</span>
                  <span className="u455-meta-sep" aria-hidden="true">·</span>
                  <code>{normTool}</code>
                </span>
                {secsLeft !== null && secsLeft <= 180 && (
                  <span className="u455-timer" aria-live="off">
                    Expires in {secsLeft}s
                  </span>
                )}
              </div>

              {approval.error && (
                <div role="alert" className="u455-err">
                  {approval.error}
                </div>
              )}

              {isPending && (
                <div className="u455-ft">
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
            </div>
          </div>
        </div>

        {isExpired && (
          <div className="u455-expired" data-testid="expired-approval-card">
            <span className="u455-expired-icon" aria-hidden="true">
              <ClockAlert size={16} strokeWidth={1.85} />
            </span>
            <div className="u455-expired-body">
              <div className="u455-expired-top">
                <strong className="u455-expired-title">{approval.title}</strong>
                <span className="u455-expired-badge">Expired</span>
              </div>
              <p className="u455-expired-note" role="status">
                {lineStatus}
              </p>
              <span className="u455-expired-tool">
                <code>{toolSlug}</code>
              </span>
            </div>
            {onRetry && (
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
        )}

        {!isPending && !isExpired && (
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
