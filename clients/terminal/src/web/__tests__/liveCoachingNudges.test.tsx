/** Phase 1 unit tests: bilingual pace thresholds, pure live coaching nudges evaluator,
 *  rate-limiting/cooldown/mute prefs, edge cases from adversarial review, and MeetingSidePanel strip. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: vi.fn(),
}));

vi.mock("../../surfaces/sessionsApi", () => ({
  sessionHistory: vi.fn(async () => []),
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: vi.fn(async () => []),
}));

import { detectTextLang, paceCoachingBadge } from "../SpeakerTalkTime";
import {
  LIVE_NUDGE_PREFS_KEY,
  MAX_DISMISSED_NUDGE_IDS,
  NUDGE_GLOBAL_COOLDOWN_MS,
  NUDGE_KIND_COOLDOWN_MS,
  addDismissedNudgeId,
  emptyLiveNudgeCooldown,
  evaluateLiveCoachingNudges,
  isMeetingLiveNudgesMuted,
  readLiveNudgePrefs,
  selectVisibleLiveNudge,
  setMeetingLiveNudgesMuted,
  writeLiveNudgePrefs,
  type LiveNudge,
} from "../liveCoachingNudges";
import { MeetingSidePanel } from "../MeetingSidePanel";
import type { LiveMeetingItem } from "../../surfaces/liveMeetingStateApi";
import type { TranscriptLine } from "../../surfaces/meetingModel";

function wordsText(word: string, count: number): string {
  return Array.from({ length: count }, () => word).join(" ");
}

function makeLine(overrides: Partial<TranscriptLine>): TranscriptLine {
  return {
    id: overrides.id ?? "seg-1",
    t: overrides.t ?? "00:00",
    speaker: overrides.speaker ?? "Alice",
    text: overrides.text ?? "",
    tsMs: overrides.tsMs ?? 1_000,
    endTsMs: overrides.endTsMs ?? 21_000,
    completed: overrides.completed ?? true,
  };
}

describe("Bilingual paceCoachingBadge & detectTextLang", () => {
  it("keeps EN thresholds by default and avoids false Fast warning on Vietnamese 190 WPM", () => {
    expect(paceCoachingBadge(180)).toMatchObject({ label: "Fast", tone: "warn" });
    expect(paceCoachingBadge(180, { lang: "en" })).toMatchObject({ label: "Fast", tone: "warn" });
    expect(paceCoachingBadge(190, { lang: "vi" })).toMatchObject({ label: "Ideal", tone: "good" });
    expect(paceCoachingBadge(210, { lang: "vi" })).toMatchObject({ label: "Brisk", tone: "neutral" });
    expect(paceCoachingBadge(225, { lang: "vi" })).toMatchObject({ label: "Fast", tone: "warn" });
  });

  it("auto-detects Vietnamese accurately without false positives on EN loanwords or single proper names", () => {
    expect(detectTextLang("Chúng ta cần thống nhất kế hoạch triển khai tuần này")).toBe("vi");
    expect(detectTextLang("We need to align on the deployment rollout plan this week")).toBe("en");
    expect(detectTextLang("We reviewed the café launch and café résumé yesterday afternoon")).toBe("en");
    expect(detectTextLang("Our next office summit is in Đà Nẵng with the whole engineering team")).toBe("en");
    expect(
      paceCoachingBadge(190, {
        lang: "auto",
        sampleText: "Chúng ta cần kiểm tra lại tiến độ phát hành sản phẩm",
      }),
    ).toMatchObject({ label: "Ideal", tone: "good" });
    expect(
      paceCoachingBadge(190, {
        lang: "auto",
        sampleText: "We reviewed the café launch and café résumé yesterday afternoon",
      }),
    ).toMatchObject({ label: "Fast", tone: "warn" });
  });
});

describe("evaluateLiveCoachingNudges", () => {
  const baseEpoch = 1_700_000_000_000;

  it("returns empty when phase is not live", () => {
    const lines = [makeLine({ id: "s1", tsMs: baseEpoch, endTsMs: baseEpoch + 170_000, text: wordsText("word", 60) })];
    expect(
      evaluateLiveCoachingNudges({
        phase: "post",
        lines,
        currentUserName: "Alice",
        nowMs: baseEpoch + 172_000,
      }),
    ).toEqual([]);
  });

  it("triggers pace_fast for EN 180 WPM, ignores VI 190 WPM, triggers VI 225 WPM, and expires during silence", () => {
    const enLines = [
      makeLine({
        id: "en-1",
        speaker: "Alice",
        tsMs: baseEpoch,
        endTsMs: baseEpoch + 20_000,
        text: wordsText("deploy", 60), // 180 WPM
      }),
    ];
    expect(
      evaluateLiveCoachingNudges({
        phase: "live",
        lines: enLines,
        currentUserName: "Alice",
        nowMs: baseEpoch + 25_000,
      }).map((n) => n.kind),
    ).toContain("pace_fast");

    // After > 60s silence, stale fast burst no longer triggers
    expect(
      evaluateLiveCoachingNudges({
        phase: "live",
        lines: enLines,
        currentUserName: "Alice",
        nowMs: baseEpoch + 120_000,
      }).map((n) => n.kind),
    ).not.toContain("pace_fast");

    // Stable ID regardless of 15s boundary
    const idA = evaluateLiveCoachingNudges({
      phase: "live",
      lines: [makeLine({ id: "s1", speaker: "Alice", tsMs: baseEpoch, endTsMs: baseEpoch + 22_400, text: wordsText("deploy", 72) })],
      currentUserName: "Alice",
      nowMs: baseEpoch + 23_000,
    }).find((n) => n.kind === "pace_fast")?.id;
    const idB = evaluateLiveCoachingNudges({
      phase: "live",
      lines: [makeLine({ id: "s1", speaker: "Alice", tsMs: baseEpoch, endTsMs: baseEpoch + 22_700, text: wordsText("deploy", 73) })],
      currentUserName: "Alice",
      nowMs: baseEpoch + 23_500,
    }).find((n) => n.kind === "pace_fast")?.id;
    expect(idA).toBe("pace_fast:alice");
    expect(idB).toBe("pace_fast:alice");

    // Overlapping same-speaker duplicates must not inflate WPM past threshold
    const dupOverlap = [
      makeLine({ id: "d1", speaker: "Alice", tsMs: baseEpoch, endTsMs: baseEpoch + 30_000, text: wordsText("clear", 65) }), // 130 WPM
      makeLine({ id: "d2", speaker: "Alice", tsMs: baseEpoch, endTsMs: baseEpoch + 30_000, text: wordsText("clear", 65) }), // duplicate overlap
    ];
    expect(
      evaluateLiveCoachingNudges({
        phase: "live",
        lines: dupOverlap,
        currentUserName: "Alice",
        nowMs: baseEpoch + 31_000,
      }).map((n) => n.kind),
    ).not.toContain("pace_fast");

    const viOkLines = [
      makeLine({
        id: "vi-1",
        speaker: "Alice",
        tsMs: baseEpoch,
        endTsMs: baseEpoch + 30_000,
        text: wordsText("chúng", 95), // 190 WPM
      }),
    ];
    expect(
      evaluateLiveCoachingNudges({
        phase: "live",
        lines: viOkLines,
        currentUserName: "Alice",
        nowMs: baseEpoch + 35_000,
      }).map((n) => n.kind),
    ).not.toContain("pace_fast");

    const viFastLines = [
      makeLine({
        id: "vi-2",
        speaker: "Alice",
        tsMs: baseEpoch,
        endTsMs: baseEpoch + 20_000,
        text: wordsText("chúng", 75), // 225 WPM
      }),
    ];
    expect(
      evaluateLiveCoachingNudges({
        phase: "live",
        lines: viFastLines,
        currentUserName: "Alice",
        nowMs: baseEpoch + 25_000,
      }).map((n) => n.kind),
    ).toContain("pace_fast");
  });

  it("handles out-of-order monologue segments, clears on speaker switch, and expires on silence", () => {
    const outOfOrder = [
      makeLine({ id: "m2", speaker: "Bob", tsMs: baseEpoch + 84_000, endTsMs: baseEpoch + 164_000, text: wordsText("detail", 100) }),
      makeLine({ id: "m1", speaker: "Bob", tsMs: baseEpoch, endTsMs: baseEpoch + 80_000, text: wordsText("point", 100) }),
    ];
    const active = evaluateLiveCoachingNudges({
      phase: "live",
      lines: outOfOrder,
      currentUserName: "Alice",
      nowMs: baseEpoch + 166_000,
    });
    expect(active.map((n) => n.kind)).toContain("monologue_long");
    expect(active.find((n) => n.kind === "monologue_long")?.segmentId).toBe("m1");

    // Silence past MONOLOGUE_MAX_GAP_MS clears monologue
    expect(
      evaluateLiveCoachingNudges({
        phase: "live",
        lines: outOfOrder,
        currentUserName: "Alice",
        nowMs: baseEpoch + 180_000,
      }).map((n) => n.kind),
    ).not.toContain("monologue_long");

    // Out-of-order separated by > 8s must NOT merge
    const separated = [
      makeLine({ id: "a", speaker: "Bob", tsMs: baseEpoch + 120_000, endTsMs: baseEpoch + 210_000, text: wordsText("x", 100) }),
      makeLine({ id: "b", speaker: "Bob", tsMs: baseEpoch, endTsMs: baseEpoch + 80_000, text: wordsText("y", 100) }),
    ];
    expect(
      evaluateLiveCoachingNudges({
        phase: "live",
        lines: separated,
        currentUserName: "Alice",
        nowMs: baseEpoch + 212_000,
      }).map((n) => n.kind),
    ).not.toContain("monologue_long");

    const switched = [
      ...outOfOrder,
      makeLine({ id: "m3", speaker: "Alice", tsMs: baseEpoch + 165_000, endTsMs: baseEpoch + 170_000, text: "Got it, thanks." }),
    ];
    expect(
      evaluateLiveCoachingNudges({
        phase: "live",
        lines: switched,
        currentUserName: "Alice",
        nowMs: baseEpoch + 171_000,
      }).map((n) => n.kind),
    ).not.toContain("monologue_long");
  });

  it("blocks short-name substring collision ('An' vs 'Trang') and unmatched speakers", () => {
    const lines = [
      makeLine({ id: "t1", speaker: "Trang", tsMs: baseEpoch, endTsMs: baseEpoch + 180_000, text: wordsText("fast", 540) }),
      makeLine({ id: "t2", speaker: "Thanh", tsMs: baseEpoch + 182_000, endTsMs: baseEpoch + 202_000, text: "Okay." }),
    ];
    const nudges = evaluateLiveCoachingNudges({
      phase: "live",
      lines,
      currentUserName: "An",
      meetingType: "client",
      nowMs: baseEpoch + 203_000,
    });
    expect(nudges.map((n) => n.kind)).not.toContain("pace_fast");
    expect(nudges.map((n) => n.kind)).not.toContain("talk_heavy");

    // Whole-token match still works for "Alice" vs "Alice Tran"
    const matched = evaluateLiveCoachingNudges({
      phase: "live",
      lines: [
        makeLine({ id: "a1", speaker: "Alice Tran", tsMs: baseEpoch, endTsMs: baseEpoch + 160_000, text: wordsText("plan", 300) }),
        makeLine({ id: "b1", speaker: "Bob", tsMs: baseEpoch + 165_000, endTsMs: baseEpoch + 195_000, text: wordsText("ok", 40) }),
      ],
      currentUserName: "Alice",
      meetingType: "client",
      nowMs: baseEpoch + 196_000,
    });
    expect(matched.map((n) => n.kind)).toContain("talk_heavy");
  });

  it("scans evidence beyond index 0, guards future clock skew, and survives mixed epoch/relative lines", () => {
    const items: LiveMeetingItem[] = [
      {
        id: "q-1",
        type: "question",
        text: "What is our SLA target?",
        status: "open",
        revision: 1,
        human: false,
        provisional: false,
        stale: false,
        evidence: [
          { document_id: "doc-1", path: "notes/sla.md", quote: "SLA doc" },
          { quote: "What is our SLA target?", start_ms: baseEpoch, segment_id: "s1" },
        ],
      },
      {
        id: "q-future",
        type: "question",
        text: "Future skewed question?",
        status: "open",
        revision: 1,
        human: false,
        provisional: false,
        stale: false,
        evidence: [{ quote: "Future?", start_ms: baseEpoch + 500_000, segment_id: "s2" }],
      },
    ];
    const lines = [
      makeLine({ id: "rel-stray", speaker: "Alice", tsMs: 500, endTsMs: 2_500, text: "Hi" }),
      makeLine({ id: "s1", speaker: "Alice", tsMs: baseEpoch, endTsMs: baseEpoch + 20_000, text: wordsText("speed", 60) }),
    ];
    const nudges = evaluateLiveCoachingNudges({
      phase: "live",
      lines,
      items,
      currentUserName: "Alice",
      nowMs: baseEpoch + 120_000,
    });
    expect(nudges[0]?.kind).toBe("open_question_stale");
    expect(nudges[0]?.itemId).toBe("q-1");
  });
});

describe("selectVisibleLiveNudge & prefs", () => {
  beforeEach(() => {
    window.localStorage.removeItem(LIVE_NUDGE_PREFS_KEY);
  });

  const makeNudge = (id: string, kind: LiveNudge["kind"]): LiveNudge => ({
    id,
    kind,
    severity: "warn",
    title: kind,
    message: id,
    actionKind: "none",
    detectedAtMs: 1_000,
  });

  it("measures global 45s cooldown from clear time, enforces 3m per-kind cooldown, and bounds dismissedIds", () => {
    const n1 = makeNudge("m1", "monologue_long");
    const n2 = makeNudge("p1", "pace_fast");
    const n3 = makeNudge("m2", "monologue_long");

    const first = selectVisibleLiveNudge([n1, n2], emptyLiveNudgeCooldown(), {
      nowMs: 100_000,
      activeNudgeId: null,
      enabled: true,
      muted: false,
    });
    expect(first.nudge?.id).toBe("m1");

    // n1 stays visible for 50s then clears at t=150_000 -> n2 MUST wait 45s from clear time!
    const clearedAt = 150_000;
    const blockedAfterClear = selectVisibleLiveNudge([n2], first.nextCooldown, {
      nowMs: clearedAt,
      activeNudgeId: "m1",
      enabled: true,
      muted: false,
    });
    expect(blockedAfterClear.nudge).toBeNull();
    expect(blockedAfterClear.nextCooldown.lastClearedAtMs).toBe(clearedAt);

    const stillBlocked = selectVisibleLiveNudge([n2], blockedAfterClear.nextCooldown, {
      nowMs: clearedAt + NUDGE_GLOBAL_COOLDOWN_MS - 1_000,
      activeNudgeId: null,
      enabled: true,
      muted: false,
    });
    expect(stillBlocked.nudge).toBeNull();

    const allowedDistinct = selectVisibleLiveNudge([n2], blockedAfterClear.nextCooldown, {
      nowMs: clearedAt + NUDGE_GLOBAL_COOLDOWN_MS + 1_000,
      activeNudgeId: null,
      enabled: true,
      muted: false,
    });
    expect(allowedDistinct.nudge?.id).toBe("p1");

    // Same kind blocked until 3m from original show time
    expect(
      selectVisibleLiveNudge([n3], allowedDistinct.nextCooldown, {
        nowMs: 100_000 + NUDGE_KIND_COOLDOWN_MS - 1_000,
        activeNudgeId: null,
        enabled: true,
        muted: false,
      }).nudge,
    ).toBeNull();

    expect(
      selectVisibleLiveNudge([n3], allowedDistinct.nextCooldown, {
        nowMs: 100_000 + NUDGE_KIND_COOLDOWN_MS + 1_000,
        activeNudgeId: null,
        enabled: true,
        muted: false,
      }).nudge?.id,
    ).toBe("m2");

    // dismissedIds stays bounded at MAX_DISMISSED_NUDGE_IDS
    let dismissed: Record<string, true> = {};
    for (let i = 0; i < MAX_DISMISSED_NUDGE_IDS + 20; i++) {
      dismissed = addDismissedNudgeId(dismissed, `id-${i}`);
    }
    expect(Object.keys(dismissed)).toHaveLength(MAX_DISMISSED_NUDGE_IDS);
    expect(dismissed["id-0"]).toBeUndefined();
    expect(dismissed[`id-${MAX_DISMISSED_NUDGE_IDS + 19}`]).toBe(true);
  });

  it("persists per-meeting mute preferences in localStorage", () => {
    const initial = readLiveNudgePrefs();
    expect(initial).toEqual({ enabled: true, mutedMeetingIds: [] });
    const muted = setMeetingLiveNudgesMuted(initial, "meeting-42", true);
    writeLiveNudgePrefs(muted);
    expect(isMeetingLiveNudgesMuted(readLiveNudgePrefs(), "meeting-42")).toBe(true);
    expect(isMeetingLiveNudgesMuted(readLiveNudgePrefs(), "meeting-99")).toBe(false);
    const unmuted = setMeetingLiveNudgesMuted(readLiveNudgePrefs(), "meeting-42", false);
    writeLiveNudgePrefs(unmuted);
    expect(isMeetingLiveNudgesMuted(readLiveNudgePrefs(), "meeting-42")).toBe(false);
  });
});

describe("MeetingSidePanel live nudge strip", () => {
  afterEach(() => cleanup());

  const nudge: LiveNudge = {
    id: "open_question_stale:q1",
    kind: "open_question_stale",
    severity: "warn",
    title: "Open question",
    message: 'Unanswered for 1m 30s: "Ship date?"',
    actionLabel: "Look up",
    actionKind: "lookup_question",
    itemId: "q1",
    detectedAtMs: 100_000,
  };

  const baseProps = {
    meetingId: "m-1",
    firstName: "Alice",
    meetingsOnly: false,
    sideTab: "ask" as const,
    onSideTabChange: vi.fn(),
    lines: [],
    processedNotes: [],
    voiceReplies: [],
    isLive: true,
    language: "en" as const,
    translationSnapshot: null,
    translationError: "",
    onRetryTranslation: vi.fn(),
    speakerFilter: "",
    trackerFilter: "",
    onClearSpeaker: vi.fn(),
    onClearTracker: vi.fn(),
    playableSegmentIds: new Set<string>(),
    activeSegmentId: null,
    pendingPrompt: null,
    onConsumePendingPrompt: vi.fn(),
  };

  it("renders nudge strip with title tooltip only while live and supports Look up, Mute, and Dismiss", () => {
    const onAction = vi.fn();
    const onDismiss = vi.fn();
    const onMute = vi.fn();

    const { rerender } = render(
      <MeetingSidePanel
        {...baseProps}
        liveNudge={nudge}
        onLiveNudgeAction={onAction}
        onDismissLiveNudge={onDismiss}
        onToggleLiveNudgesMute={onMute}
      />,
    );
    const bar = screen.getByRole("status", { name: "Live coaching nudge" });
    expect(bar.textContent).toContain("Ship date?");
    expect(bar.getAttribute("aria-live")).toBeNull();
    expect(screen.getByTitle(nudge.message)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Look up" }));
    expect(onAction).toHaveBeenCalledWith(nudge);
    fireEvent.click(screen.getByRole("button", { name: "Mute live nudges for this meeting" }));
    expect(onMute).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss coaching nudge" }));
    expect(onDismiss).toHaveBeenCalledWith(nudge.id);

    rerender(
      <MeetingSidePanel {...baseProps} liveNudge={nudge} liveNudgesMuted onToggleLiveNudgesMute={onMute} />,
    );
    expect(screen.queryByRole("status", { name: "Live coaching nudge" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Live nudges muted/ }));
    expect(onMute).toHaveBeenCalledTimes(2);

    rerender(<MeetingSidePanel {...baseProps} meetingsOnly liveNudge={nudge} onLiveNudgeAction={onAction} />);
    expect(screen.queryByRole("button", { name: "Look up" })).toBeNull();

    rerender(<MeetingSidePanel {...baseProps} isLive={false} liveNudge={nudge} />);
    expect(screen.queryByRole("status", { name: "Live coaching nudge" })).toBeNull();
  });
});
