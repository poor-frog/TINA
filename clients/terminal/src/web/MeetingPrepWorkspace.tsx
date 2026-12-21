"use client";
/** MeetingPrepWorkspace — Full Pre-meeting Brief Studio inside Web `/meetings/[meetingId]`.
 *  Unites editable meeting setup, attendees, workspace binding/invite sharing, live-updating
 *  Private or Shared per-meeting (`kg/entities/meeting/brief-*.md`, with legacy `README.md`
 *  fallback) Brief stage, Planned Live Assist Goal & Draft Agenda, and an inline live Brief
 *  Assistant SSE chat synced to the Brief. */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { AutoJoinCheckbox } from "./AutoJoinCheckbox";
import { WebIcon } from "./Icons";
import { LucianPrepStepper } from "./lucian/LucianPrepStepper";
import { LucianCheckbox } from "./lucian/LucianFormControls";
import { LucianCopyInvite } from "./lucian/LucianCopyInvite";
import { emitWebToast } from "./lucian/webToast";
import {
  extractSessionTurns,
  hydrateHistoryTurnMeta,
  isInflightCompletedInHistory,
  prepAskScope,
  readScopedInflightTurn,
  writeScopedInflightTurn,
} from "./askSessionPersistence";
import { notifyBriefChanged } from "./useOwnBriefIndex";
import { Markdown } from "../ui-kit/Markdown";
import { DateTimePicker } from "../ui-kit/DateTimePicker";
import { presentError, readApiFailure } from "../surfaces/apiClient";
import {
  briefNotePath,
  extractBriefGoalAndAgenda,
  stripYamlFrontmatter,
  type ExtractedBriefPlan,
} from "../surfaces/briefNote";
import { stripContextBlocks } from "../surfaces/chat";
import { browserTz, meetingFocusFor, type MeetingFocus } from "../surfaces/chatContext";
import { defaultBotName } from "../surfaces/defaultBotName";
import { refreshMeetings, seedLiveMeetingFromResponse } from "../surfaces/liveMeetings";
import { EMPTY_LIVE_ASSIST_DRAFT, writePlannedLiveAssistDraft } from "../surfaces/liveMeetingStateApi";
import { meetingUrlFor, parseMeetingInput } from "../surfaces/meetingId";
import {
  MEETING_TYPE_PRESETS,
  type MeetingMock,
  type MeetingTypePreset,
} from "../surfaces/meetingModel";
import {
  extractMeetingCarryover,
  formatCarryoverBriefContext,
  type MeetingCarryover,
} from "../surfaces/meetingCarryover";
import { deletePlannedMeeting, updatePlannedMeeting } from "../surfaces/plannedApi";
import {
  PlannedLiveAssistAgenda,
  PlannedLiveAssistGoal,
  PlannedLiveAssistProvider,
  usePlannedLiveAssistPlan,
} from "../surfaces/PlannedLiveAssistEditor";
import { resolveJoinError, type ServiceDenialPresentation } from "../surfaces/serviceDenial";
import { ServiceDenialPanel } from "../surfaces/ServiceDenialPanel";
import { sessionHistory } from "../surfaces/sessionsApi";
import {
  createSharedWorkspace,
  listSharedMemberships,
  mintInvite,
  readActiveSet,
  readAttachedWorkspaces,
  shareEnableWorkspace,
  type Membership,
  type WorkspaceSlot,
} from "../surfaces/workspaceApi";
import type { ToolApprovalDecision } from "../workbench/toolApproval";
import { useResumableChatStream } from "./useResumableChatStream";
import { useMeetingBriefPolling } from "./useMeetingBriefPolling";
import { BriefAssistantRail, type PrepChatMessage } from "./BriefAssistantRail";
import styles from "./meetingPrepWorkspace.module.css";

const BRIEF_REPLY_SENTINEL = "<!--tina:brief-reply-->";
const BRIEF_AUTOSYNC_KEY_PREFIX = "tina.prep.briefAutoSync.v1.";

interface BriefAutoSyncLedger {
  lastGoal: string | null;
  seenAgenda: string[];
}

function readBriefAutoSyncLedger(meetingId: string): BriefAutoSyncLedger {
  try {
    const raw = window.localStorage.getItem(`${BRIEF_AUTOSYNC_KEY_PREFIX}${meetingId}`);
    if (!raw) return { lastGoal: null, seenAgenda: [] };
    const parsed = JSON.parse(raw) as Partial<BriefAutoSyncLedger>;
    return {
      lastGoal: typeof parsed.lastGoal === "string" ? parsed.lastGoal : null,
      seenAgenda: Array.isArray(parsed.seenAgenda)
        ? parsed.seenAgenda.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return { lastGoal: null, seenAgenda: [] };
  }
}

function writeBriefAutoSyncLedger(meetingId: string, ledger: BriefAutoSyncLedger): void {
  try {
    window.localStorage.setItem(`${BRIEF_AUTOSYNC_KEY_PREFIX}${meetingId}`, JSON.stringify(ledger));
  } catch {
    /* ignore storage quota / private mode */
  }
}

function clearBriefAutoSyncLedger(meetingId: string): void {
  try {
    window.localStorage.removeItem(`${BRIEF_AUTOSYNC_KEY_PREFIX}${meetingId}`);
  } catch {
    /* ignore storage quota / private mode */
  }
}

function shortWorkspaceLabel(workspaceId: string): string {
  return workspaceId.replace(/-[0-9a-f]{4,}$/i, "");
}

function PrepReadinessBar({
  meetingId,
  hasDetectedLink,
  hasBrief,
  meetingsOnly,
  readOnly,
  extractedBrief,
  onOpenSyncPreview,
}: {
  meetingId: string;
  hasDetectedLink: boolean;
  hasBrief: boolean;
  meetingsOnly: boolean;
  readOnly: boolean;
  extractedBrief: ExtractedBriefPlan;
  onOpenSyncPreview: () => void;
}) {
  const { goal, agendas } = usePlannedLiveAssistPlan();
  const hasLivePlan = agendas.length > 0 || goal.trim().length > 0;
  const hasBriefPlan = Boolean(extractedBrief.goal || extractedBrief.agenda.length > 0);
  const existingKeys = new Set(agendas.map((item) => item.text.trim().toLowerCase()));
  const unsyncedCount =
    extractedBrief.agenda.filter((item) => !existingKeys.has(item.toLowerCase())).length +
    (extractedBrief.goal && goal.trim().toLowerCase() !== extractedBrief.goal.trim().toLowerCase() ? 1 : 0);

  const steps = [
    {
      id: "link",
      done: hasDetectedLink,
      label: hasDetectedLink ? "Meeting link" : "Add meeting link",
      hint: hasDetectedLink ? "Ready" : undefined,
      accent: false,
      onClick: () => {
        const el = document.getElementById(`prep-link-${meetingId}`);
        el?.scrollIntoView?.({ behavior: "smooth", block: "center" });
        if (el instanceof HTMLInputElement) el.focus();
      },
    },
    ...(!meetingsOnly
      ? [
          {
            id: "brief",
            done: hasBrief,
            label: hasBrief ? "Brief ready" : "Draft brief",
            hint: undefined,
            accent: false,
            onClick: () => {
              document
                .querySelector('[data-testid="meeting-brief-stage"]')
                ?.scrollIntoView?.({ behavior: "smooth", block: "center" });
            },
          },
        ]
      : []),
    {
      id: "agenda",
      done: hasLivePlan,
      label: hasLivePlan
        ? "Live Agenda"
        : hasBriefPlan && !readOnly
          ? "Sync from brief"
          : "Set live agenda",
      hint: hasLivePlan
        ? agendas.length > 0
          ? `${agendas.length} ${agendas.length === 1 ? "item" : "items"}`
          : "Goal set"
        : hasBriefPlan && !readOnly && unsyncedCount > 0
          ? `${unsyncedCount} ready`
          : undefined,
      accent: !hasLivePlan && hasBriefPlan && !readOnly,
      onClick: () => {
        if (!hasLivePlan && hasBriefPlan && !readOnly) {
          onOpenSyncPreview();
        }
        const card = document.querySelector('[data-testid="live-agenda-card"]');
        card?.scrollIntoView?.({ behavior: "smooth", block: "center" });
        if (hasLivePlan || !hasBriefPlan) {
          const input = document.getElementById("planned-live-assist-goal");
          if (input instanceof HTMLTextAreaElement) input.focus();
        }
      },
    },
  ];

  const doneCount = steps.filter((s) => s.done).length;
  const allReady = doneCount === steps.length;

  return (
    <LucianPrepStepper
      steps={steps}
      ariaLabel="Meeting readiness checklist"
      summaryText={allReady ? "Ready for meeting" : `${doneCount}/${steps.length} ready`}
      allReady={allReady}
    />
  );
}

function BriefHeaderSyncButton({
  extracted,
  onOpenSyncPreview,
}: {
  extracted: ExtractedBriefPlan;
  onOpenSyncPreview: () => void;
}) {
  const { goal, agendas, readOnly } = usePlannedLiveAssistPlan();
  if (readOnly) return null;
  const hasAnything = Boolean(extracted.goal || extracted.agenda.length > 0);
  if (!hasAnything) return null;
  const existingKeys = new Set(agendas.map((item) => item.text.trim().toLowerCase()));
  const unsyncedCount = extracted.agenda.filter((item) => !existingKeys.has(item.toLowerCase())).length;
  const goalNeedsSync = Boolean(
    extracted.goal && goal.trim().toLowerCase() !== extracted.goal.trim().toLowerCase(),
  );
  if (!goalNeedsSync && unsyncedCount === 0) return null;
  return (
    <button type="button" className={styles.btnAccent} onClick={onOpenSyncPreview}>
      <WebIcon name="check" size={13} />
      <span>Sync to Live Agenda</span>
    </button>
  );
}

function BriefToLiveAgendaSync({
  meetingId,
  extracted,
  allowAutoSync,
  previewOpen,
  onTogglePreview,
}: {
  meetingId: string;
  extracted: ExtractedBriefPlan;
  allowAutoSync: boolean;
  previewOpen: boolean;
  onTogglePreview: (open: boolean) => void;
}) {
  const { goal, agendas, busy, readOnly, loaded, applyBriefSync } = usePlannedLiveAssistPlan();
  const existingKeys = useMemo(
    () => new Set(agendas.map((item) => item.text.trim().toLowerCase())),
    [agendas],
  );
  const unsyncedAgenda = useMemo(
    () => extracted.agenda.filter((item) => !existingKeys.has(item.toLowerCase())),
    [extracted.agenda, existingKeys],
  );
  const goalNeedsSync = Boolean(
    extracted.goal && goal.trim().toLowerCase() !== extracted.goal.trim().toLowerCase(),
  );
  const hasAnything = Boolean(extracted.goal || extracted.agenda.length > 0);
  const allSynced = hasAnything && !goalNeedsSync && unsyncedAgenda.length === 0;

  const [includeGoal, setIncludeGoal] = useState(false);
  const [selectedAgenda, setSelectedAgenda] = useState<string[]>([]);
  const seedSigRef = useRef<string>("");
  const lastAutoSigRef = useRef<string>("");
  const syncInFlightSigRef = useRef<string>("");
  const cardMountedRef = useRef(true);
  const cardMeetingIdRef = useRef(meetingId);
  cardMeetingIdRef.current = meetingId;

  useEffect(() => {
    cardMountedRef.current = true;
    return () => {
      cardMountedRef.current = false;
    };
  }, []);

  const briefSig = `${meetingId}\n${extracted.goal ?? ""}\n${extracted.agenda.join("\n")}`;

  // Automatically sync extracted Goal & new Agenda items into Live State without requiring a click,
  // while preserving manual edits (never overwriting a user-edited goal or re-adding previously seen items)
  // and skipping legacy README.md fallbacks so unrelated meetings never cross-sync.
  useEffect(() => {
    if (!allowAutoSync || readOnly || !loaded || !hasAnything) return;
    if (lastAutoSigRef.current === briefSig || syncInFlightSigRef.current === briefSig) return;

    const ledger = readBriefAutoSyncLedger(meetingId);
    const seenSet = new Set(ledger.seenAgenda.map((item) => item.trim().toLowerCase()));
    const curGoalNorm = goal.trim().toLowerCase();
    const extractedGoal = extracted.goal?.trim() ?? "";
    const extractedGoalNorm = extractedGoal.toLowerCase();
    const lastGoalNorm = ledger.lastGoal?.trim().toLowerCase() ?? "";

    const canAutoSetGoal =
      Boolean(extractedGoal) &&
      curGoalNorm !== extractedGoalNorm &&
      (curGoalNorm === "" || (Boolean(lastGoalNorm) && curGoalNorm === lastGoalNorm));
    const goalToApply = canAutoSetGoal ? extractedGoal : null;

    const agendaToApply = extracted.agenda.filter((item) => {
      const key = item.trim().toLowerCase();
      return Boolean(key) && !existingKeys.has(key) && !seenSet.has(key);
    });

    if (!goalToApply && agendaToApply.length === 0) {
      lastAutoSigRef.current = briefSig;
      return;
    }

    const targetMeetingId = meetingId;
    const targetSig = briefSig;
    syncInFlightSigRef.current = targetSig;
    const res = applyBriefSync({
      goal: goalToApply,
      agendaItems: agendaToApply,
    });
    void res.done
      .then((outcome) => {
        if (syncInFlightSigRef.current === targetSig) syncInFlightSigRef.current = "";
        if (outcome.ok) {
          lastAutoSigRef.current = targetSig;
        }
        if (outcome.goalSaved || outcome.savedAgendaKeys.length > 0) {
          const latestLedger = readBriefAutoSyncLedger(targetMeetingId);
          writeBriefAutoSyncLedger(targetMeetingId, {
            lastGoal: outcome.goalSaved && goalToApply ? goalToApply : latestLedger.lastGoal,
            seenAgenda: Array.from(
              new Set([...latestLedger.seenAgenda, ...outcome.savedAgendaKeys]),
            ),
          });
        }
        // Only suppress toast if the card actually unmounted or switched meetings (not when optimistic goal/agenda state re-runs the effect).
        if (!cardMountedRef.current || cardMeetingIdRef.current !== targetMeetingId) return;
        const parts: string[] = [];
        if (outcome.goalSaved) parts.push("goal");
        if (outcome.addedSaved > 0) {
          parts.push(`${outcome.addedSaved} agenda ${outcome.addedSaved === 1 ? "item" : "items"}`);
        }
        if (parts.length > 0) {
          emitWebToast(
            outcome.persisted
              ? `Auto-synced ${parts.join(" & ")} from brief`
              : `Queued ${parts.join(" & ")} from brief for Live State`,
          );
        }
      })
      .catch(() => {
        if (syncInFlightSigRef.current === targetSig) syncInFlightSigRef.current = "";
      });
  }, [
    allowAutoSync,
    readOnly,
    loaded,
    hasAnything,
    briefSig,
    meetingId,
    goal,
    extracted.goal,
    extracted.agenda,
    existingKeys,
    applyBriefSync,
  ]);

  const seedSig = previewOpen ? `${extracted.goal ?? ""}\n${extracted.agenda.join("\n")}` : "";
  useEffect(() => {
    if (!previewOpen) {
      seedSigRef.current = "";
      return;
    }
    if (seedSigRef.current === seedSig) return;
    seedSigRef.current = seedSig;
    setIncludeGoal(Boolean(extracted.goal && !goal.trim()));
    setSelectedAgenda(unsyncedAgenda);
  }, [previewOpen, seedSig, extracted.goal, goal, unsyncedAgenda]);

  const effectiveSelectedAgenda = selectedAgenda.filter((item) => !existingKeys.has(item.toLowerCase()));
  const effectiveIncludeGoal = Boolean(includeGoal && extracted.goal && goalNeedsSync);
  const selectedCount = (effectiveIncludeGoal ? 1 : 0) + effectiveSelectedAgenda.length;

  const toggleItem = (item: string) => {
    setSelectedAgenda((prev) =>
      prev.includes(item) ? prev.filter((x) => x !== item) : [...prev, item],
    );
  };

  const handleApply = () => {
    const appliedGoal = effectiveIncludeGoal && extracted.goal ? extracted.goal : null;
    const res = applyBriefSync({
      goal: appliedGoal,
      agendaItems: effectiveSelectedAgenda,
    });
    onTogglePreview(false);
    void res.done.then((outcome) => {
      if (outcome.goalSaved || outcome.savedAgendaKeys.length > 0) {
        const latestLedger = readBriefAutoSyncLedger(meetingId);
        writeBriefAutoSyncLedger(meetingId, {
          lastGoal: outcome.goalSaved && appliedGoal ? appliedGoal : latestLedger.lastGoal,
          seenAgenda: Array.from(
            new Set([...latestLedger.seenAgenda, ...outcome.savedAgendaKeys]),
          ),
        });
      }
      const parts: string[] = [];
      if (outcome.goalSaved) parts.push("goal");
      if (outcome.addedSaved > 0) {
        parts.push(`${outcome.addedSaved} agenda ${outcome.addedSaved === 1 ? "item" : "items"}`);
      }
      if (parts.length > 0) {
        emitWebToast(
          outcome.persisted
            ? `Synced ${parts.join(" & ")} to Live State`
            : `Queued ${parts.join(" & ")} for Live State`,
        );
      }
    });
  };

  return (
    <>
      <div className={styles.planCardHead}>
        <div>
          <h2 className={styles.planCardTitle}>Meeting Goal &amp; Agenda</h2>
          <span className={styles.planCardSub}>
            Auto-synced from brief to Live Assist &amp; Voice Agenda
          </span>
        </div>
        {!readOnly && hasAnything && (
          <div className={styles.syncBriefTriggerRow}>
            {allSynced ? (
              <span className={styles.detectedPill}>
                <WebIcon name="check" size={11} />
                <span>Auto-synced from brief</span>
              </span>
            ) : (
              <button
                type="button"
                className={styles.btnAccent}
                disabled={busy}
                aria-expanded={previewOpen}
                onClick={() => onTogglePreview(!previewOpen)}
              >
                <WebIcon name="sparkleSmall" size={12} />
                <span>{previewOpen ? "Hide brief sync" : "Sync from brief"}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {!readOnly && hasAnything && previewOpen && !allSynced && (
        <div className={styles.syncPreviewBox} aria-label="Sync from brief preview">
          <div className={styles.syncPreviewHead}>
            <strong>Detected from brief</strong>
            <span>Select items to add directly to Live State &amp; Voice Agenda</span>
          </div>

          {extracted.goal && (
            <LucianCheckbox
              disabled={!goalNeedsSync}
              checked={effectiveIncludeGoal}
              onChange={(e) => setIncludeGoal(e.target.checked)}
            >
              <strong>Goal:</strong> {extracted.goal}
              {!goalNeedsSync ? (
                <em className={styles.syncHintTag}> (already set)</em>
              ) : (
                goal.trim() && <em className={styles.syncHintTag}> (replaces current goal)</em>
              )}
            </LucianCheckbox>
          )}

          {extracted.agenda.map((item) => {
            const alreadyIn = existingKeys.has(item.toLowerCase());
            const checked = !alreadyIn && selectedAgenda.includes(item);
            return (
              <LucianCheckbox
                key={item}
                disabled={alreadyIn}
                checked={checked}
                onChange={() => toggleItem(item)}
              >
                {item}
                {alreadyIn && <em className={styles.syncHintTag}> (already in agenda)</em>}
              </LucianCheckbox>
            );
          })}

          <div className={styles.syncPreviewActions}>
            <button
              type="button"
              className={styles.btnPrimary}
              disabled={busy || selectedCount === 0}
              onClick={handleApply}
            >
              Apply to Live Agenda ({selectedCount})
            </button>
            <button
              type="button"
              className={styles.btnGhost}
              onClick={() => onTogglePreview(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function platformSlugFor(platform: string): string {
  return platform === "Google Meet" ? "google_meet" : platform.toLowerCase().replace(/\s+/g, "_");
}

function summarizeKickoffPrompt(raw: string): string {
  const cleaned = stripContextBlocks(raw).trim();
  const replyIdx = cleaned.indexOf(BRIEF_REPLY_SENTINEL);
  if (replyIdx !== -1) {
    const tail = cleaned.slice(replyIdx + BRIEF_REPLY_SENTINEL.length).trim();
    if (tail) return tail;
  }
  if (/^Interview me to build the brief for /i.test(cleaned)) {
    return "Start private brief interview";
  }
  if (/^I just created the shared workspace /i.test(cleaned)) {
    return "Scaffold team brief in shared workspace";
  }
  if (/^Prepare the brief for /i.test(cleaned)) {
    return "Draft & update team brief";
  }
  return cleaned;
}

function CarryoverFromPreviousCard({
  carryover,
  onOpenMeeting,
}: {
  carryover: MeetingCarryover | null;
  onOpenMeeting?: (meetingId: string) => void;
}) {
  const { agendas, busy, readOnly, applyBriefSync } = usePlannedLiveAssistPlan();
  const [appliedCount, setAppliedCount] = useState<number | null>(null);

  useEffect(() => {
    setAppliedCount(null);
  }, [carryover?.sourceMeetingId]);

  if (!carryover) return null;

  const existingKeys = new Set(agendas.map((a) => a.text.trim().toLowerCase()));
  const pendingSuggestions = carryover.agendaSuggestions.filter(
    (item) => !existingKeys.has(item.trim().toLowerCase()),
  );
  const reasonLabel =
    carryover.matchReason === "same-link"
      ? "Recurring link"
      : carryover.matchReason === "same-series"
        ? "Previous in series"
        : "Same attendees";

  const addCarryoverToAgenda = async () => {
    if (readOnly || busy || pendingSuggestions.length === 0) return;
    const requested = pendingSuggestions.length;
    const res = applyBriefSync({ goal: null, agendaItems: pendingSuggestions });
    const outcome = await res.done;
    const saved = outcome.savedAgendaKeys.length;
    if (saved > 0) {
      setAppliedCount(saved);
      if (saved < requested) {
        emitWebToast({
          message: `Added ${saved} of ${requested} carry-over items — ${requested - saved} failed to sync.`,
          tone: "error",
        });
      } else {
        emitWebToast({
          message: outcome.persisted
            ? `Added ${saved} carry-over item${saved === 1 ? "" : "s"} to Draft Agenda.`
            : `Queued ${saved} carry-over item${saved === 1 ? "" : "s"} for Draft Agenda.`,
          tone: "success",
        });
      }
    } else if (outcome.persisted && res.addedCount > 0) {
      emitWebToast({
        message: "Could not sync carry-over items to Live State — saved locally to retry.",
        tone: "error",
      });
    }
  };

  return (
    <div className={styles.carryoverBox} role="region" aria-label="Carry-over from previous meeting">
      <div className={styles.carryoverHead}>
        <div className={styles.carryoverTitleGroup}>
          <span className={styles.carryoverTitle}>
            Carry-over from{" "}
            {onOpenMeeting ? (
              <button
                type="button"
                className={styles.carryoverLink}
                onClick={() => onOpenMeeting(carryover.sourceMeetingId)}
              >
                {carryover.sourceTitle}
              </button>
            ) : (
              <strong>{carryover.sourceTitle}</strong>
            )}
          </span>
          <span className={styles.carryoverReason}>
            {reasonLabel}
            {carryover.sourceWhen ? ` · ${carryover.sourceWhen}` : ""}
          </span>
        </div>
        {!readOnly && carryover.agendaSuggestions.length > 0 && (
          <button
            type="button"
            className={pendingSuggestions.length > 0 ? styles.btnGhost : styles.carryoverDoneBtn}
            disabled={busy || pendingSuggestions.length === 0}
            onClick={() => void addCarryoverToAgenda()}
          >
            <WebIcon name={pendingSuggestions.length > 0 ? "plus" : "check"} size={12} />
            <span>
              {pendingSuggestions.length > 0
                ? `Add ${pendingSuggestions.length} to Draft Agenda`
                : appliedCount
                  ? "Added to agenda"
                  : "In draft agenda"}
            </span>
          </button>
        )}
      </div>

      {carryover.openActions.length > 0 && (
        <div className={styles.carryoverGroup}>
          <span className={styles.carryoverGroupLabel}>
            Unfinished action items ({carryover.openActions.length})
          </span>
          <ul className={styles.carryoverList}>
            {carryover.openActions.map((act, idx) => (
              <li key={idx} className={styles.carryoverItem}>
                <span className={styles.carryoverItemText}>{act.text}</span>
                {(act.owner || act.due) && (
                  <span className={styles.carryoverMeta}>
                    {act.owner ? `@${act.owner}` : ""}
                    {act.owner && act.due ? " · " : ""}
                    {act.due || ""}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {carryover.openQuestions.length > 0 && (
        <div className={styles.carryoverGroup}>
          <span className={styles.carryoverGroupLabel}>
            Unresolved questions ({carryover.openQuestions.length})
          </span>
          <ul className={styles.carryoverList}>
            {carryover.openQuestions.map((q, idx) => (
              <li key={idx} className={styles.carryoverItem}>
                <span className={styles.carryoverItemText}>{q.text}</span>
                <span className={styles.carryoverOpenTag}>Open</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function MeetingPrepWorkspace({
  meeting,
  allMeetings,
  meetingsOnly,
  firstName,
  userEmail,
  autoStartBrief = false,
  onConsumeAutoStartBrief,
  onBack,
  onOpenMeeting,
  onOpenKnowledgeDoc,
  onUpdated,
}: {
  meeting: MeetingMock;
  allMeetings?: readonly MeetingMock[];
  meetingsOnly: boolean;
  firstName: string;
  userEmail?: string;
  autoStartBrief?: boolean;
  onConsumeAutoStartBrief?: () => void;
  onBack: () => void;
  onOpenMeeting?: (meetingId: string) => void;
  onOpenKnowledgeDoc?: (docPath: string, wsSlug?: string) => void;
  onUpdated: () => void;
}) {
  const readOnly = !!meeting.shared;
  const headline = useMemo(() => meeting.title_custom || meeting.title || "Planned meeting", [meeting]);
  const sessionId = `brief-${meeting.id}`;
  const prepScope = prepAskScope(meeting.id);

  // Editable form state synced per meeting ID
  const [title, setTitle] = useState(meeting.title_custom ?? meeting.title ?? "");
  const [meetingUrl, setMeetingUrl] = useState(meeting.meeting_url ?? "");
  const [scheduledAt, setScheduledAt] = useState(meeting.scheduled_at ?? "");
  const [autoJoin, setAutoJoin] = useState(meeting.auto_join !== false);
  const [meetingType, setMeetingType] = useState<MeetingTypePreset>(meeting.meeting_type ?? "general");
  const [savingMeetingType, setSavingMeetingType] = useState(false);
  const [savingField, setSavingField] = useState(false);

  useEffect(() => {
    setMeetingType(meeting.meeting_type ?? "general");
  }, [meeting.id, meeting.meeting_type]);

  const activePreset = useMemo(
    () => MEETING_TYPE_PRESETS.find((p) => p.id === meetingType) ?? MEETING_TYPE_PRESETS[0],
    [meetingType],
  );

  const carryover = useMemo(
    () => extractMeetingCarryover(meeting, allMeetings ?? [], { currentUserEmail: userEmail }),
    [allMeetings, meeting, userEmail],
  );

  const presetPromptClause = activePreset.briefGuidance
    ? ` Meeting template (${activePreset.label}): ${activePreset.briefGuidance}`
    : "";
  const carryoverPromptClause = carryover
    ? ` Carry-over items from the previous meeting:\n${formatCarryoverBriefContext(carryover)}`
    : "";
  const [savedNotice, setSavedNotice] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [denial, setDenial] = useState<ServiceDenialPresentation | null>(null);

  // Shared workspace state
  const [shares, setShares] = useState<Membership[]>([]);
  const [attachedSlots, setAttachedSlots] = useState<Record<string, WorkspaceSlot>>({});
  const [primarySlug, setPrimarySlug] = useState<string>("seed");
  const [rebindOpen, setRebindOpen] = useState(false);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const [inviteLink, setInviteLink] = useState<{ workspaceId: string; url: string } | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);

  // Brief UI state + polling hook (shared per-meeting brief + legacy README fallback vs private brief note)
  const [briefChatStarted, setBriefChatStarted] = useState(false);
  const [syncPreviewOpen, setSyncPreviewOpen] = useState(false);
  const [briefExpanded, setBriefExpanded] = useState(false);

  const {
    sharedBriefState,
    sharedBrief,
    ownBrief,
    ownBriefLoading,
    briefError,
    scheduleBriefRefresh,
  } = useMeetingBriefPolling({
    meetingId: meeting.id,
    nativeId: meeting.native_id,
    workspaceId: meeting.workspace_id,
    headline,
    readOnly,
    meetingsOnly,
    onResetExpanded: () => setBriefExpanded(false),
  });

  // Inline Brief Assistant chat state (powered by shared `useResumableChatStream`)
  const [messages, setMessages] = useState<PrepChatMessage[]>([]);
  const [draft, setDraft] = useState("");

  const mountedRef = useRef(true);
  const activeMeetingIdRef = useRef(meeting.id);
  activeMeetingIdRef.current = meeting.id;
  const submittingBriefReplyRef = useRef(false);
  const activeWorkspaceIdRef = useRef(meeting.workspace_id ?? null);
  activeWorkspaceIdRef.current = meeting.workspace_id ?? null;
  const sendingBotRef = useRef(false);
  const historyRef = useRef<AbortController | null>(null);
  const savedTimerRef = useRef<number | null>(null);
  const messagesRef = useRef<PrepChatMessage[]>(messages);
  messagesRef.current = messages;

  const {
    busy: chatBusy,
    setBusy: setChatBusy,
    phase: chatPhase,
    setPhase: setChatPhase,
    abortRef,
    inflightRef,
    persistedTurnCountRef,
    runStream: runBriefStream,
    respondToApproval: respondToStreamApproval,
    stopStream: stopBriefStream,
    abortPreservingInflight,
  } = useResumableChatStream<PrepChatMessage>({
    setMessages,
    messagesRef,
    rejectedMessage: "Workspace governance rejected changes from this turn.",
    modelFailureFallback: "Model inference failed. Check Settings → AI Models.",
    onCommit: () => {
      notifyBriefChanged();
      scheduleBriefRefresh(true);
      window.dispatchEvent(new Event("tina:tasks-changed"));
    },
    onReply: ({ sawTools, sawCommit }) => {
      if (sawTools || sawCommit) {
        scheduleBriefRefresh(true);
      }
    },
    isScopeStillActive: (expectedMeetingId) => !expectedMeetingId || activeMeetingIdRef.current === expectedMeetingId,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortPreservingInflight();
      historyRef.current?.abort();
      historyRef.current = null;
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, [abortPreservingInflight]);

  // Re-seed editable fields only when meeting ID changes
  useEffect(() => {
    setTitle(meeting.title_custom ?? meeting.title ?? "");
    setMeetingUrl(meeting.meeting_url ?? "");
    setScheduledAt(meeting.scheduled_at ?? "");
    setAutoJoin(meeting.auto_join !== false);
    setInviteLink(null);
    setCopiedInvite(false);
    setRebindOpen(false);
    setCreatingWorkspace(false);
    setNewWorkspaceName("");
    setMoreOpen(false);
    setErr(null);
    setDenial(null);
    setBriefChatStarted(false);
    setSyncPreviewOpen(false);
    setBriefExpanded(false);
  }, [meeting.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Never keep an invite link minted for a different workspace when the meeting is rebound/unbound.
  useEffect(() => {
    setInviteLink((cur) => (cur && cur.workspaceId === (meeting.workspace_id ?? "") ? cur : null));
    setCopiedInvite(false);
  }, [meeting.id, meeting.workspace_id]);

  // Load bindable shared workspaces + personal workspace metadata
  const loadShares = useCallback(() => {
    if (meetingsOnly || readOnly) return;
    void Promise.all([
      listSharedMemberships().catch(() => [] as Membership[]),
      readAttachedWorkspaces().catch(() => ({ active: null, slots: {} as Record<string, WorkspaceSlot> })),
      readActiveSet().catch(() => ({ subject: "", active: [] })),
    ])
      .then(([ms, attached, activeSet]) => {
        if (!mountedRef.current) return;
        setShares(ms.filter((s) => s.role === "owner" || s.role === "contributor"));
        setAttachedSlots(attached.slots ?? {});
        const primary = activeSet.active.find((m) => m.primary)?.slug;
        if (primary) setPrimarySlug(primary);
      })
      .catch(() => undefined);
  }, [meetingsOnly, readOnly]);

  useEffect(() => {
    loadShares();
  }, [loadShares]);

  // Hydrate persisted Brief Assistant session history for this meeting and resume any in-flight turn
  useEffect(() => {
    abortPreservingInflight();
    historyRef.current?.abort();
    historyRef.current = null;
    inflightRef.current = null;
    setMessages([]);
    setDraft("");
    setChatBusy(false);
    setChatPhase(null);
    if (meetingsOnly) return;

    const savedInflight = readScopedInflightTurn(prepScope);
    const matchingInflight = savedInflight && savedInflight.session === sessionId ? savedInflight : null;

    let alive = true;
    const controller = new AbortController();
    historyRef.current = controller;

    void (async () => {
      let hydrated: PrepChatMessage[] = [];
      let historyFailed = false;
      try {
        const raw = await sessionHistory(sessionId, controller.signal);
        if (!alive || controller.signal.aborted) return;
        hydrated = extractSessionTurns(raw)
          .filter((entry) => entry.role === "user" || entry.role === "assistant" || entry.role === "agent")
          .map((entry, idx) => {
            const role: "user" | "agent" = entry.role === "user" ? "user" : "agent";
            return {
              id: `hist-${sessionId}-${idx}`,
              role,
              text: role === "user" ? entry.text : stripContextBlocks(entry.text || ""),
              displayText: role === "user" ? summarizeKickoffPrompt(entry.text) : undefined,
              ...(role === "user" ? {} : hydrateHistoryTurnMeta(entry)),
            };
          });
        persistedTurnCountRef.current = hydrated.length;
      } catch {
        if (!alive || controller.signal.aborted) return;
        historyFailed = true;
      } finally {
        if (historyRef.current === controller) historyRef.current = null;
      }
      if (!alive || controller.signal.aborted) return;

      if (matchingInflight) {
        if (!historyFailed && isInflightCompletedInHistory(hydrated, matchingInflight)) {
          setMessages(hydrated);
          setBriefChatStarted(true);
          writeScopedInflightTurn(prepScope, null);
          scheduleBriefRefresh(true);
          return;
        }
        if (historyFailed) return;
        const hasTrailingUser =
          hydrated.length >= matchingInflight.priorTurnCount + 1 &&
          hydrated[hydrated.length - 1]?.role === "user";
        const initialPartialText = matchingInflight.lastEventId ? matchingInflight.partialText : "";
        const initialPartialThinking = matchingInflight.lastEventId ? (matchingInflight.partialThinking ?? "") : "";
        const initialOps = matchingInflight.lastEventId ? [...matchingInflight.ops] : [];
        const initialToolSteps = matchingInflight.lastEventId ? [...(matchingInflight.toolSteps ?? [])] : [];
        const initialApprovals = matchingInflight.lastEventId ? [...(matchingInflight.approvals ?? [])] : [];
        const agentId = `a-resume-${Date.now()}`;
        setMessages([
          ...hydrated,
          ...(hasTrailingUser
            ? []
            : [
                {
                  id: `u-resume-${Date.now()}`,
                  role: "user" as const,
                  text: matchingInflight.prompt,
                  displayText: matchingInflight.displayPrompt,
                },
              ]),
          {
            id: agentId,
            role: "agent",
            text: initialPartialText,
            ...(initialPartialThinking ? { thinking: initialPartialThinking } : {}),
            ops: [...initialOps],
            ...(initialToolSteps.length > 0 ? { toolSteps: initialToolSteps } : {}),
            approvals: [...initialApprovals],
          },
        ]);
        setBriefChatStarted(true);
        void runBriefStream({
          scopeKey: prepScope,
          session: sessionId,
          agentId,
          prompt: matchingInflight.prompt,
          displayPrompt: matchingInflight.displayPrompt,
          active: matchingInflight.active,
          context: matchingInflight.context,
          research: matchingInflight.research,
          priorTurnCount: matchingInflight.priorTurnCount,
          initialPartialText,
          initialPartialThinking,
          initialOps,
          initialToolSteps,
          initialApprovals,
          resumeTurnId: matchingInflight.turnId,
          resumeStartedAt: matchingInflight.startedAt,
          initialLastEventId: matchingInflight.lastEventId,
        });
        return;
      }

      if (hydrated.length > 0) {
        setMessages(hydrated);
        setBriefChatStarted(true);
      }
    })();

    return () => {
      alive = false;
      controller.abort();
      if (historyRef.current === controller) historyRef.current = null;
    };
  }, [sessionId, prepScope, meetingsOnly, runBriefStream, scheduleBriefRefresh]);

  const markSaved = useCallback(() => {
    setSavedNotice(true);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => {
      savedTimerRef.current = null;
      if (mountedRef.current) setSavedNotice(false);
    }, 2000);
  }, []);

  const patchMeeting = useCallback(
    async (body: Parameters<typeof updatePlannedMeeting>[1]) => {
      if (readOnly) return;
      setSavingField(true);
      setErr(null);
      try {
        await updatePlannedMeeting(meeting.id, body);
        onUpdated();
        markSaved();
      } catch (e) {
        if (mountedRef.current) setErr(presentError(e).headline);
      } finally {
        if (mountedRef.current) setSavingField(false);
      }
    },
    [meeting.id, readOnly, onUpdated, markSaved],
  );

  const selectMeetingType = async (next: MeetingTypePreset) => {
    if (readOnly || savingMeetingType || next === meetingType) return;
    const prev = meetingType;
    setMeetingType(next);
    if (!/^[1-9]\d*$/.test(meeting.id)) return;
    setSavingMeetingType(true);
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(meeting.id)}/annotate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ metadata: { tina_meeting_type: next === "general" ? null : next } }),
      });
      if (!res.ok) throw await readApiFailure(res);
      onUpdated();
      if (mountedRef.current) markSaved();
    } catch (e) {
      if (mountedRef.current) setMeetingType(prev);
      emitWebToast({ message: presentError(e).headline || "Could not update meeting template.", tone: "error" });
    } finally {
      if (mountedRef.current) setSavingMeetingType(false);
    }
  };

  // Send a prompt to the inline Brief Assistant with exact `meetingPrep` grounding
  const sendBriefPrompt = useCallback(
    async (
      rawPrompt: string,
      options?: { displayText?: string; workspaceOverride?: string; focusOverride?: Partial<MeetingFocus> },
    ) => {
      const wirePrompt = rawPrompt.trim();
      if (!wirePrompt || abortRef.current || meetingsOnly) return;

      historyRef.current?.abort();
      historyRef.current = null;

      const priorTurnCount = Math.max(persistedTurnCountRef.current, messagesRef.current.length);
      const displayPrompt = options?.displayText ?? summarizeKickoffPrompt(wirePrompt);
      const userId = `u-${Date.now()}`;
      const agentId = `a-${Date.now() + 1}`;
      setMessages((prev) => [
        ...prev,
        {
          id: userId,
          role: "user",
          text: wirePrompt,
          displayText: options?.displayText,
        },
        { id: agentId, role: "agent", text: "", ops: [], approvals: [] },
      ]);
      setDraft("");

      const workspaceId = options?.workspaceOverride ?? meeting.workspace_id;
      const baseFocus = meetingFocusFor({
        ...meeting,
        title_custom: title.trim() || meeting.title_custom,
        live_status: meeting.live_status ?? "idle",
      });
      const activeFocus: MeetingFocus = {
        ...baseFocus,
        platform: platformSlugFor(meeting.platform),
        ...(meeting.scheduled_at ? { scheduled_at: meeting.scheduled_at } : {}),
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
        ...(options?.focusOverride ?? {}),
      };

      await runBriefStream({
        scopeKey: prepScope,
        session: sessionId,
        agentId,
        prompt: wirePrompt,
        displayPrompt,
        active: activeFocus,
        priorTurnCount,
        context: {
          tz: browserTz() || "UTC",
          surface: { list: "meetings", tab: { kind: "meetingPrep" } },
          focus: activeFocus,
        },
      });
    },
    [meeting, meetingsOnly, prepScope, runBriefStream, sessionId, title],
  );

  const respondToApproval = useCallback(
    (approvalId: string, decision: ToolApprovalDecision) =>
      respondToStreamApproval(approvalId, decision, sessionId, activeMeetingIdRef.current),
    [respondToStreamApproval, sessionId],
  );

  // Canonical Frame-6 Private Brief interview
  const startBriefChat = useCallback(async () => {
    if (meetingsOnly || readOnly || chatBusy) return;
    const targetMeetingId = meeting.id;
    setBusyAction(true);
    setErr(null);
    try {
      const name = title.trim() || headline;
      const nid = meeting.native_id;
      const mounts = (await readActiveSet()).active.filter((mount) => mount.role === "private" && mount.write);
      if (!mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      const mount = ownBrief
        ? mounts.find((m) => m.slug === ownBrief.slug)
        : mounts.find((m) => m.primary) || mounts[0];
      if (!mount) {
        throw new Error("Enable a private writable workspace before starting a private brief.");
      }
      const path = ownBrief?.path || briefNotePath({ meetingId: meeting.id, nativeId: nid });
      const noteId = path.split("/").pop()!.replace(/\.md$/, "");
      const prompt = `Interview me to build the brief for ${JSON.stringify(name)} — ask what you can't know from my records (who's in the room, what I want out of it, what the notetaker should listen for).${presetPromptClause}${carryoverPromptClause} Write the brief at relative path ${JSON.stringify(path)} (full mount path ${JSON.stringify(`${mount.path}/${path}`)}) in my PRIVATE workspace ${JSON.stringify(mount.slug)}. Do not write this private brief into any shared workspace. For a NEW file use frontmatter type: meeting, id: ${JSON.stringify(noteId)}, title: ${JSON.stringify(name)}, and meeting_id: ${meeting.id}. Read the existing file first and preserve user edits and frontmatter; continue it rather than replacing it. Write the note EARLY and fold every detail I provide immediately into the file — do not leave empty placeholder sections or block on web search.`;
      setBriefChatStarted(true);
      await sendBriefPrompt(prompt, {
        displayText: ownBrief ? `Update brief for “${name}”` : `Start brief interview for “${name}”`,
      });
    } catch (e) {
      if (mountedRef.current && activeMeetingIdRef.current === targetMeetingId) setErr(presentError(e).headline);
    } finally {
      if (mountedRef.current) setBusyAction(false);
    }
  }, [carryoverPromptClause, chatBusy, headline, meeting.id, meeting.native_id, meetingsOnly, ownBrief, presetPromptClause, readOnly, sendBriefPrompt, title]);

  // Canonical Shared Workspace per-meeting brief (`kg/entities/meeting/brief-<id>.md`)
  const askForSharedBrief = useCallback(
    async (slug: string) => {
      if (meetingsOnly || chatBusy) return;
      const name = title.trim() || headline;
      const targetPath =
        (sharedBrief && !sharedBrief.isLegacyReadme ? sharedBrief.path : null) ||
        briefNotePath({ meetingId: meeting.id, nativeId: meeting.native_id });
      const noteId = targetPath.split("/").pop()!.replace(/\.md$/, "");
      const legacyNote = sharedBrief?.isLegacyReadme
        ? ` There is also legacy brief content in README.md — carry over any details relevant to ${JSON.stringify(name)} into ${JSON.stringify(targetPath)} and leave README.md untouched as the workspace overview.`
        : "";
      const prompt = `Prepare the brief for ${JSON.stringify(name)} at relative path ${JSON.stringify(targetPath)} in the shared workspace ${JSON.stringify(slug)} (audience = everyone in the workspace; keep private notes out unless I confirm). Include who's attending (research them in our records), objective/goal, what happened last time, open follow-ups, and a suggested agenda.${presetPromptClause}${carryoverPromptClause} For a NEW file use YAML frontmatter type: meeting, id: ${JSON.stringify(noteId)}, title: ${JSON.stringify(name)}, and meeting_id: ${meeting.id}. Read ${JSON.stringify(targetPath)} first if it exists and preserve team edits. Do NOT overwrite README.md.${legacyNote} Ask me what you can't know from records.`;
      setBriefChatStarted(true);
      await sendBriefPrompt(prompt, {
        displayText: sharedBrief
          ? `Update team brief in ${shortWorkspaceLabel(slug)}`
          : `Draft team brief in ${shortWorkspaceLabel(slug)}`,
        workspaceOverride: slug,
      });
    },
    [carryoverPromptClause, chatBusy, headline, meeting.id, meeting.native_id, meetingsOnly, presetPromptClause, sendBriefPrompt, sharedBrief, title],
  );

  const workspaceLabel = useCallback(
    (id: string) => attachedSlots[id]?.name?.trim() || shortWorkspaceLabel(id),
    [attachedSlots],
  );

  const promotableSlots = useMemo(
    () =>
      Object.entries(attachedSlots).filter(
        ([slug, slot]) =>
          slug !== "seed" &&
          slug !== primarySlug &&
          !slot.archived &&
          !shares.some((s) => s.workspace_id === slug),
      ),
    [attachedSlots, primarySlug, shares],
  );

  const bindWorkspaceChoice = async (rawValue: string) => {
    if (busyAction || readOnly || meetingsOnly) return;
    if (!rawValue) {
      if (meeting.workspace_id) {
        await patchMeeting({ workspace_id: null });
        notifyBriefChanged();
      }
      setRebindOpen(false);
      setCreatingWorkspace(false);
      return;
    }
    if (rawValue.startsWith("shared:")) {
      const targetId = rawValue.slice("shared:".length);
      if (targetId && targetId !== meeting.workspace_id) {
        await patchMeeting({ workspace_id: targetId });
        notifyBriefChanged();
      }
      setRebindOpen(false);
      setCreatingWorkspace(false);
      return;
    }
    if (rawValue.startsWith("slot:")) {
      const slug = rawValue.slice("slot:".length);
      if (!slug) return;
      setBusyAction(true);
      setErr(null);
      try {
        const promoted = await shareEnableWorkspace(slug);
        await updatePlannedMeeting(meeting.id, { workspace_id: promoted.workspace_id });
        onUpdated();
        loadShares();
        notifyBriefChanged();
        emitWebToast(`Bound workspace “${workspaceLabel(slug)}”`);
        setRebindOpen(false);
        setCreatingWorkspace(false);
      } catch (e) {
        if (mountedRef.current) setErr(presentError(e).headline);
      } finally {
        if (mountedRef.current) setBusyAction(false);
      }
    }
  };

  const createAndBindNamed = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = newWorkspaceName.trim();
    if (!trimmed || busyAction || readOnly || meetingsOnly) return;
    setBusyAction(true);
    setErr(null);
    try {
      const ws = await createSharedWorkspace(trimmed.slice(0, 60));
      await updatePlannedMeeting(meeting.id, { workspace_id: ws.workspace_id });
      onUpdated();
      loadShares();
      notifyBriefChanged();
      emitWebToast(`Created & bound workspace “${trimmed}”`);
      setNewWorkspaceName("");
      setCreatingWorkspace(false);
      setRebindOpen(false);
    } catch (errValue) {
      if (mountedRef.current) setErr(presentError(errValue).headline);
    } finally {
      if (mountedRef.current) setBusyAction(false);
    }
  };

  // Create shared workspace + bind + scaffold team brief
  const createAndBind = async () => {
    if (meetingsOnly || readOnly || busyAction) return;
    const targetMeetingId = meeting.id;
    setBusyAction(true);
    setErr(null);
    try {
      const name = (title.trim() || headline || "meeting-prep").slice(0, 60);
      const ws = await createSharedWorkspace(name);
      await updatePlannedMeeting(targetMeetingId, { workspace_id: ws.workspace_id });
      onUpdated();
      loadShares();
      notifyBriefChanged();
      emitWebToast(`Created shared workspace “${shortWorkspaceLabel(ws.workspace_id)}”`);
      if (!mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      const carry = ownBrief
        ? ` I already have a brief for this meeting in my own workspace at ${ownBrief.workspacePath}/${ownBrief.path} — carry its content over as the starting brief, then keep improving it.`
        : "";
      const meetingTitle = title.trim() || headline;
      const targetPath = briefNotePath({ meetingId: targetMeetingId, nativeId: meeting.native_id });
      const noteId = targetPath.split("/").pop()!.replace(/\.md$/, "");
      // Avoid leaking private carry-over tasks into a newly created shared workspace.
      const sharedCarryoverClause = "";
      const prompt = `I just created the shared workspace "${ws.workspace_id}" for the meeting "${meetingTitle}" — it is brand-new and exists so the other participants and I can collaborate on this meeting and future team meetings. Write this meeting's team brief at relative path ${JSON.stringify(targetPath)} (with YAML frontmatter type: meeting, id: ${JSON.stringify(noteId)}, title: ${JSON.stringify(meetingTitle)}, meeting_id: ${targetMeetingId}; audience = everyone in the room, so keep my private context out unless I confirm it), keep README.md as a concise workspace overview, and interview me for what you can't know from my records.${presetPromptClause}${sharedCarryoverClause}${carry} Write early and keep updating as we talk — the brief renders live on the meeting page and appears under Meetings in Knowledge.`;
      setBriefChatStarted(true);
      await sendBriefPrompt(prompt, {
        displayText: `Create & scaffold team brief in ${shortWorkspaceLabel(ws.workspace_id)}`,
        workspaceOverride: ws.workspace_id,
      });
    } catch (e) {
      if (mountedRef.current && activeMeetingIdRef.current === targetMeetingId) setErr(presentError(e).headline);
    } finally {
      if (mountedRef.current) setBusyAction(false);
    }
  };

  // Auto-start brief interview when navigated via "Save & draft brief"
  useEffect(() => {
    if (!autoStartBrief || meetingsOnly || readOnly) return;
    onConsumeAutoStartBrief?.();
    if (meeting.workspace_id) {
      void askForSharedBrief(meeting.workspace_id);
    } else {
      void startBriefChat();
    }
  }, [autoStartBrief, meetingsOnly, readOnly, meeting.workspace_id, onConsumeAutoStartBrief, askForSharedBrief, startBriefChat]);

  const shareWorkspace = async () => {
    const targetWorkspaceId = meeting.workspace_id;
    if (!targetWorkspaceId || busyAction) return;
    setBusyAction(true);
    setErr(null);
    try {
      const attendeeEmails = Array.from(
        new Set(
          (meeting.attendees ?? [])
            .map((a) => (a?.email || "").trim().toLowerCase())
            .filter((email) => email.includes("@")),
        ),
      );
      const restricted = attendeeEmails.length > 0;
      const inv = await mintInvite({
        workspace_id: targetWorkspaceId,
        role: "contributor",
        mode: restricted ? "restricted" : "open",
        ...(restricted ? { allowed_emails: attendeeEmails } : {}),
        expires_in_sec: 7 * 86400,
        max_uses: restricted ? Math.max(attendeeEmails.length * 2, 10) : 10,
      });
      if (!mountedRef.current || activeWorkspaceIdRef.current !== targetWorkspaceId) return;
      setInviteLink({ workspaceId: targetWorkspaceId, url: `${window.location.origin}/?invite=${inv.token}` });
    } catch (e) {
      if (mountedRef.current) setErr(presentError(e).headline);
    } finally {
      if (mountedRef.current) setBusyAction(false);
    }
  };

  const sendBotNow = async () => {
    if (busyAction || sendingBotRef.current) return;
    const targetMeetingId = meeting.id;
    const typedUrl = meetingUrl.trim();
    const persistedUrl = (meeting.meeting_url ?? "").trim();
    const urlChanged = typedUrl !== persistedUrl;

    // If the user explicitly typed a non-empty URL, validate it strictly instead of silently
    // falling back to a stale native_id on an invalid link.
    const parsed = typedUrl ? parseMeetingInput(typedUrl) : parseMeetingInput(meeting.native_id || "");
    if (typedUrl && !parsed) {
      setErr("Add a valid Google Meet, Zoom, Teams, Jitsi, or Discord link first.");
      return;
    }
    if (!typedUrl && urlChanged && persistedUrl) {
      setErr("Add a valid Google Meet, Zoom, Teams, Jitsi, or Discord link first.");
      return;
    }
    const targetNativeId = parsed?.native_meeting_id || (!urlChanged ? meeting.native_id : undefined);
    const targetPlatform = parsed?.platform || platformSlugFor(meeting.platform);
    if (!targetNativeId) {
      setErr("Add a valid Google Meet, Zoom, Teams, Jitsi, or Discord link first.");
      return;
    }

    sendingBotRef.current = true;
    setBusyAction(true);
    setErr(null);
    setDenial(null);
    try {
      const urlToSend = parsed
        ? meetingUrlFor(parsed, typedUrl || meeting.native_id || "")
        : meeting.meeting_url || undefined;
      // Persist an edited link onto the planned row BEFORE POST /api/bots so bot spawn claims
      // this planned row in place instead of racing onBlur and creating an orphan duplicate row.
      if (urlChanged && !readOnly && /^[1-9]\d*$/.test(targetMeetingId)) {
        await updatePlannedMeeting(targetMeetingId, { meeting_url: urlToSend || null });
        if (!mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      }
      const r = await fetch("/api/bots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform: targetPlatform,
          native_meeting_id: targetNativeId,
          ...(urlToSend ? { meeting_url: urlToSend } : {}),
          bot_name: defaultBotName(),
        }),
      });
      if (!r.ok) throw await readApiFailure(r, "/api/bots");
      const body = await r.json().catch(() => null);
      if (!mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      const targetId = seedLiveMeetingFromResponse(body);
      onUpdated();
      emitWebToast("TINA bot dispatched to meeting");
      if (targetId && targetId !== targetMeetingId) {
        onOpenMeeting?.(targetId);
      }
    } catch (e) {
      if (!mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      const state = resolveJoinError(e);
      if (state.kind === "denial") setDenial(state.presentation);
      else setErr(state.headline);
    } finally {
      sendingBotRef.current = false;
      if (mountedRef.current) setBusyAction(false);
    }
  };

  const deletePlan = async () => {
    if (readOnly || busyAction) return;
    if (typeof window !== "undefined" && !window.confirm("Delete this planned meeting?")) return;
    setBusyAction(true);
    setErr(null);
    try {
      await deletePlannedMeeting(meeting.id);
      writePlannedLiveAssistDraft(meeting.id, EMPTY_LIVE_ASSIST_DRAFT);
      clearBriefAutoSyncLedger(meeting.id);
      refreshMeetings();
      notifyBriefChanged();
      onBack();
    } catch (e) {
      if (mountedRef.current) {
        setErr(presentError(e).headline);
        setBusyAction(false);
      }
    }
  };

  const handleBriefFollowUp = useCallback(
    async (prompt: string): Promise<boolean> => {
      const clean = prompt.trim();
      if (!clean || chatBusy || readOnly || busyAction) return false;
      await sendBriefPrompt(clean, { displayText: clean });
      return true;
    },
    [busyAction, chatBusy, readOnly, sendBriefPrompt],
  );

  const submitBriefReply = useCallback(
    async (rawInput: string): Promise<boolean> => {
      const userText = rawInput.trim();
      if (!userText || chatBusy || readOnly || submittingBriefReplyRef.current) return false;
      if (/^\/ui(?:\s|$)/i.test(userText)) {
        const rest = userText.replace(/^\/ui\b/i, "").trim();
        if (!rest) {
          emitWebToast({ message: "Add a topic after /ui (e.g. /ui meeting brief overview).", tone: "error" });
          return false;
        }
        submittingBriefReplyRef.current = true;
        try {
          await sendBriefPrompt(userText, { displayText: userText });
          return true;
        } finally {
          submittingBriefReplyRef.current = false;
        }
      }
      submittingBriefReplyRef.current = true;
      try {
        const targetMeetingId = meeting.id;
        const name = title.trim() || headline;
        if (meeting.workspace_id) {
          const targetPath =
            (sharedBrief && !sharedBrief.isLegacyReadme ? sharedBrief.path : null) ||
            briefNotePath({ meetingId: meeting.id, nativeId: meeting.native_id });
          const noteId = targetPath.split("/").pop()!.replace(/\.md$/, "");
          const legacyNote = sharedBrief?.isLegacyReadme
            ? ` Also read any relevant legacy context in README.md and fold it into ${JSON.stringify(targetPath)} without overwriting README.md.`
            : "";
          const wirePrompt = [
            `Update the team brief at ${JSON.stringify(targetPath)} in the shared workspace ${JSON.stringify(meeting.workspace_id)} immediately with ALL details I just provided below.`,
            `Read ${JSON.stringify(targetPath)} first (or create it with YAML frontmatter type: meeting, id: ${JSON.stringify(noteId)}, title: ${JSON.stringify(name)}, meeting_id: ${meeting.id} if missing), preserve team edits, do NOT overwrite README.md, and write/update the complete structured brief (Objective, Attendees, Agenda, Key Points, Action Items & Deadlines) right now — do NOT leave empty placeholder headings and do NOT block or wait on web search.${legacyNote}`,
            `Reply in the exact language of my message below summarizing what you updated.`,
            "",
            BRIEF_REPLY_SENTINEL,
            userText,
          ].join("\n");
          void sendBriefPrompt(wirePrompt, { displayText: userText });
          return true;
        }
        const targetPath = ownBrief?.path || briefNotePath({ meetingId: meeting.id, nativeId: meeting.native_id });
        let targetSlug = ownBrief?.slug || "";
        if (!targetSlug) {
          try {
            const mounts = (await readActiveSet()).active.filter((mount) => mount.role === "private" && mount.write);
            if (!mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return false;
            const resolvedMount = mounts.find((m) => m.primary) || mounts[0];
            targetSlug = resolvedMount?.slug || "";
          } catch {
            if (!mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return false;
          }
        }
        if (!targetSlug) {
          setErr("Enable a private writable workspace before updating a private brief.");
          return false;
        }
        const noteId = targetPath.split("/").pop()!.replace(/\.md$/, "");
        const wirePrompt = [
          `Update the meeting brief at ${JSON.stringify(targetPath)} in my private workspace ${JSON.stringify(targetSlug)} immediately with ALL details I just provided below.`,
          `Read the existing file first (or create it with YAML frontmatter type: meeting, id: ${JSON.stringify(noteId)}, title: ${JSON.stringify(name)}, meeting_id: ${meeting.id} if missing), keep valid frontmatter, and write/update the complete structured brief (Objective, Attendees, Agenda, Key Points to Listen For, Deadlines & Specific Tasks) right now — do NOT leave empty placeholder headings and do NOT block or wait on web search.`,
          `Reply in the exact language of my message below summarizing what you updated.`,
          "",
          BRIEF_REPLY_SENTINEL,
          userText,
        ].join("\n");
        setBriefChatStarted(true);
        void sendBriefPrompt(wirePrompt, { displayText: userText });
        return true;
      } finally {
        submittingBriefReplyRef.current = false;
      }
    },
    [chatBusy, headline, meeting.id, meeting.native_id, meeting.workspace_id, ownBrief, readOnly, sendBriefPrompt, sharedBrief, title],
  );

  const copyInvite = async () => {
    if (!inviteLink || inviteLink.workspaceId !== (meeting.workspace_id ?? "")) return;
    try {
      await navigator.clipboard.writeText(inviteLink.url);
      setCopiedInvite(true);
      emitWebToast("Workspace invite link copied");
      window.setTimeout(() => setCopiedInvite(false), 1800);
    } catch {
      /* ignore clipboard error */
    }
  };

  const parsedLink = useMemo(() => parseMeetingInput(meetingUrl), [meetingUrl]);
  const hasDetectedLink = !!(meeting.native_id || parsedLink);
  const ensureRow = useCallback(async () => meeting.id, [meeting.id]);

  const activeBriefText = meeting.workspace_id ? sharedBrief?.text ?? null : ownBrief?.text ?? null;
  const extractedBrief = useMemo(
    () => extractBriefGoalAndAgenda(activeBriefText),
    [activeBriefText],
  );
  const hasBrief = Boolean(activeBriefText);
  const platformLabel =
    meeting.platform && meeting.platform.toLowerCase() !== "unknown"
      ? meeting.platform
      : hasDetectedLink
        ? "Link ready"
        : "Draft · Add link to join";

  const openBriefSync = useCallback(() => {
    setSyncPreviewOpen(true);
    document
      .querySelector('[data-testid="live-agenda-card"]')
      ?.scrollIntoView?.({ behavior: "smooth", block: "center" });
  }, []);

  return (
    <div
      className={`${styles.shell} ${meetingsOnly ? styles.shellSingle : ""}`}
      data-testid="meeting-prep-workspace"
    >
      {/* ── Left / Main Prep Stage ────────────────────────────────────────── */}
      <div className={styles.mainScroll}>
        <PlannedLiveAssistProvider
          meetingId={meeting.id}
          draftKey={meeting.id}
          readOnly={readOnly}
          ensureRow={ensureRow}
        >
          <div className={styles.mainInner}>
            {/* Rung 1: Borderless Header + Connected Lucian #444 Readiness Stepper */}
            <header className={styles.prepHeader}>
              <div className={styles.headerTop}>
                <div className={styles.headerTitleCol}>
                  {readOnly ? (
                    <h1 className={styles.titleReadonly}>{headline}</h1>
                  ) : (
                    <input
                      type="text"
                      className={styles.titleInput}
                      aria-label="Meeting title"
                      placeholder="What is this meeting about?"
                      value={title}
                      disabled={busyAction}
                      onChange={(e) => setTitle(e.target.value)}
                      onBlur={() => {
                        const next = title.trim();
                        if ((meeting.title_custom ?? meeting.title ?? "") !== next) {
                          void patchMeeting({ title: next || null });
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) e.currentTarget.blur();
                      }}
                    />
                  )}
                  <div className={styles.statusRow}>
                    <span
                      className={`${styles.saveIndicator} ${savedNotice ? styles.saveIndicatorSaved : ""}`}
                      role="status"
                    >
                      {savingField ? "Saving…" : savedNotice ? "Saved" : platformLabel}
                    </span>
                    {readOnly && <span className={styles.schedulePill}>Shared with you</span>}
                  </div>
                </div>

                {!readOnly && (
                  <div className={styles.headerActions}>
                    <button
                      type="button"
                      className={styles.btnPrimary}
                      disabled={busyAction || !hasDetectedLink}
                      title={hasDetectedLink ? "Send TINA bot now" : "Add a valid meeting link first"}
                      onClick={() => void sendBotNow()}
                    >
                      <WebIcon name="play" size={13} />
                      <span>Send bot now</span>
                    </button>
                    <button
                      type="button"
                      className={styles.btnIcon}
                      aria-label="More meeting actions"
                      aria-expanded={moreOpen}
                      onClick={() => setMoreOpen((v) => !v)}
                    >
                      <WebIcon name="moreHorizontal" size={15} />
                    </button>
                  </div>
                )}
              </div>

              <div className={styles.stepperBand}>
                <PrepReadinessBar
                  meetingId={meeting.id}
                  hasDetectedLink={hasDetectedLink}
                  hasBrief={hasBrief}
                  meetingsOnly={meetingsOnly}
                  readOnly={readOnly}
                  extractedBrief={extractedBrief}
                  onOpenSyncPreview={openBriefSync}
                />
              </div>

              {moreOpen && !readOnly && (
                <div className={styles.subRow}>
                  {meeting.workspace_id && (
                    <button
                      type="button"
                      className={styles.btnGhost}
                      disabled={busyAction}
                      onClick={() => {
                        void patchMeeting({ workspace_id: null });
                        setMoreOpen(false);
                        notifyBriefChanged();
                      }}
                    >
                      Unbind shared workspace
                    </button>
                  )}
                  <button
                    type="button"
                    className={`${styles.btnGhost} ${styles.btnDanger}`}
                    disabled={busyAction}
                    onClick={() => void deletePlan()}
                  >
                    <WebIcon name="trash" size={13} />
                    <span>Delete meeting plan</span>
                  </button>
                </div>
              )}
            </header>

            {meeting.auto_join_error && (
              <div className={styles.errorAlert} role="alert">
                <WebIcon name="alertTriangle" size={15} />
                <span>Auto-join failed: {meeting.auto_join_error}</span>
              </div>
            )}

            {/* Rung 2: Compact Hairline Property Sheet (Link · Time · Space · People) */}
            <section className={styles.setupSheet} aria-label="Meeting details">
              <div className={styles.propRow}>
                <label className={styles.propKey} htmlFor={`prep-link-${meeting.id}`}>
                  <WebIcon name="link" size={14} />
                  <span>Meeting link</span>
                </label>
                <div className={styles.propVal}>
                  <div className={styles.propInputWrap}>
                    <input
                      id={`prep-link-${meeting.id}`}
                      type="url"
                      className={styles.fieldInput}
                      value={meetingUrl}
                      disabled={readOnly || busyAction}
                      placeholder="https://meet.google.com/abc-defg-hij"
                      onChange={(e) => setMeetingUrl(e.target.value)}
                      onBlur={() => {
                        const next = meetingUrl.trim();
                        if ((meeting.meeting_url ?? "") !== next) {
                          void patchMeeting({ meeting_url: next || null });
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) e.currentTarget.blur();
                      }}
                    />
                    {hasDetectedLink && (
                      <span className={styles.detectedPill}>
                        <WebIcon name="check" size={11} />
                        <span>Detected</span>
                      </span>
                    )}
                    {meeting.meeting_url && (
                      <a
                        className={styles.inlineLink}
                        href={meeting.meeting_url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <span>Open link</span>
                        <WebIcon name="externalLink" size={12} />
                      </a>
                    )}
                  </div>
                  {!readOnly && (
                    <div className={styles.propMetaRight}>
                      <AutoJoinCheckbox
                        checked={autoJoin}
                        disabled={busyAction}
                        scheduledAt={scheduledAt}
                        onChange={(checked) => {
                          setAutoJoin(checked);
                          void patchMeeting({ auto_join: checked });
                        }}
                      />
                      {!hasDetectedLink && <span className={styles.helperMuted}>(needs a link)</span>}
                    </div>
                  )}
                </div>
              </div>

              <div className={`${styles.propRow} ${styles.propRowTop}`}>
                <label className={styles.propKey} htmlFor={`prep-time-${meeting.id}`}>
                  <WebIcon name="clock" size={14} />
                  <span>Scheduled time</span>
                </label>
                <div className={styles.propVal}>
                  <div className={styles.pickerSlot}>
                    <DateTimePicker
                      id={`prep-time-${meeting.id}`}
                      value={scheduledAt}
                      disabled={readOnly || busyAction}
                      onChange={(iso) => {
                        setScheduledAt(iso);
                        void patchMeeting({ scheduled_at: iso });
                      }}
                    />
                  </div>
                  <div className={styles.propMetaRight}>
                    <span
                      className={`${styles.schedulePill} ${scheduledAt ? styles.schedulePillActive : ""}`}
                      title={
                        scheduledAt
                          ? "Auto-joins when meeting starts"
                          : "No schedule set. Send bot whenever ready."
                      }
                    >
                      {scheduledAt ? "Scheduled" : "Immediate join"}
                    </span>
                    {!readOnly && scheduledAt && (
                      <button
                        type="button"
                        className={styles.clearTimeBtn}
                        onClick={() => {
                          setScheduledAt("");
                          void patchMeeting({ scheduled_at: null });
                        }}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className={styles.propRow}>
                <span className={styles.propKey}>
                  <WebIcon name="layers" size={14} />
                  <span>Workspace</span>
                </span>
                <div className={styles.propVal}>
                  {!readOnly && !meetingsOnly ? (
                    <>
                      <button
                        type="button"
                        className={`${styles.workspaceValue} ${styles.workspaceValueButton} ${meeting.workspace_id ? styles.workspaceValueShared : ""}`}
                        title={meeting.workspace_id || "My Space · Private"}
                        aria-expanded={rebindOpen}
                        aria-label="Choose meeting workspace"
                        onClick={() => {
                          setRebindOpen((v) => !v);
                          setCreatingWorkspace(false);
                        }}
                      >
                        <span>{meeting.workspace_id ? workspaceLabel(meeting.workspace_id) : "My Space · Private"}</span>
                      </button>
                      <button
                        type="button"
                        className={styles.btnGhost}
                        disabled={busyAction}
                        onClick={() => {
                          setRebindOpen((v) => !v);
                          setCreatingWorkspace(false);
                        }}
                      >
                        {rebindOpen ? "Close" : "Change"}
                      </button>
                    </>
                  ) : meeting.workspace_id ? (
                    <span
                      className={`${styles.workspaceValue} ${styles.workspaceValueShared}`}
                      title={meeting.workspace_id}
                    >
                      <span>{workspaceLabel(meeting.workspace_id)}</span>
                    </span>
                  ) : (
                    <span className={styles.workspaceValue}>My Space · Private</span>
                  )}

                  {!readOnly && !meetingsOnly && meeting.workspace_id && (
                    <div className={styles.propMetaRight}>
                      <button
                        type="button"
                        className={styles.btnGhost}
                        disabled={busyAction}
                        onClick={() => void shareWorkspace()}
                      >
                        <WebIcon name="share" size={13} />
                        <span>
                          Share with attendees
                          {(meeting.attendees?.length ?? 0) > 0 ? ` (${meeting.attendees!.length})` : ""}
                        </span>
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {rebindOpen && !readOnly && !meetingsOnly && (
                <div className={styles.sheetDrawer} aria-label="Workspace selector">
                  <select
                    aria-label="Select workspace"
                    value={meeting.workspace_id ? `shared:${meeting.workspace_id}` : ""}
                    disabled={busyAction}
                    className={styles.selectInput}
                    onChange={(e) => void bindWorkspaceChoice(e.target.value)}
                  >
                    <option value="">My Space · Private</option>
                    {meeting.workspace_id && !shares.some((s) => s.workspace_id === meeting.workspace_id) && (
                      <option value={`shared:${meeting.workspace_id}`}>{workspaceLabel(meeting.workspace_id)}</option>
                    )}
                    {shares.length > 0 && (
                      <optgroup label="Shared workspaces">
                        {shares.map((s) => (
                          <option key={s.workspace_id} value={`shared:${s.workspace_id}`}>
                            {workspaceLabel(s.workspace_id)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {promotableSlots.length > 0 && (
                      <optgroup label="Your other workspaces (enables sharing)">
                        {promotableSlots.map(([slug, slot]) => (
                          <option key={slug} value={`slot:${slug}`}>
                            {slot.name?.trim() || shortWorkspaceLabel(slug)}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                  {!creatingWorkspace ? (
                    <button
                      type="button"
                      className={styles.btnGhost}
                      disabled={busyAction}
                      onClick={() => {
                        setNewWorkspaceName("");
                        setCreatingWorkspace(true);
                      }}
                    >
                      + New workspace
                    </button>
                  ) : (
                    <form className={styles.inlineCreateForm} onSubmit={(e) => void createAndBindNamed(e)}>
                      <input
                        type="text"
                        aria-label="New workspace name"
                        placeholder="Workspace name…"
                        maxLength={60}
                        value={newWorkspaceName}
                        disabled={busyAction}
                        className={styles.workspaceNameInput}
                        onChange={(e) => setNewWorkspaceName(e.target.value)}
                        autoFocus
                      />
                      <button
                        type="submit"
                        className={styles.btnPrimary}
                        disabled={busyAction || !newWorkspaceName.trim()}
                      >
                        Create &amp; select
                      </button>
                      <button
                        type="button"
                        className={styles.btnGhost}
                        disabled={busyAction}
                        onClick={() => {
                          setCreatingWorkspace(false);
                          setNewWorkspaceName("");
                        }}
                      >
                        Cancel
                      </button>
                    </form>
                  )}
                </div>
              )}

              {inviteLink && inviteLink.workspaceId === (meeting.workspace_id ?? "") && (
                <div className={styles.sheetDrawer}>
                  <LucianCopyInvite
                    value={inviteLink.url}
                    copied={copiedInvite}
                    onClick={() => void copyInvite()}
                  />
                </div>
              )}

              <div className={`${styles.propRow} ${styles.propRowTop}`} aria-label="Meeting template">
                <span className={styles.propKey}>
                  <WebIcon name="sparkleSmall" size={14} />
                  <span>Template</span>
                </span>
                <div className={styles.presetBlock}>
                  <div className={styles.presetPills} role="group" aria-label="Meeting type preset">
                    {MEETING_TYPE_PRESETS.map((preset) => {
                      const active = preset.id === meetingType;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          className={`${styles.presetPill} ${active ? styles.presetPillActive : ""}`}
                          aria-pressed={active}
                          disabled={readOnly || savingMeetingType}
                          title={preset.hint}
                          onClick={() => void selectMeetingType(preset.id)}
                        >
                          {preset.shortLabel}
                        </button>
                      );
                    })}
                  </div>
                  <span className={styles.presetHint}>{activePreset.hint}</span>
                </div>
              </div>

              {(meeting.attendees?.length ?? 0) > 0 && (
                <div className={`${styles.propRow} ${styles.propRowTop}`} aria-label="Attendees">
                  <span className={styles.propKey}>
                    <WebIcon name="users" size={14} />
                    <span>Attendees ({meeting.attendees!.length})</span>
                  </span>
                  <div className={styles.attendeesList}>
                    {meeting.attendees!.map((a) => {
                      const display = a.name || a.email;
                      const initials = (
                        a.name
                          ? a.name
                              .split(/\s+/)
                              .map((w) => w[0])
                              .slice(0, 2)
                              .join("")
                          : a.email.slice(0, 2)
                      ).toUpperCase();
                      const declined = a.partstat === "declined";
                      return (
                        <span
                          key={a.email}
                          title={a.email + (a.partstat ? ` (${a.partstat})` : "")}
                          className={`${styles.attendeeChip} ${declined ? styles.attendeeDeclined : ""}`}
                        >
                          <span className={styles.attendeeInitials}>{initials}</span>
                          <span>{display}</span>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>

            {/* Rung 3A: Editorial Meeting Brief Section */}
            {!meetingsOnly && (
              <section
                className={`${styles.briefStage} ${
                  (!meeting.workspace_id && !ownBrief) || (meeting.workspace_id && !sharedBrief)
                    ? styles.briefStageEmpty
                    : ""
                }`}
                aria-label="Meeting brief"
                data-testid="meeting-brief-stage"
              >
                {meeting.workspace_id ? (
                  sharedBriefState === "loading" && !sharedBrief ? (
                    <div className={styles.briefProgressBanner}>
                      <div className={styles.briefProgressLeft}>
                        <span className={styles.pulseDot} aria-hidden="true" />
                        <span className={styles.briefLead}>Checking team brief in workspace…</span>
                      </div>
                    </div>
                  ) : sharedBrief ? (
                    <>
                      <div className={styles.briefDocHead}>
                        <span className={styles.briefDocSource} title={sharedBrief.path}>
                          <span className={styles.briefDocMark} aria-hidden="true">
                            <WebIcon name="bookOpen" size={14} />
                          </span>
                          <span className={styles.briefDocTitleGroup}>
                            <span className={styles.briefDocTitle}>Team brief</span>
                            <span className={styles.briefDocMeta}>
                              {shortWorkspaceLabel(meeting.workspace_id)} / {sharedBrief.path}
                              {sharedBrief.isLegacyReadme ? " (legacy)" : ""}
                            </span>
                          </span>
                        </span>
                        <div className={styles.briefDocActions}>
                          <button
                            type="button"
                            className={styles.btnIcon}
                            title="Refresh brief"
                            aria-label="Refresh brief"
                            onClick={() => scheduleBriefRefresh(true)}
                          >
                            <WebIcon name="refresh" size={13} />
                          </button>
                          <BriefHeaderSyncButton
                            extracted={extractedBrief}
                            onOpenSyncPreview={openBriefSync}
                          />
                          {onOpenKnowledgeDoc && (
                            <button
                              type="button"
                              className={styles.btnGhost}
                              onClick={() => onOpenKnowledgeDoc(sharedBrief.path, meeting.workspace_id!)}
                            >
                              <WebIcon name="externalLink" size={13} />
                              <span>Open in Knowledge</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className={styles.btnGhost}
                            disabled={chatBusy}
                            onClick={() => void askForSharedBrief(meeting.workspace_id!)}
                          >
                            <WebIcon name="sparkleSmall" size={13} />
                            <span>Update via chat</span>
                          </button>
                        </div>
                      </div>
                      {(() => {
                        const cleanShared = stripYamlFrontmatter(sharedBrief.text);
                        const collapsible =
                          cleanShared.length > 900 || cleanShared.split("\n").length > 14;
                        return (
                          <>
                            <div
                              className={`${styles.briefBodyWrap} ${collapsible && !briefExpanded ? styles.briefBodyCollapsed : ""}`}
                            >
                              <div className={styles.briefDocBody}>
                                <Markdown>{cleanShared}</Markdown>
                              </div>
                            </div>
                            {collapsible && (
                              <div className={styles.briefExpandRow}>
                                <button
                                  type="button"
                                  className={styles.btnGhost}
                                  aria-expanded={briefExpanded}
                                  onClick={() => setBriefExpanded((v) => !v)}
                                >
                                  <span>{briefExpanded ? "Collapse brief" : "Show full brief"}</span>
                                </button>
                              </div>
                            )}
                          </>
                        );
                      })()}
                    </>
                  ) : (
                    <div className={styles.briefEmptyInner}>
                      <div className={styles.briefEmptyHead}>
                        <span className={styles.briefBadgeIcon} aria-hidden="true">
                          <WebIcon name="fileText" size={18} />
                        </span>
                        <div className={styles.briefEmptyCopy}>
                          <h2 className={styles.briefTitle}>No brief yet</h2>
                          <p className={styles.briefLead}>
                            Draft a team-facing brief in{" "}
                            <strong>{shortWorkspaceLabel(meeting.workspace_id)}</strong> with attendee
                            context, previous notes, open follow-ups, and a suggested agenda.
                          </p>
                        </div>
                      </div>
                      <div className={styles.briefActions}>
                        <button
                          type="button"
                          className={styles.btnAccent}
                          disabled={busyAction || chatBusy}
                          onClick={() => void askForSharedBrief(meeting.workspace_id!)}
                        >
                          <WebIcon name="sparkleSmall" size={14} />
                          <span>Draft the brief</span>
                        </button>
                        <button
                          type="button"
                          className={styles.btnGhost}
                          onClick={() => scheduleBriefRefresh(true)}
                        >
                          <WebIcon name="refresh" size={13} />
                          <span>Check again</span>
                        </button>
                      </div>
                    </div>
                  )
                ) : readOnly ? (
                  <div className={styles.briefEmptyInner}>
                    <p className={styles.briefLead}>No shared workspace is bound to this meeting yet.</p>
                  </div>
                ) : ownBrief ? (
                  <>
                    <div className={styles.briefDocHead}>
                      <span className={styles.briefDocSource} title={ownBrief.path}>
                        <span className={styles.briefDocMark} aria-hidden="true">
                          <WebIcon name="fileText" size={14} />
                        </span>
                        <span className={styles.briefDocTitleGroup}>
                          <span className={styles.briefDocTitle}>Your brief for this meeting</span>
                          <span className={styles.briefDocMeta}>My Space</span>
                        </span>
                      </span>
                      <div className={styles.briefDocActions}>
                        <button
                          type="button"
                          className={styles.btnIcon}
                          title="Refresh brief"
                          aria-label="Refresh brief"
                          onClick={() => scheduleBriefRefresh(true)}
                        >
                          <WebIcon name="refresh" size={13} />
                        </button>
                        <BriefHeaderSyncButton
                          extracted={extractedBrief}
                          onOpenSyncPreview={openBriefSync}
                        />
                        {onOpenKnowledgeDoc && (
                          <button
                            type="button"
                            className={styles.btnGhost}
                            onClick={() => onOpenKnowledgeDoc(ownBrief.path, ownBrief.slug)}
                          >
                            <WebIcon name="externalLink" size={13} />
                            <span>Open in Knowledge</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className={styles.btnGhost}
                          disabled={chatBusy}
                          onClick={() => void startBriefChat()}
                        >
                          <WebIcon name="sparkleSmall" size={13} />
                          <span>Update via chat</span>
                        </button>
                      </div>
                    </div>
                    {(() => {
                      const cleanOwn = stripYamlFrontmatter(ownBrief.text);
                      const collapsible =
                        cleanOwn.length > 900 || cleanOwn.split("\n").length > 14;
                      return (
                        <>
                          <div
                            className={`${styles.briefBodyWrap} ${collapsible && !briefExpanded ? styles.briefBodyCollapsed : ""}`}
                          >
                            <div className={styles.briefDocBody}>
                              <Markdown>{cleanOwn}</Markdown>
                            </div>
                          </div>
                          {collapsible && (
                            <div className={styles.briefExpandRow}>
                              <button
                                type="button"
                                className={styles.btnGhost}
                                aria-expanded={briefExpanded}
                                onClick={() => setBriefExpanded((v) => !v)}
                              >
                                <span>{briefExpanded ? "Collapse brief" : "Show full brief"}</span>
                              </button>
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </>
                ) : briefChatStarted || chatBusy ? (
                  <div className={styles.briefProgressBanner} role="status">
                    <div className={styles.briefProgressLeft}>
                      <span className={styles.pulseDot} aria-hidden="true" />
                      <div className={styles.briefEmptyCopy}>
                        <strong className={styles.briefTitle}>Brief interview in progress</strong>
                        <span className={styles.briefLead}>
                          Your brief renders live here as soon as TINA writes it in your workspace.
                        </span>
                      </div>
                    </div>
                    <div className={styles.briefActions}>
                      <button
                        type="button"
                        className={styles.btnGhost}
                        onClick={() => scheduleBriefRefresh(true)}
                      >
                        <WebIcon name="refresh" size={13} />
                        <span>Check now</span>
                      </button>
                      <button
                        type="button"
                        className={styles.btnGhost}
                        disabled={busyAction || chatBusy}
                        onClick={() => void createAndBind()}
                      >
                        Create shared workspace
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className={styles.briefEmptyInner}>
                    <div className={styles.briefEmptyHead}>
                      <span className={styles.briefBadgeIcon} aria-hidden="true">
                        <WebIcon name="sparkleSmall" size={18} />
                      </span>
                      <div className={styles.briefEmptyCopy}>
                        <h2 className={styles.briefTitle}>
                          {ownBriefLoading ? "Checking brief…" : "No brief yet"}
                        </h2>
                        <p className={styles.briefLead}>
                          A brief helps TINA prepare: who&rsquo;s in the room, what you want from the
                          meeting, and what the notetaker should listen for.
                        </p>
                      </div>
                    </div>

                    <div className={styles.briefModes}>
                      <div className={styles.briefModeCol}>
                        <strong>Brief chat (Private)</strong>
                        Interviews you on the right and saves the brief in your own workspace, reused
                        across recurring calls.
                      </div>
                      <div className={styles.briefModeCol}>
                        <strong>Shared workspace (Team)</strong>
                        Creates a shared space so invited attendees can read the brief and live
                        transcript together.
                      </div>
                    </div>

                    <div className={styles.briefActions}>
                      <button
                        type="button"
                        className={styles.btnAccent}
                        disabled={busyAction || chatBusy}
                        onClick={() => void startBriefChat()}
                      >
                        <WebIcon name="tinaAsk" size={14} />
                        <span>Start brief chat</span>
                      </button>
                      <button
                        type="button"
                        className={styles.btnGhost}
                        disabled={busyAction || chatBusy}
                        onClick={() => void createAndBind()}
                      >
                        <WebIcon name="users" size={14} />
                        <span>Create shared workspace</span>
                      </button>
                      {(shares.length > 0 || promotableSlots.length > 0) && (
                        <select
                          aria-label="Bind an existing workspace"
                          value=""
                          disabled={busyAction}
                          className={styles.selectInput}
                          onChange={(e) => {
                            if (e.target.value) {
                              void bindWorkspaceChoice(e.target.value);
                            }
                          }}
                        >
                          <option value="" disabled>
                            Bind an existing workspace…
                          </option>
                          {shares.map((s) => (
                            <option key={s.workspace_id} value={`shared:${s.workspace_id}`}>
                              {workspaceLabel(s.workspace_id)}
                            </option>
                          ))}
                          {promotableSlots.map(([slug, slot]) => (
                            <option key={slug} value={`slot:${slug}`}>
                              {slot.name?.trim() || shortWorkspaceLabel(slug)}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* 6. Live Assist Goal & Draft Agenda */}
            <section
              className={styles.planCard}
              aria-label="Meeting goal and draft agenda"
              data-testid="live-agenda-card"
            >
              <BriefToLiveAgendaSync
                meetingId={meeting.id}
                extracted={extractedBrief}
                allowAutoSync={!(meeting.workspace_id && sharedBrief?.isLegacyReadme)}
                previewOpen={syncPreviewOpen}
                onTogglePreview={setSyncPreviewOpen}
              />
              <CarryoverFromPreviousCard carryover={carryover} onOpenMeeting={onOpenMeeting} />
              <PlannedLiveAssistGoal />
              <PlannedLiveAssistAgenda />
            </section>

            {denial && <ServiceDenialPanel presentation={denial} onRetry={() => void sendBotNow()} />}
            {err && (
              <div className={styles.errorAlert} role="alert">
                <WebIcon name="alertTriangle" size={15} />
                <span>{err}</span>
              </div>
            )}
            {briefError && (
              <div className={styles.errorAlert} role="alert">
                <WebIcon name="alertTriangle" size={15} />
                <span>{briefError}</span>
              </div>
            )}
          </div>
        </PlannedLiveAssistProvider>
      </div>

      {/* ── Right Rail: Live Brief Assistant Chat ─────────────────────────── */}
      {!meetingsOnly && (
        <BriefAssistantRail
          meetingId={meeting.id}
          workspaceId={meeting.workspace_id}
          firstName={firstName}
          headline={headline}
          hasOwnBrief={Boolean(ownBrief)}
          hasSharedBrief={Boolean(sharedBrief)}
          readOnly={readOnly}
          busyAction={busyAction}
          chatBusy={chatBusy}
          chatPhase={chatPhase}
          messages={messages}
          draft={draft}
          onDraftChange={setDraft}
          onStartPrimaryBrief={() =>
            meeting.workspace_id
              ? void askForSharedBrief(meeting.workspace_id)
              : void startBriefChat()
          }
          onResearchAttendees={() =>
            void sendBriefPrompt(
              `Research the attendees and prior context in my knowledge base for "${headline}" and summarize what I should know before the meeting.`,
              { displayText: "Research attendees & past context" },
            )
          }
          onSuggestAgenda={() =>
            void sendBriefPrompt(
              `Suggest a focused 30-minute agenda and 3 key questions for "${headline}".${presetPromptClause}${carryoverPromptClause}`,
              { displayText: "Suggest a focused agenda" },
            )
          }
          onSubmitReply={submitBriefReply}
          onFollowUp={handleBriefFollowUp}
          onWorkspaceMutated={() => {
            notifyBriefChanged();
            scheduleBriefRefresh(true);
            window.dispatchEvent(new Event("tina:tasks-changed"));
          }}
          onStop={() => stopBriefStream(prepScope)}
          onRetryPrompt={(prompt, displayText) => void sendBriefPrompt(prompt, { displayText })}
          onApprovalDecision={(id, decision) => void respondToApproval(id, decision)}
        />
      )}
    </div>
  );
}
