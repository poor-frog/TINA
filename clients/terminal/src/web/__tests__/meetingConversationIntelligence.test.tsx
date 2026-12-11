/** Tests for Conversation Intelligence package (1A + 2 + 3):
 *  - 1A: Grounded AI Sentiment parser + Smart Search interactive 3-color bar & cited moment jump + transcript filtering
 *  - 2: Talk-to-Listen Ratio with template-aware guidance, coaching threshold badges (Pace/Monologue/Fillers), and Compare speaker matrix
 *  - 3: Sentiment hotspot markers on MeetingBottomPlayer scrubber + clickable hotspot drawer chips */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import { parseMeetingSentiment } from "../../surfaces/liveMeetings";
import {
  assessTalkToListen,
  computeSpeakerStats,
  fillerCoachingBadge,
  monologueCoachingBadge,
  paceCoachingBadge,
  resolveTalkToListenSpeaker,
} from "../SpeakerTalkTime";
import { MeetingSmartSearch } from "../MeetingSmartSearch";
import { MeetingBottomPlayer, type PlayerSentimentMarker } from "../MeetingBottomPlayer";
import { buildSmartFilterMatches } from "../meetingSmartFilters";
import type { MeetingMock, TranscriptLine } from "../../surfaces/meetingModel";

afterEach(() => {
  cleanup();
});

const TWO_SPEAKER_LINES: TranscriptLine[] = [
  {
    id: "seg-1",
    t: "00:00",
    speaker: "Quang Thanh",
    text: "Chào mọi người, hôm nay nhóm chốt rất nhanh tiến độ phát hành bản mới và kết quả vượt kỳ vọng.",
    tsMs: 0,
    endTsMs: 165_000, // 2m 45s (> 2m 30s -> triggers "Long" monologue badge!)
    completed: true,
  },
  {
    id: "seg-2",
    t: "02:55",
    speaker: "Lan",
    text: "Mình lo ngại chi phí API tăng cao hơn ngân sách dự kiến, chúng ta cần tối ưu ngay không?",
    tsMs: 175_000,
    endTsMs: 215_000, // 40s
    completed: true,
  },
  {
    id: "seg-3",
    t: "03:40",
    speaker: "Quang Thanh",
    text: "Ừm, thực ra thì, ờm, tức là mình đã thêm bước giới hạn ngân sách rồi.",
    tsMs: 220_000,
    endTsMs: 250_000, // 30s
    completed: true,
  },
];

function buildMeeting(overrides: Partial<MeetingMock> = {}): MeetingMock {
  return {
    id: "60",
    title: "Weekly TINA Review",
    when: "Dec 8",
    status: "past",
    live_status: "completed",
    platform: "Google Meet",
    meeting_type: "client",
    participants: [
      { name: "Quang Thanh", role: "Host", initials: "QT" },
      { name: "Lan", role: "PM", initials: "L" },
    ],
    mentioned: [],
    actions: [],
    transcript: TWO_SPEAKER_LINES,
    insights: [],
    sentiment: {
      positive_pct: 55,
      neutral_pct: 30,
      negative_pct: 15,
      moments: [
        {
          polarity: "positive",
          reason: "Nhóm chốt nhanh tiến độ vượt kỳ vọng.",
          start_ms: 0,
          segment_id: "seg-1",
        },
        {
          polarity: "negative",
          reason: "Lo ngại chi phí API vượt ngân sách.",
          start_ms: 175_000,
          segment_id: "seg-2",
        },
      ],
    },
    ...overrides,
  };
}

describe("1A — parseMeetingSentiment", () => {
  it("normalizes percentages to sum to 100 and deduplicates grounded moments", () => {
    const parsed = parseMeetingSentiment({
      positive_pct: 30,
      neutral_pct: 60,
      negative_pct: 30,
      moments: [
        { polarity: "positive", reason: "Good alignment", start_ms: 1000, segment_id: "s1" },
        { polarity: "positive", reason: "Duplicate same seg", start_ms: 1500, segment_id: "s1" },
        { polarity: "negative", reason: "Budget concern", start_ms: 5000, segment_id: "s2" },
        { polarity: "neutral", reason: "Should be ignored", start_ms: 7000, segment_id: "s3" },
      ],
    });
    expect(parsed).toEqual({
      positive_pct: 25,
      neutral_pct: 50,
      negative_pct: 25,
      moments: [
        { polarity: "positive", reason: "Good alignment", start_ms: 1000, segment_id: "s1" },
        { polarity: "negative", reason: "Budget concern", start_ms: 5000, segment_id: "s2" },
      ],
    });
  });

  it("returns undefined for invalid payloads", () => {
    expect(parseMeetingSentiment(null)).toBeUndefined();
    expect(parseMeetingSentiment({ positive_pct: "50", neutral_pct: 50, negative_pct: 0 })).toBeUndefined();
  });
});

describe("2 — Coaching benchmarks & Talk-to-Listen helpers", () => {
  it("classifies pace, monologue length, and filler rate accurately", () => {
    expect(paceCoachingBadge(0)).toBeNull();
    expect(paceCoachingBadge(100)?.label).toBe("Slow");
    expect(paceCoachingBadge(145)).toMatchObject({ label: "Ideal", tone: "good" });
    expect(paceCoachingBadge(185)).toMatchObject({ label: "Fast", tone: "warn" });

    expect(monologueCoachingBadge(120_000)).toBeNull();
    expect(monologueCoachingBadge(151_000)).toMatchObject({ label: "Long", tone: "warn" });

    expect(fillerCoachingBadge(0, 0, 60_000)).toMatchObject({ label: "Clean", tone: "good" });
    expect(fillerCoachingBadge(8, 4.2, 120_000)).toMatchObject({ label: "High", tone: "warn" });
  });

  it("computes template-aware talk-to-listen targets and speaker resolution", () => {
    const stats = computeSpeakerStats(TWO_SPEAKER_LINES);
    const target = resolveTalkToListenSpeaker(stats.speakers, "", "Quang Thanh");
    expect(target?.speaker).toBe("Quang Thanh");

    const clientAssess = assessTalkToListen(target, stats.speakers.length, "client");
    expect(clientAssess).not.toBeNull();
    expect(clientAssess!.talkPct + clientAssess!.listenPct).toBe(100);
    expect(clientAssess!.tone).toBe("warn");
    expect(clientAssess!.statusLabel).toBe("Talk-heavy");
    expect(clientAssess!.targetLabel).toContain("Client");

    const soloAssess = assessTalkToListen(target, 1, "client");
    expect(soloAssess).toBeNull();
  });
});

describe("1A + 2 — MeetingSmartSearch Sentiment, Talk-to-Listen, Badges & Compare Matrix", () => {
  it("renders sentiment breakdown, filters polarity, jumps on moment click, shows talk-to-listen & compare matrix", () => {
    const meeting = buildMeeting();
    const baseMatches = buildSmartFilterMatches(TWO_SPEAKER_LINES, new Set(), new Set(), true);
    const matches = { ...baseMatches, topics: new Set<TranscriptLine>() };
    const onSelectSentiment = vi.fn();
    const onJumpToMoment = vi.fn();
    const onSelectSpeaker = vi.fn();

    const { rerender } = render(
      <MeetingSmartSearch
        id="smart-rail-test"
        meeting={meeting}
        lines={TWO_SPEAKER_LINES}
        liveAssistState={null}
        matches={matches}
        hasTranscript={true}
        showPostFilters={true}
        decisionCount={0}
        discussionSignals={null}
        isLive={false}
        refreshing={false}
        activeSpeaker=""
        activeFilter={null}
        activeSentiment={null}
        currentUserName="Quang Thanh"
        topics={new Map()}
        activeTopic=""
        activeTracker=""
        onRefresh={vi.fn()}
        onSelectDecisions={vi.fn()}
        onSelectFilter={vi.fn()}
        onSelectSentiment={onSelectSentiment}
        onSelectTopic={vi.fn()}
        onSelectSpeaker={onSelectSpeaker}
        onSelectTracker={vi.fn()}
        onJumpToSegment={vi.fn()}
        onJumpToMoment={onJumpToMoment}
      />,
    );

    // 1A: Sentiment bar + interactive Pos/Neg buttons
    const sentimentBox = screen.getByLabelText("Meeting sentiment");
    expect(within(sentimentBox).getByText("55% pos · 30% neu · 15% neg")).toBeTruthy();

    const negBtn = screen.getByRole("button", { name: /Negative sentiment 15%, 1 cited moment/i });
    fireEvent.click(negBtn);
    expect(onSelectSentiment).toHaveBeenCalledWith("negative");

    // Re-render with activeSentiment="negative" -> reveals cited moments list
    rerender(
      <MeetingSmartSearch
        id="smart-rail-test"
        meeting={meeting}
        lines={TWO_SPEAKER_LINES}
        liveAssistState={null}
        matches={matches}
        hasTranscript={true}
        showPostFilters={true}
        decisionCount={0}
        discussionSignals={null}
        isLive={false}
        refreshing={false}
        activeSpeaker=""
        activeFilter={null}
        activeSentiment="negative"
        currentUserName="Quang Thanh"
        topics={new Map()}
        activeTopic=""
        activeTracker=""
        onRefresh={vi.fn()}
        onSelectDecisions={vi.fn()}
        onSelectFilter={vi.fn()}
        onSelectSentiment={onSelectSentiment}
        onSelectTopic={vi.fn()}
        onSelectSpeaker={onSelectSpeaker}
        onSelectTracker={vi.fn()}
        onJumpToSegment={vi.fn()}
        onJumpToMoment={onJumpToMoment}
      />,
    );
    const momentBtn = screen.getByText("Lo ngại chi phí API vượt ngân sách.");
    fireEvent.click(momentBtn);
    expect(onJumpToMoment).toHaveBeenCalledWith(meeting.sentiment!.moments[1]);

    // 2: Talk-to-Listen card + Long monologue badge + Compare speaker matrix
    expect(screen.getByLabelText(/Talk to listen ratio for Quang Thanh/i)).toBeTruthy();
    expect(screen.getByText("Talk-heavy")).toBeTruthy();
    expect(screen.getByText("Long")).toBeTruthy();

    const compareBtn = screen.getByRole("button", { name: "Compare speakers" });
    expect(compareBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(compareBtn);
    expect(compareBtn.getAttribute("aria-expanded")).toBe("true");

    const tableRegion = screen.getByRole("region", { name: "Speaker comparison table" });
    const lanRowBtn = within(tableRegion).getByRole("button", { name: "Lan" });
    fireEvent.click(lanRowBtn);
    expect(onSelectSpeaker).toHaveBeenCalledWith("Lan");
  });
});

describe("3 — MeetingBottomPlayer Sentiment Hotspot Markers", () => {
  it("renders positive/negative scrubber ticks and clickable hotspot chips in drawer", () => {
    const markers: PlayerSentimentMarker[] = [
      { id: "m1", seconds: 30, time: "00:30", polarity: "positive", reason: "Chốt tiến độ nhanh", segmentId: "seg-1" },
      { id: "m2", seconds: 180, time: "03:00", polarity: "negative", reason: "Lo ngại ngân sách", segmentId: "seg-2" },
    ];
    const onSelectSentimentMarker = vi.fn();

    const { container } = render(
      <MeetingBottomPlayer
        fragments={[]}
        audioLoading={false}
        audioMessage=""
        isLive={false}
        fallbackDurationSec={300}
        copiedTranscript={false}
        chapters={[]}
        sentimentMarkers={markers}
        onSelectSentimentMarker={onSelectSentimentMarker}
        onCopyTranscript={vi.fn()}
      />,
    );

    expect(container.querySelectorAll('[data-sentiment-marker="positive"]').length).toBe(1);
    expect(container.querySelectorAll('[data-sentiment-marker="negative"]').length).toBe(1);

    const toggleBtn = screen.getByRole("button", { name: "Toggle sentiment hotspots" });
    fireEvent.click(toggleBtn);
    const chip = screen.getByRole("button", { name: /03:00.*Lo ngại ngân sách/i });
    fireEvent.click(chip);
    expect(onSelectSentimentMarker).toHaveBeenCalledWith(markers[1]);
  });
});
