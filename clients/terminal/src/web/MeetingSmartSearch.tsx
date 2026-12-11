"use client";
/** MeetingSmartSearch — Left rail for MeetingDetailView: transcript filters and decisions,
 *  Conversation Signals (real Discussion Review breakdown or transcript metrics), interactive Speaker Talk Time
 *  (real WPM + share donut rings with click-to-filter), and Topic Trackers (real chapters/docs + custom keywords). */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ChevronsLeft } from "lucide-react";
import { WebIcon } from "./Icons";
import {
  assessTalkToListen,
  computeSpeakerStats,
  fillerCoachingBadge,
  formatTalkDuration,
  monologueCoachingBadge,
  paceCoachingBadge,
  resolveTalkToListenSpeaker,
  type CoachingBadge,
} from "./SpeakerTalkTime";
import { LucianSpeakerDonut } from "./lucian/LucianSpeakerDonut";
import { isRealChapterTitle, SMART_FILTER_LABELS, type SmartFilter } from "./meetingSmartFilters";
import type {
  MeetingMock,
  MeetingSentimentMoment,
  MeetingSentimentPolarity,
  TranscriptLine,
} from "../surfaces/meetingModel";
import type { LiveMeetingStateSnapshot } from "../surfaces/liveMeetingStateApi";
import styles from "./meetingDetail.module.css";

const TRACKERS_STORAGE_KEY = "tina.web.topicTrackers.v1";
const LIVE_FILTERS: SmartFilter[] = ["questions", "tasks"];
const POST_FILTERS: SmartFilter[] = [...LIVE_FILTERS, "metrics", "pricing", "topics", "dates"];

function loadCustomTrackers(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = JSON.parse(window.localStorage.getItem(TRACKERS_STORAGE_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string" && !!v.trim()) : [];
  } catch {
    return [];
  }
}

function saveCustomTrackers(list: string[]) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(TRACKERS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    /* ignore storage errors */
  }
}

export interface DiscussionSignalSummary {
  onTopicPct: number;
  advancingPct: number;
  totalWindows: number;
}

function truncateAtWordBoundary(raw: string, maxLen = 36): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen);
  const lastSpace = sliced.lastIndexOf(" ");
  if (lastSpace >= 16) return sliced.slice(0, lastSpace).trimEnd();
  return sliced.trimEnd();
}

export function MeetingSmartSearch({
  id,
  meeting,
  lines,
  speakerStats,
  liveAssistState,
  matches,
  hasTranscript,
  showPostFilters,
  decisionCount,
  discussionSignals,
  isLive,
  refreshing,
  activeSpeaker,
  activeFilter,
  activeSentiment = null,
  currentUserName,
  topics,
  activeTopic,
  activeTracker,
  onRefresh,
  onClose,
  onSelectDecisions,
  onSelectFilter,
  onSelectSentiment,
  onSelectTopic,
  onSelectSpeaker,
  onSelectTracker,
  onJumpToSegment,
  onJumpToMoment,
}: {
  id: string;
  meeting?: MeetingMock;
  lines: TranscriptLine[];
  speakerStats?: ReturnType<typeof computeSpeakerStats>;
  liveAssistState: LiveMeetingStateSnapshot | null;
  matches: Record<SmartFilter, ReadonlySet<TranscriptLine>>;
  hasTranscript: boolean;
  showPostFilters: boolean;
  decisionCount: number;
  discussionSignals: DiscussionSignalSummary | null;
  isLive: boolean;
  refreshing: boolean;
  activeSpeaker: string;
  activeFilter: SmartFilter | null;
  activeSentiment?: MeetingSentimentPolarity | null;
  currentUserName?: string;
  topics: ReadonlyMap<string, { title: string; lines: ReadonlySet<TranscriptLine> }>;
  activeTopic: string;
  activeTracker: string;
  onRefresh: () => void;
  onClose?: () => void;
  onSelectDecisions: () => void;
  onSelectFilter: (filter: SmartFilter) => void;
  onSelectSentiment?: (polarity: MeetingSentimentPolarity) => void;
  onSelectTopic: (topic: string) => void;
  onSelectSpeaker: (speaker: string) => void;
  onSelectTracker: (keyword: string) => void;
  onJumpToSegment?: (segmentId: string) => void;
  onJumpToMoment?: (moment: MeetingSentimentMoment) => void;
}) {
  const [openFilters, setOpenFilters] = useState(true);
  const [openSignals, setOpenSignals] = useState(true);
  const [openTalkTime, setOpenTalkTime] = useState(true);
  const [openCoaching, setOpenCoaching] = useState(true);
  const [compareSpeakers, setCompareSpeakers] = useState(false);
  const [openTrackers, setOpenTrackers] = useState(true);
  const [addingTracker, setAddingTracker] = useState(false);
  const [trackerDraft, setTrackerDraft] = useState("");
  const [customTrackers, setCustomTrackers] = useState<string[]>([]);

  useEffect(() => {
    setCustomTrackers(loadCustomTrackers());
  }, []);

  const stats = useMemo(() => speakerStats ?? computeSpeakerStats(lines), [lines, speakerStats]);
  const paceBadge = useMemo(() => paceCoachingBadge(stats.avgWpm), [stats.avgWpm]);
  const sentiment = meeting?.sentiment;
  const positiveMoments = useMemo(
    () => (sentiment?.moments ?? []).filter((m) => m.polarity === "positive"),
    [sentiment],
  );
  const negativeMoments = useMemo(
    () => (sentiment?.moments ?? []).filter((m) => m.polarity === "negative"),
    [sentiment],
  );
  const activeSentimentMoments =
    activeSentiment === "positive"
      ? positiveMoments
      : activeSentiment === "negative"
        ? negativeMoments
        : [];
  const badgeClassFor = (badge: CoachingBadge) =>
    badge.tone === "good"
      ? styles.coachingBadgeGood
      : badge.tone === "warn"
        ? styles.coachingBadgeWarn
        : styles.coachingBadgeNeutral;

  // Combine custom trackers + real agenda/doc topics from this meeting and compute true confirmed transcript hit counts
  const confirmedCorpus = useMemo(
    () =>
      lines
        .filter((l) => l.completed !== false && Boolean(l.text.trim()))
        .map((l) => l.text.toLowerCase()),
    [lines],
  );

  const trackers = useMemo(() => {
    const autoTopics = new Set<string>();
    for (const item of liveAssistState?.items ?? []) {
      if (item.type === "agenda" && item.text.trim()) {
        autoTopics.add(truncateAtWordBoundary(item.text, 36));
      }
    }
    for (const topic of meeting?.mentioned ?? []) {
      if (topic.trim()) autoTopics.add(topic.trim());
    }
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const term of [...customTrackers, ...autoTopics]) {
      const low = term.toLowerCase();
      if (seen.has(low)) continue;
      seen.add(low);
      merged.push(term);
    }
    const customLower = new Set(customTrackers.map((t) => t.toLowerCase()));
    return merged.map((term) => {
      const needle = term.toLowerCase();
      const hits = confirmedCorpus.reduce((sum, text) => sum + (text.includes(needle) ? 1 : 0), 0);
      return { term, hits, custom: customLower.has(needle) };
    });
  }, [confirmedCorpus, customTrackers, liveAssistState?.items, meeting?.mentioned]);

  const suggestedTopics = useMemo(() => {
    const existing = new Set(trackers.map((t) => t.term.toLowerCase()));
    const out: string[] = [];
    const pushCandidate = (raw?: string) => {
      if (!raw || out.length >= 4) return;
      const clean = truncateAtWordBoundary(raw, 36);
      if (!clean || !isRealChapterTitle(clean)) return;
      const low = clean.toLowerCase();
      if (existing.has(low)) return;
      existing.add(low);
      out.push(clean);
    };
    for (const topic of topics.values()) {
      pushCandidate(topic.title);
    }
    for (const chapter of meeting?.chapters ?? []) {
      pushCandidate(chapter.title);
    }
    return out;
  }, [meeting?.chapters, topics, trackers]);

  const addTracker = (e: FormEvent) => {
    e.preventDefault();
    const cleaned = trackerDraft.trim();
    if (!cleaned) return;
    if (!customTrackers.some((item) => item.toLowerCase() === cleaned.toLowerCase())) {
      const next = [...customTrackers, cleaned];
      setCustomTrackers(next);
      saveCustomTrackers(next);
    }
    setTrackerDraft("");
    setAddingTracker(false);
  };

  const trackSuggestedTopic = (term: string) => {
    const cleaned = term.trim();
    if (!cleaned) return;
    if (!customTrackers.some((item) => item.toLowerCase() === cleaned.toLowerCase())) {
      const next = [...customTrackers, cleaned];
      setCustomTrackers(next);
      saveCustomTrackers(next);
    }
    onSelectTracker(cleaned);
  };

  const removeTracker = (term: string) => {
    const needle = term.toLowerCase();
    const next = customTrackers.filter((item) => item.toLowerCase() !== needle);
    setCustomTrackers(next);
    saveCustomTrackers(next);
    if (activeTracker.toLowerCase() === needle) onSelectTracker("");
  };

  return (
    <aside id={id} className={styles.smartRail} aria-label="Smart Search and Talk time & metrics">
      <header className={styles.smartHead}>
        <div className={styles.smartHeadTitle}>
          <h2>Smart Search</h2>
          <span className={styles.smartHeadSub}>Talk time &amp; metrics</span>
        </div>
        <div className={styles.smartHeadActions}>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={refreshing}
            onClick={onRefresh}
            title={refreshing ? "Refreshing transcript metrics…" : "Refresh transcript metrics"}
            aria-label="Refresh speaker metrics"
          >
            <span className={refreshing ? styles.iconSpin : undefined}>
              <WebIcon name="refresh" size={14} />
            </span>
          </button>
          {onClose && (
            <button
              type="button"
              className={styles.iconBtn}
              onClick={onClose}
              title="Hide Smart Search"
              aria-label="Hide Smart Search"
              aria-expanded={true}
              aria-controls={id}
            >
              <ChevronsLeft size={16} strokeWidth={1.6} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>

      {/* AI Filters */}
      <section className={styles.smartGroup} aria-label="AI filters">
        <button
          type="button"
          className={styles.smartGroupToggle}
          aria-expanded={openFilters}
          onClick={() => setOpenFilters((v) => !v)}
        >
          <span>AI Filters</span>
          <WebIcon name={openFilters ? "chevronUp" : "chevronDown"} size={14} />
        </button>

        {openFilters && (
          <>
            {!hasTranscript && (
              <p className={styles.smartHelper} role="status">
                {refreshing ? "Loading transcript…" : "No confirmed transcript available."}
              </p>
            )}
            <div className={styles.filterGrid}>
              {(showPostFilters ? POST_FILTERS : LIVE_FILTERS).map((filter) => {
                const count = matches[filter].size;
                const selected = activeFilter === filter;
                return (
                  <button
                    key={filter}
                    type="button"
                    className={`${styles.filterTile} ${selected ? styles.filterTileActive : ""} ${!selected && count === 0 ? styles.filterTileEmpty : ""}`}
                    aria-label={`${SMART_FILTER_LABELS[filter]}, ${hasTranscript
                      ? `${count} matching segment${count === 1 ? "" : "s"}`
                      : "transcript unavailable"}`}
                    aria-pressed={selected}
                    disabled={!selected && count === 0}
                    onClick={() => onSelectFilter(filter)}
                  >
                    <span className={styles.dot} aria-hidden="true" />
                    <span>{SMART_FILTER_LABELS[filter]}</span>
                    <b>{hasTranscript ? count : "—"}</b>
                  </button>
                );
              })}
              {decisionCount > 0 && (
                <button
                  type="button"
                  className={styles.filterTile}
                  style={{ gridColumn: "1 / -1" }}
                  onClick={onSelectDecisions}
                >
                  <span className={styles.dot} aria-hidden="true" />
                  <span>Decisions</span>
                  <b>{decisionCount}</b>
                </button>
              )}
            </div>
            {activeFilter === "topics" && topics.size > 0 && (
              <div className={styles.trackerList} role="group" aria-label="Key Topics">
                {Array.from(topics, ([key, topic]) => (
                  <button
                    key={key}
                    type="button"
                    className={`${styles.trackerChipRow} ${styles.trackerChipBtn} ${activeTopic === key ? styles.filterTileActive : ""}`}
                    aria-label={`${topic.title}, ${topic.lines.size} matching segment${topic.lines.size === 1 ? "" : "s"}`}
                    aria-pressed={activeTopic === key}
                    onClick={() => onSelectTopic(key)}
                  >
                    <span>{topic.title}</span>
                    <span className={styles.trackerCount}>{topic.lines.size}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </section>

      {/* Signals / Transcript Metrics + Grounded AI Sentiment (never fabricated) */}
      <section className={styles.smartGroup} aria-label="Meeting signals">
        <button
          type="button"
          className={styles.smartGroupToggle}
          aria-expanded={openSignals}
          onClick={() => setOpenSignals((v) => !v)}
        >
          <span>{discussionSignals ? "Discussion Signals" : "Meeting Metrics"}</span>
          <WebIcon name={openSignals ? "chevronUp" : "chevronDown"} size={14} />
        </button>

        {openSignals && (
          <>
            {discussionSignals ? (
              <div className={styles.signalList}>
                <div className={styles.signalRow}>
                  <span className={styles.dot} aria-hidden="true" />
                  <span>On-topic</span>
                  <b>{discussionSignals.onTopicPct}%</b>
                </div>
                <div className={styles.signalRow}>
                  <span className={`${styles.dot} ${styles.dotBlue}`} aria-hidden="true" />
                  <span>Advancing</span>
                  <b>{discussionSignals.advancingPct}%</b>
                </div>
              </div>
            ) : (
              <div className={styles.metricGrid}>
                <div className={styles.metricCard}>
                  <span className={styles.metricCardLabel}>Words</span>
                  <b className={styles.metricCardValue}>{stats.totalWords.toLocaleString()}</b>
                </div>
                <div className={styles.metricCard} title={paceBadge?.hint}>
                  <div className={styles.metricCardTop}>
                    <span className={styles.metricCardLabel}>Avg pace</span>
                    {paceBadge && (
                      <span className={`${styles.coachingBadge} ${badgeClassFor(paceBadge)}`}>
                        {paceBadge.label}
                      </span>
                    )}
                  </div>
                  <b className={styles.metricCardValue}>{stats.avgWpm > 0 ? `${stats.avgWpm} wpm` : "—"}</b>
                </div>
                <div className={styles.metricCard}>
                  <span className={styles.metricCardLabel}>Turns</span>
                  <b className={styles.metricCardValue}>{stats.totalConversationTurns.toLocaleString()}</b>
                </div>
              </div>
            )}

            {sentiment && (
              <div className={styles.sentimentBox} aria-label="Meeting sentiment">
                <div className={styles.sentimentHead}>
                  <span className={styles.metricCardLabel}>Sentiment</span>
                  <span className={styles.sentimentSummaryText}>
                    {sentiment.positive_pct}% pos · {sentiment.neutral_pct}% neu · {sentiment.negative_pct}% neg
                  </span>
                </div>
                <div className={styles.sentimentBar} aria-hidden="true">
                  {sentiment.positive_pct > 0 && (
                    <span
                      className={styles.sentimentSegPos}
                      style={{ width: `${sentiment.positive_pct}%` }}
                    />
                  )}
                  {sentiment.neutral_pct > 0 && (
                    <span
                      className={styles.sentimentSegNeu}
                      style={{ width: `${sentiment.neutral_pct}%` }}
                    />
                  )}
                  {sentiment.negative_pct > 0 && (
                    <span
                      className={styles.sentimentSegNeg}
                      style={{ width: `${sentiment.negative_pct}%` }}
                    />
                  )}
                </div>
                <div className={styles.sentimentPills} role="group" aria-label="Sentiment filters">
                  <button
                    type="button"
                    className={`${styles.sentimentPill} ${activeSentiment === "positive" ? styles.sentimentPillPosActive : ""}`}
                    aria-pressed={activeSentiment === "positive"}
                    aria-label={`Positive sentiment ${sentiment.positive_pct}%, ${positiveMoments.length} cited moment${positiveMoments.length === 1 ? "" : "s"}`}
                    disabled={activeSentiment !== "positive" && (!onSelectSentiment || positiveMoments.length === 0)}
                    onClick={() => onSelectSentiment?.("positive")}
                    title={
                      positiveMoments.length > 0
                        ? `Filter ${positiveMoments.length} positive moment${positiveMoments.length === 1 ? "" : "s"}`
                        : "No cited positive hotspots in recap"
                    }
                  >
                    <span className={`${styles.sentimentDot} ${styles.sentimentDotPos}`} aria-hidden="true" />
                    <span>Pos</span>
                    <b>{sentiment.positive_pct}%</b>
                  </button>
                  <span
                    className={styles.sentimentPillStatic}
                    aria-label={`Neutral sentiment ${sentiment.neutral_pct}%`}
                  >
                    <span className={`${styles.sentimentDot} ${styles.sentimentDotNeu}`} aria-hidden="true" />
                    <span>Neu</span>
                    <b>{sentiment.neutral_pct}%</b>
                  </span>
                  <button
                    type="button"
                    className={`${styles.sentimentPill} ${activeSentiment === "negative" ? styles.sentimentPillNegActive : ""}`}
                    aria-pressed={activeSentiment === "negative"}
                    aria-label={`Negative sentiment ${sentiment.negative_pct}%, ${negativeMoments.length} cited moment${negativeMoments.length === 1 ? "" : "s"}`}
                    disabled={activeSentiment !== "negative" && (!onSelectSentiment || negativeMoments.length === 0)}
                    onClick={() => onSelectSentiment?.("negative")}
                    title={
                      negativeMoments.length > 0
                        ? `Filter ${negativeMoments.length} negative moment${negativeMoments.length === 1 ? "" : "s"}`
                        : "No cited negative hotspots in recap"
                    }
                  >
                    <span className={`${styles.sentimentDot} ${styles.sentimentDotNeg}`} aria-hidden="true" />
                    <span>Neg</span>
                    <b>{sentiment.negative_pct}%</b>
                  </button>
                </div>
                {activeSentimentMoments.length > 0 && (
                  <div className={styles.sentimentMomentList} role="list" aria-label="Cited sentiment moments">
                    {activeSentimentMoments.map((moment, idx) => {
                      const canJump = Boolean(onJumpToMoment || (moment.segment_id && onJumpToSegment));
                      return (
                        <button
                          key={`${moment.polarity}-${moment.segment_id || idx}`}
                          type="button"
                          role="listitem"
                          className={styles.sentimentMomentBtn}
                          disabled={!canJump}
                          onClick={() => {
                            if (onJumpToMoment) onJumpToMoment(moment);
                            else if (moment.segment_id && onJumpToSegment) onJumpToSegment(moment.segment_id);
                          }}
                          title={moment.reason}
                        >
                          <span
                            className={`${styles.sentimentDot} ${moment.polarity === "positive" ? styles.sentimentDotPos : styles.sentimentDotNeg}`}
                            aria-hidden="true"
                          />
                          <span className={styles.sentimentMomentText}>{moment.reason}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </section>

      {/* Speaker Talk Time */}
      <section className={styles.smartGroup} aria-label="Speaker talk time">
        <button
          type="button"
          className={styles.smartGroupToggle}
          aria-expanded={openTalkTime}
          onClick={() => setOpenTalkTime((v) => !v)}
        >
          <span>Speaker Talk Time</span>
          <WebIcon name={openTalkTime ? "chevronUp" : "chevronDown"} size={14} />
        </button>

        {openTalkTime && (
          <>
            {stats.speakers.length === 0 ? (
              <p className={styles.trackerEmpty} style={{ padding: 0, textAlign: "left", alignItems: "flex-start" }}>
                <span>
                  {isLive
                    ? "Waiting for live transcript segments to calculate talk time."
                    : "No transcript segments recorded for this meeting yet."}
                </span>
              </p>
            ) : (
              <LucianSpeakerDonut
                speakers={stats.speakers}
                activeSpeaker={activeSpeaker}
                onSelectSpeaker={onSelectSpeaker}
              />
            )}
          </>
        )}
      </section>

      {/* Speaker Coaching Metrics (100% deterministic from confirmed transcript — zero LLM) */}
      {stats.speakers.length > 0 && (() => {
        const focusedSpeaker = activeSpeaker
          ? stats.speakers.find((s) => s.speaker === activeSpeaker) ?? null
          : null;
        const monologue = focusedSpeaker ? focusedSpeaker.longestMonologue : stats.longestMonologue;
        const questionsAsked = focusedSpeaker ? focusedSpeaker.questionsAsked : stats.totalQuestionsAsked;
        const fillerCount = focusedSpeaker ? focusedSpeaker.fillerCount : stats.totalFillerCount;
        const fillersPerMin = focusedSpeaker ? focusedSpeaker.fillersPerMin : stats.fillersPerMin;
        const topFillers = focusedSpeaker ? focusedSpeaker.topFillers : stats.topFillers;
        const scopedDurationMs = focusedSpeaker ? focusedSpeaker.durationMs : stats.totalDurationMs;
        const turnCount = focusedSpeaker ? focusedSpeaker.conversationTurns : stats.totalConversationTurns;
        const avgTurnMs = focusedSpeaker
          ? focusedSpeaker.avgTurnMs
          : turnCount > 0
            ? Math.round(stats.totalDurationMs / turnCount)
            : 0;
        const overlapsVal = focusedSpeaker ? focusedSpeaker.overlapsInitiated : stats.overlapCount;
        const canJumpMonologue = Boolean(monologue?.segmentId && onJumpToSegment);
        const canFilterQuestions = questionsAsked > 0 && matches.questions.size > 0;
        const monologueBadge = monologue ? monologueCoachingBadge(monologue.durationMs) : null;
        const fillerBadge = fillerCoachingBadge(fillerCount, fillersPerMin, scopedDurationMs);
        const ratioSpeaker = resolveTalkToListenSpeaker(stats.speakers, activeSpeaker, currentUserName);
        const talkToListen = assessTalkToListen(ratioSpeaker, stats.speakers.length, meeting?.meeting_type);
        const fillerTooltip =
          topFillers.length > 0
            ? `Top fillers: ${topFillers.map((f) => `${f.term} (${f.count})`).join(", ")}`
            : "No common VI/EN filler words detected";

        return (
          <section className={styles.smartGroup} aria-label="Speaker coaching metrics">
            <div className={styles.smartGroupHeadRow}>
              <button
                type="button"
                className={styles.smartGroupToggle}
                aria-expanded={openCoaching}
                onClick={() => setOpenCoaching((v) => !v)}
              >
                <span className={styles.coachingHeadLabel}>
                  <span>Coaching Metrics</span>
                  {focusedSpeaker && <span className={styles.coachingScopePill}>{focusedSpeaker.speaker}</span>}
                </span>
                <WebIcon name={openCoaching ? "chevronUp" : "chevronDown"} size={14} />
              </button>
              {stats.speakers.length >= 2 && (
                <button
                  type="button"
                  className={`${styles.coachingCompareBtn} ${compareSpeakers ? styles.coachingCompareBtnActive : ""}`}
                  aria-expanded={compareSpeakers}
                  aria-label="Compare speakers"
                  title="Compare coaching metrics side-by-side across speakers"
                  onClick={() => {
                    setOpenCoaching(true);
                    setCompareSpeakers((v) => !v);
                  }}
                >
                  Compare
                </button>
              )}
            </div>

            {openCoaching && (
              <>
                {talkToListen && (
                  <div
                    className={styles.talkRatioCard}
                    aria-label={`Talk to listen ratio for ${talkToListen.speaker}: ${talkToListen.talkPct}% talk, ${talkToListen.listenPct}% listen`}
                  >
                    <div className={styles.talkRatioHead}>
                      <span className={styles.talkRatioTitle}>
                        {focusedSpeaker ? (
                          "Talk-to-Listen"
                        ) : (
                          <>
                            Talk-to-Listen · <span>{talkToListen.speaker}</span>
                          </>
                        )}
                      </span>
                      <span
                        className={`${styles.coachingBadge} ${
                          talkToListen.tone === "good"
                            ? styles.coachingBadgeGood
                            : talkToListen.tone === "warn"
                              ? styles.coachingBadgeWarn
                              : styles.coachingBadgeNeutral
                        }`}
                      >
                        {talkToListen.statusLabel}
                      </span>
                    </div>
                    <div className={styles.talkRatioBar} aria-hidden="true">
                      <span className={styles.talkRatioTalk} style={{ width: `${talkToListen.talkPct}%` }} />
                      <span className={styles.talkRatioListen} style={{ width: `${talkToListen.listenPct}%` }} />
                    </div>
                    <div className={styles.talkRatioMeta}>
                      <b>
                        {talkToListen.talkPct}% talk · {talkToListen.listenPct}% listen
                      </b>
                      <span>{talkToListen.targetLabel}</span>
                    </div>
                  </div>
                )}

                <div className={styles.coachingGrid}>
                  {canJumpMonologue ? (
                    <button
                      type="button"
                      className={`${styles.coachingCard} ${styles.coachingCardBtn}`}
                      aria-label={`Jump to longest monologue by ${monologue!.speaker}, ${formatTalkDuration(monologue!.durationMs)}`}
                      title={
                        monologueBadge
                          ? `${monologueBadge.hint} — Jump to ${monologue!.speaker}'s monologue`
                          : `Jump to ${monologue!.speaker}'s longest monologue${monologue!.time ? ` (${monologue!.time})` : ""}`
                      }
                      onClick={() => onJumpToSegment!(monologue!.segmentId!)}
                    >
                      <div className={styles.metricCardTop}>
                        <span className={styles.metricCardLabel}>Longest monologue</span>
                        {monologueBadge && (
                          <span className={`${styles.coachingBadge} ${badgeClassFor(monologueBadge)}`}>
                            {monologueBadge.label}
                          </span>
                        )}
                      </div>
                      <b className={styles.metricCardValue}>{formatTalkDuration(monologue!.durationMs)}</b>
                      <span className={styles.coachingCardSub}>
                        <WebIcon name="play" size={9} />
                        <span>
                          {monologue!.time || "Jump"}
                          {!focusedSpeaker && stats.speakers.length > 1 ? ` · ${monologue!.speaker}` : ""}
                        </span>
                      </span>
                    </button>
                  ) : (
                    <div className={styles.coachingCard} title={monologueBadge?.hint}>
                      <div className={styles.metricCardTop}>
                        <span className={styles.metricCardLabel}>Longest monologue</span>
                        {monologueBadge && (
                          <span className={`${styles.coachingBadge} ${badgeClassFor(monologueBadge)}`}>
                            {monologueBadge.label}
                          </span>
                        )}
                      </div>
                      <b className={styles.metricCardValue}>
                        {monologue ? formatTalkDuration(monologue.durationMs) : "—"}
                      </b>
                      <span className={styles.coachingCardSub}>
                        {monologue && !focusedSpeaker && stats.speakers.length > 1
                          ? monologue.speaker
                          : "continuous speech"}
                      </span>
                    </div>
                  )}

                  {canFilterQuestions ? (
                    <button
                      type="button"
                      className={`${styles.coachingCard} ${styles.coachingCardBtn}`}
                      aria-label={`Filter transcript by ${questionsAsked} questions asked`}
                      title="Show question segments in transcript"
                      onClick={() => {
                        if (activeFilter !== "questions") onSelectFilter("questions");
                      }}
                    >
                      <span className={styles.metricCardLabel}>Questions asked</span>
                      <b className={styles.metricCardValue}>{questionsAsked}</b>
                      <span className={styles.coachingCardSub}>
                        {focusedSpeaker ? "by speaker" : "view in transcript"}
                      </span>
                    </button>
                  ) : (
                    <div className={styles.coachingCard}>
                      <span className={styles.metricCardLabel}>Questions asked</span>
                      <b className={styles.metricCardValue}>{questionsAsked}</b>
                      <span className={styles.coachingCardSub}>
                        {focusedSpeaker ? "by speaker" : "in meeting"}
                      </span>
                    </div>
                  )}

                  <div className={styles.coachingCard} title={fillerBadge ? `${fillerBadge.hint} · ${fillerTooltip}` : fillerTooltip}>
                    <div className={styles.metricCardTop}>
                      <span className={styles.metricCardLabel}>Filler words</span>
                      {fillerBadge && (
                        <span className={`${styles.coachingBadge} ${badgeClassFor(fillerBadge)}`}>
                          {fillerBadge.label}
                        </span>
                      )}
                    </div>
                    <b className={styles.metricCardValue}>{fillerCount}</b>
                    <span className={styles.coachingCardSub}>
                      {fillersPerMin > 0 ? `${fillersPerMin}/min` : fillerCount === 0 ? "Clean" : "VI / EN"}
                    </span>
                  </div>

                  <div className={styles.coachingCard}>
                    <span className={styles.metricCardLabel}>Avg turn</span>
                    <b className={styles.metricCardValue}>
                      {avgTurnMs > 0 ? formatTalkDuration(avgTurnMs) : "—"}
                    </b>
                    <span className={styles.coachingCardSub}>
                      {turnCount} {turnCount === 1 ? "turn" : "turns"}
                    </span>
                  </div>
                </div>

                {stats.hasMeasuredOverlaps && (
                  <div className={styles.coachingOverlapRow}>
                    <span className={styles.dotWarn} aria-hidden="true" />
                    <span>Overlaps</span>
                    <span className={styles.coachingOverlapSub}>
                      {focusedSpeaker ? "initiated" : "cross-speaker"}
                    </span>
                    <b>{overlapsVal}</b>
                  </div>
                )}

                {topFillers.length > 0 && (
                  <div className={styles.coachingFillerStrip} aria-label="Top filler words">
                    {topFillers.slice(0, 3).map((item) => (
                      <span key={item.term} className={styles.coachingFillerPill}>
                        {item.term} ×{item.count}
                      </span>
                    ))}
                  </div>
                )}

                {compareSpeakers && stats.speakers.length >= 2 && (
                  <div className={styles.compareTableWrap} role="region" aria-label="Speaker comparison table">
                    <table className={styles.compareTable}>
                      <thead>
                        <tr>
                          <th scope="col">Speaker</th>
                          <th scope="col" title="Share of total spoken time">Share</th>
                          <th scope="col" title="Words per minute">WPM</th>
                          <th scope="col" title="Longest monologue">Mono</th>
                          <th scope="col" title="Questions asked">Qs</th>
                          <th scope="col" title="Filler words">Fill</th>
                        </tr>
                      </thead>
                      <tbody>
                        {stats.speakers.map((s) => {
                          const isSelected = activeSpeaker === s.speaker;
                          return (
                            <tr
                              key={s.speaker}
                              className={isSelected ? styles.compareRowActive : undefined}
                              onClick={() => onSelectSpeaker(s.speaker)}
                              title={`Filter transcript by ${s.speaker}`}
                            >
                              <td>
                                <button
                                  type="button"
                                  className={styles.compareSpeakerBtn}
                                  aria-pressed={isSelected}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onSelectSpeaker(s.speaker);
                                  }}
                                >
                                  <span
                                    className={styles.compareSpeakerDot}
                                    style={{ background: s.color }}
                                    aria-hidden="true"
                                  />
                                  <span>{s.speaker}</span>
                                </button>
                              </td>
                              <td>{s.sharePct}%</td>
                              <td>{s.wpm > 0 ? s.wpm : "—"}</td>
                              <td>{s.longestMonologue ? formatTalkDuration(s.longestMonologue.durationMs) : "—"}</td>
                              <td>{s.questionsAsked}</td>
                              <td>{s.fillerCount}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </section>
        );
      })()}

      {/* Topic Trackers */}
      <section className={styles.smartGroup} aria-label="Topic trackers">
        <div className={styles.smartGroupHeadRow}>
          <button
            type="button"
            className={styles.smartGroupToggle}
            aria-expanded={openTrackers}
            onClick={() => setOpenTrackers((v) => !v)}
          >
            <span>Topic Trackers</span>
            <WebIcon name={openTrackers ? "chevronUp" : "chevronDown"} size={14} />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label="Add topic tracker"
            title="Track a keyword in this meeting"
            onClick={() => {
              setOpenTrackers(true);
              setAddingTracker((v) => !v);
            }}
          >
            <WebIcon name="plus" size={14} />
          </button>
        </div>

        {openTrackers && (
          <>
            {addingTracker && (
              <form className={styles.trackerForm} onSubmit={addTracker}>
                <input
                  type="text"
                  className={styles.trackerInput}
                  aria-label="New topic keyword"
                  placeholder="Keyword (e.g. pricing, launch)"
                  value={trackerDraft}
                  onChange={(e) => setTrackerDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setTrackerDraft("");
                      setAddingTracker(false);
                    }
                  }}
                  autoFocus
                />
                <button type="submit" className={styles.primaryBtn} disabled={!trackerDraft.trim()}>
                  Add
                </button>
                <button
                  type="button"
                  className={styles.iconBtn}
                  aria-label="Cancel adding topic tracker"
                  title="Cancel"
                  onClick={() => {
                    setTrackerDraft("");
                    setAddingTracker(false);
                  }}
                >
                  <WebIcon name="close" size={13} />
                </button>
              </form>
            )}

            {trackers.length === 0 ? (
              <div className={styles.trackerEmpty}>
                <span className={styles.trackerHash} aria-hidden="true">
                  <WebIcon name="hash" size={14} />
                </span>
                <p>No topic tracker</p>
                <span>Track keywords across meetings to jump directly to mentions.</span>
              </div>
            ) : (
              <div className={styles.trackerList}>
                {trackers.map((item) => {
                  const active = activeTracker.toLowerCase() === item.term.toLowerCase();
                  return (
                    <div
                      key={item.term}
                      className={`${styles.trackerChipRow} ${active ? styles.trackerChipRowActive : ""} ${!active && item.hits === 0 ? styles.trackerChipEmpty : ""}`}
                    >
                      <button
                        type="button"
                        className={styles.trackerChipBtn}
                        aria-pressed={active}
                        onClick={() => onSelectTracker(active ? "" : item.term)}
                      >
                        <WebIcon name="hash" size={13} />
                        <span>{item.term}</span>
                        <span className={styles.trackerCount}>{item.hits}</span>
                      </button>
                      {item.custom && (
                        <button
                          type="button"
                          className={styles.iconBtn}
                          aria-label={`Remove ${item.term}`}
                          onClick={() => removeTracker(item.term)}
                        >
                          <WebIcon name="close" size={12} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {suggestedTopics.length > 0 && (
              <div className={styles.trackerSuggestWrap} role="group" aria-label="Suggested topic trackers">
                <span className={styles.trackerSuggestLabel}>From meeting chapters</span>
                <div className={styles.trackerSuggestList}>
                  {suggestedTopics.map((topic) => (
                    <button
                      key={topic}
                      type="button"
                      className={styles.trackerSuggestChip}
                      title={`Track and filter mentions of ${topic}`}
                      onClick={() => trackSuggestedTopic(topic)}
                    >
                      <WebIcon name="plus" size={11} />
                      <span>{topic}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </section>
    </aside>
  );
}
