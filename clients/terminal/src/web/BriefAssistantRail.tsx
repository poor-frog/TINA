"use client";
/** Right-rail Brief Assistant chat extracted from `MeetingPrepWorkspace`, owning its own
 *  scroll-following ref, copy feedback, IME-safe composer, and MCP tool approval cards. */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { WebIcon } from "./Icons";
import { ChatAmbientGlow } from "./ChatAmbientGlow";
import { AgentActivitySteps } from "./AgentActivitySteps";
import { ToolStepGenUiCards } from "./TinaCopilotProvider";
import { hasValidSources, SourcesBarDrawer, SourcesBarTrigger } from "./SourcesBar";
import { ResponseStoppedBanner } from "./ResponseStoppedBanner";
import { LucianThinkingText } from "./lucian/LucianThinkingText";
import { LucianToolApprovalCard } from "./lucian/LucianToolApprovalCard";
import { emitWebToast } from "./lucian/webToast";
import { ChatMarkdown } from "./openui/ChatMarkdown";
import { openuiToMarkdown } from "./openui/openuiGuard";
import type { ChatPhase, ChatSource, ChatUsage, ToolStepRecord } from "../surfaces/chatStream";
import type { ToolApprovalDecision, ToolApprovalState } from "../workbench/toolApproval";
import styles from "./meetingPrepWorkspace.module.css";

export interface PrepChatMessage {
  id: string;
  role: "user" | "agent";
  text: string;
  displayText?: string;
  thinking?: string;
  thinkingDurationSec?: number;
  ops?: string[];
  toolSteps?: ToolStepRecord[];
  sources?: ChatSource[];
  usage?: ChatUsage;
  model?: string;
  provider?: string;
  approvals?: ToolApprovalState[];
  commit?: string;
  error?: string;
  stopped?: boolean;
}

function shortWorkspaceLabel(workspaceId: string): string {
  return workspaceId.replace(/-[0-9a-f]{4,}$/i, "");
}

export function BriefAssistantRail({
  meetingId,
  workspaceId,
  firstName,
  headline,
  hasOwnBrief,
  hasSharedBrief,
  readOnly,
  busyAction,
  chatBusy,
  chatPhase,
  messages,
  draft,
  onDraftChange,
  onStartPrimaryBrief,
  onResearchAttendees,
  onSuggestAgenda,
  onSubmitReply,
  onFollowUp,
  onWorkspaceMutated,
  onStop,
  onRetryPrompt,
  onApprovalDecision,
}: {
  meetingId: string;
  workspaceId?: string;
  firstName: string;
  headline: string;
  hasOwnBrief: boolean;
  hasSharedBrief: boolean;
  readOnly: boolean;
  busyAction: boolean;
  chatBusy: boolean;
  chatPhase: ChatPhase | null;
  messages: PrepChatMessage[];
  draft: string;
  onDraftChange: (value: string) => void;
  onStartPrimaryBrief: () => void;
  onResearchAttendees: () => void;
  onSuggestAgenda: () => void;
  onSubmitReply: (text: string) => void | boolean | Promise<boolean | void>;
  onFollowUp?: (prompt: string) => void | boolean | Promise<boolean | void>;
  onWorkspaceMutated?: () => void;
  onStop: () => void;
  onRetryPrompt: (prompt: string, displayText?: string) => void;
  onApprovalDecision: (approvalId: string, decision: ToolApprovalDecision) => void;
}) {
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [openSourcesIds, setOpenSourcesIds] = useState<Record<string, boolean>>({});
  const toggleSourcesFor = (msgId: string) => {
    setOpenSourcesIds((prev) => ({ ...prev, [msgId]: !prev[msgId] }));
  };
  const chatBodyRef = useRef<HTMLDivElement>(null);
  const chatEndRef = useRef<HTMLDivElement>(null);
  const chatFollowingRef = useRef(true);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const prevMsgCountRef = useRef(messages.length);

  useEffect(() => {
    chatFollowingRef.current = true;
    prevMsgCountRef.current = 0;
    setOpenSourcesIds({});
  }, [meetingId]);

  useEffect(() => {
    // Re-engage auto-scroll whenever a new message turn is appended (e.g. user submits a reply).
    if (messages.length > prevMsgCountRef.current) {
      chatFollowingRef.current = true;
    }
    prevMsgCountRef.current = messages.length;
    if (!chatFollowingRef.current) return;
    if (chatBodyRef.current) {
      chatBodyRef.current.scrollTop = chatBodyRef.current.scrollHeight;
    } else {
      chatEndRef.current?.scrollIntoView?.({ behavior: chatBusy ? "auto" : "smooth", block: "end" });
    }
  }, [chatBusy, messages, chatPhase]);

  const copyMessage = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(openuiToMarkdown(text));
      setCopiedMsgId(id);
      emitWebToast("Copied response to clipboard");
      window.setTimeout(() => setCopiedMsgId((cur) => (cur === id ? null : cur)), 1800);
    } catch {
      /* ignore clipboard error */
    }
  };

  const handleChatSubmit = (e: FormEvent) => {
    e.preventDefault();
    onSubmitReply(draft);
  };

  return (
    <aside className={styles.chatRail} aria-label="Brief Assistant chat">
      <ChatAmbientGlow
        variant="drawer"
        mode={messages.length === 0 ? "idle" : "quiet"}
        active={chatBusy}
      />
      <div className={styles.chatHead}>
        <div className={styles.chatHeadTitle}>
          <span className={styles.tinaOrb} aria-hidden="true">
            <WebIcon name="tinaAsk" size={13} />
          </span>
          <div className={styles.chatHeadText}>
            <strong>Brief Assistant</strong>
            <span>
              {workspaceId
                ? `Team brief · ${shortWorkspaceLabel(workspaceId)}`
                : "Private brief · My Space"}
            </span>
          </div>
        </div>
        {(hasOwnBrief || hasSharedBrief) && (
          <span className={styles.detectedPill}>
            <WebIcon name="check" size={11} />
            <span>Brief ready</span>
          </span>
        )}
      </div>

      <div
        className={styles.chatBody}
        ref={chatBodyRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          chatFollowingRef.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
        }}
      >
        {messages.length === 0 ? (
          <div className={styles.chatHero}>
            <span className={styles.chatHeroIcon} aria-hidden="true">
              <WebIcon name="sparkleSmall" size={20} />
            </span>
            <h3>Prep with TINA, {firstName}</h3>
            <p>
              Answer a few quick questions and watch your meeting brief appear live on the left.
            </p>
            <div className={styles.starterList}>
              <button
                type="button"
                className={`${styles.starterBtn} ${styles.starterBtnPrimary}`}
                disabled={busyAction || chatBusy || readOnly}
                onClick={onStartPrimaryBrief}
              >
                <WebIcon name="tinaAsk" size={14} />
                <span>
                  {workspaceId
                    ? hasSharedBrief
                      ? "Update the team brief"
                      : "Draft the team brief"
                    : hasOwnBrief
                      ? "Update this brief"
                      : "Start brief interview"}
                </span>
              </button>
              <button
                type="button"
                className={styles.starterBtn}
                disabled={chatBusy}
                onClick={onResearchAttendees}
              >
                <WebIcon name="users" size={14} />
                <span>Research attendees</span>
              </button>
              <button
                type="button"
                className={styles.starterBtn}
                disabled={chatBusy}
                onClick={onSuggestAgenda}
              >
                <WebIcon name="listChecks" size={14} />
                <span>Suggest a focused agenda</span>
              </button>
            </div>
          </div>
        ) : (
          messages.map((msg, idx) => {
            const isStreamingThis = chatBusy && msg.role === "agent" && idx === messages.length - 1;
            const retryPrev = () => {
              if (chatBusy) return;
              for (let i = idx - 1; i >= 0; i--) {
                const prev = messages[i];
                if (prev?.role === "user") {
                  onRetryPrompt(prev.text, prev.displayText);
                  return;
                }
              }
            };

            if (msg.role === "user") {
              return (
                <div key={msg.id} className={`${styles.chatBubble} ${styles.chatBubbleUser}`}>
                  {msg.displayText || msg.text}
                </div>
              );
            }

            const hasSources = hasValidSources(msg.sources);
            const sourcesOpen = Boolean(openSourcesIds[msg.id]);
            const sourcesListId = `brief-sources-${msg.id}`;

            return (
              <div key={msg.id} className={`${styles.chatBubble} ${styles.chatBubbleAgent}`}>
                <div className={styles.bubbleHead}>
                  <span className={styles.tinaOrb} aria-hidden="true" style={{ width: 18, height: 18 }}>
                    <WebIcon name="tinaAsk" size={10} />
                  </span>
                  <span>Tina AI</span>
                  {msg.commit && (
                    <span className={styles.commitPill}>
                      <WebIcon name="check" size={10} />
                      <span>Brief updated</span>
                    </span>
                  )}
                </div>

                {((msg.ops && msg.ops.length > 0) ||
                  (msg.toolSteps && msg.toolSteps.length > 0) ||
                  Boolean(msg.thinking?.trim())) && (
                  <AgentActivitySteps
                    ops={msg.ops}
                    toolSteps={msg.toolSteps}
                    thinking={msg.thinking}
                    thinkingDurationSec={msg.thinkingDurationSec}
                    sources={msg.sources}
                    streaming={isStreamingThis}
                    hasAnswerText={Boolean(msg.text)}
                    compact
                  />
                )}

                {msg.text ? (
                  <div className={styles.bubbleProse}>
                    <ChatMarkdown
                      sources={msg.sources}
                      hideWebSourcesBlock={Boolean(msg.sources && msg.sources.length > 0) || isStreamingThis}
                      isStreaming={isStreamingThis}
                      interactive={!chatBusy && !readOnly && !busyAction}
                      allowFollowUp={Boolean(onFollowUp) && idx === messages.length - 1}
                      canSave={!chatBusy && !readOnly && !busyAction && workspaceId !== "_global"}
                      canMutate={!chatBusy && !readOnly && !busyAction && workspaceId !== "_global"}
                      tainted
                      saveSlug={workspaceId && workspaceId !== "_global" ? workspaceId : undefined}
                      onCanvasSaved={onWorkspaceMutated}
                      onWorkspaceMutated={onWorkspaceMutated}
                      onFollowUp={onFollowUp}
                    >
                      {msg.text}
                    </ChatMarkdown>
                  </div>
                ) : isStreamingThis &&
                  !msg.error &&
                  !msg.thinking?.trim() &&
                  !(msg.ops && msg.ops.length > 0) &&
                  !(msg.toolSteps && msg.toolSteps.length > 0) &&
                  !msg.approvals?.some((a) => a.status === "pending" || a.status === "submitting") ? (
                  <LucianThinkingText
                    compact
                    label={
                      chatPhase === "reconnecting"
                        ? "Reconnecting…"
                        : chatPhase === "stalled"
                          ? "Still working…"
                          : chatPhase === "connecting"
                            ? "Reading meeting context…"
                            : "Drafting brief…"
                    }
                    lines={[
                      `Preparing brief for ${headline}`,
                      "Checking past meetings, people & workspace notes",
                    ]}
                  />
                ) : null}

                {!isStreamingThis && msg.stopped && !msg.error && (
                  <ResponseStoppedBanner
                    compact
                    disabled={chatBusy}
                    canContinue={
                      !readOnly &&
                      !busyAction &&
                      idx === messages.length - 1 &&
                      Boolean(msg.text.trim())
                    }
                    onContinue={() => void onSubmitReply("Continue from where you left off.")}
                    onRetry={retryPrev}
                  />
                )}

                {msg.toolSteps && msg.toolSteps.length > 0 && (() => {
                  let nextUserAnswer: string | undefined;
                  for (let k = idx + 1; k < messages.length; k += 1) {
                    if (messages[k]?.role === "user") {
                      nextUserAnswer = messages[k].displayText || messages[k].text;
                      break;
                    }
                  }
                  const hasPendingApproval = Boolean(
                    msg.approvals?.some((a) => a.status === "pending" || a.status === "submitting"),
                  );
                  return (
                    <ToolStepGenUiCards
                      toolSteps={msg.toolSteps}
                      streaming={isStreamingThis}
                      hasAnswerText={Boolean(msg.text.trim())}
                      answerText={msg.text}
                      hasActivitySteps
                      hasPendingApproval={hasPendingApproval}
                      onMutated={onWorkspaceMutated}
                      onHitlAnswer={(answer) => onSubmitReply(answer)}
                      hitlDisabled={chatBusy || readOnly || busyAction}
                      isLatestAgentTurn={idx === messages.length - 1 && nextUserAnswer === undefined}
                      nextUserAnswer={nextUserAnswer}
                    />
                  );
                })()}

                {msg.approvals && msg.approvals.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
                    {msg.approvals.map((approval) => (
                      <LucianToolApprovalCard
                        key={approval.approval_id}
                        approval={approval}
                        onDecision={onApprovalDecision}
                      />
                    ))}
                  </div>
                )}

                {msg.error && (
                  <div
                    className={styles.errorAlert}
                    role="alert"
                    style={{ padding: "8px 10px", ...(msg.text ? { marginTop: 8 } : {}) }}
                  >
                    <WebIcon name="alertTriangle" size={14} />
                    <span style={{ flex: 1 }}>{msg.error}</span>
                    {!chatBusy && (
                      <button type="button" className={styles.btnGhost} onClick={retryPrev}>
                        Retry
                      </button>
                    )}
                  </div>
                )}

                {(msg.text || hasSources) && !isStreamingThis && (
                  <div className={styles.bubbleFooterWrap}>
                    <div className={styles.bubbleFooter} role="group" aria-label="Response actions">
                      {msg.text && (
                        <>
                          <button
                            type="button"
                            className={styles.bubbleActionBtn}
                            aria-label="Copy response"
                            onClick={() => void copyMessage(msg.id, msg.text)}
                          >
                            <WebIcon name={copiedMsgId === msg.id ? "check" : "copy"} size={12} />
                            <span>{copiedMsgId === msg.id ? "Copied" : "Copy"}</span>
                          </button>
                          <button
                            type="button"
                            className={styles.bubbleActionBtn}
                            aria-label="Retry response"
                            disabled={chatBusy}
                            onClick={retryPrev}
                          >
                            <WebIcon name="refresh" size={12} />
                            <span>Retry</span>
                          </button>
                        </>
                      )}
                      {hasSources && (
                        <>
                          {msg.text && <span className={styles.bubbleActionSep} aria-hidden="true" />}
                          <SourcesBarTrigger
                            sources={msg.sources}
                            open={sourcesOpen}
                            listId={sourcesListId}
                            inline
                            compact
                            onToggle={() => toggleSourcesFor(msg.id)}
                          />
                        </>
                      )}
                    </div>
                    {hasSources && (
                      <SourcesBarDrawer
                        sources={msg.sources}
                        open={sourcesOpen}
                        listId={sourcesListId}
                        compact
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
        <div ref={chatEndRef} />
      </div>

      <div className={styles.chatFoot}>
        <form className={styles.composer} onSubmit={handleChatSubmit}>
          <textarea
            ref={composerRef}
            rows={1}
            value={draft}
            disabled={readOnly}
            readOnly={chatBusy}
            aria-busy={chatBusy || undefined}
            aria-label="Reply to Brief Assistant"
            placeholder={
              readOnly
                ? "Read-only meeting — you cannot edit this brief"
                : "Share goals, attendees, or edits for the brief…"
            }
            onChange={(e) => {
              if (!chatBusy) onDraftChange(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                if (!chatBusy) onSubmitReply(draft);
              }
            }}
          />
          {chatBusy ? (
            <button
              type="button"
              className={styles.stopBtn}
              aria-label="Stop generating"
              onClick={onStop}
            >
              <WebIcon name="stop" size={11} />
              <span>Stop</span>
            </button>
          ) : (
            <button
              type="submit"
              className={styles.sendBtn}
              disabled={readOnly || !draft.trim()}
              aria-label="Send message to Brief Assistant"
            >
              <WebIcon name="sendUp" size={14} />
            </button>
          )}
        </form>
      </div>
    </aside>
  );
}
