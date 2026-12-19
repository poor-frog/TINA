"use client";
/** ExtensionProductPreview — Real live Product UI showcase for TinaLanding's
 *  #extension section: Google Meet call stage beside the MeetTINA Chrome Extension
 *  side panel with interactive Bilingual, 60-second Catch up, and Ask TINA tabs. */
import { useCallback, useEffect, useRef, useState } from "react";
import { LANDING_COPY, type LandingLang } from "./landingCopy";
import styles from "./extensionProductPreview.module.css";

export type ExtPreviewTab = "bilingual" | "catchup" | "ask";
type SpeakerKey = "minh" | "linh" | "daniel" | "tina";

const SPEAKER_CYCLE: readonly SpeakerKey[] = ["minh", "daniel", "tina", "linh"];

const MEET_PARTICIPANTS: ReadonlyArray<{
  id: SpeakerKey;
  initials: string;
  name: string;
  roleVi: string;
  roleEn: string;
  avatarTone: "slate" | "sand" | "rose" | "tina";
  isBot?: boolean;
}> = [
  { id: "minh", initials: "MN", name: "Minh", roleVi: "Product", roleEn: "Product", avatarTone: "slate" },
  { id: "linh", initials: "LH", name: "Linh", roleVi: "Ops", roleEn: "Ops", avatarTone: "sand" },
  { id: "daniel", initials: "DL", name: "Daniel", roleVi: "Partner", roleEn: "Partner", avatarTone: "rose" },
  { id: "tina", initials: "T", name: "TINA", roleVi: "Voice Agent", roleEn: "Voice Agent", avatarTone: "tina", isBot: true },
];

const TAB_ORDER: readonly ExtPreviewTab[] = ["bilingual", "catchup", "ask"];

export function ExtensionProductPreview({
  lang,
  extTab,
  onSelectTab,
  wikiSaved,
  onToggleWikiSaved,
}: {
  lang: LandingLang;
  extTab: ExtPreviewTab;
  onSelectTab: (tab: ExtPreviewTab) => void;
  wikiSaved: boolean;
  onToggleWikiSaved: () => void;
}) {
  const copy = LANDING_COPY[lang];
  const wrapRef = useRef<HTMLDivElement>(null);
  const [speaker, setSpeaker] = useState<SpeakerKey>("tina");
  const [autoplay, setAutoplay] = useState(true);
  const [inView, setInView] = useState(true);
  const [tabVisible, setTabVisible] = useState(true);
  const prevTabIdxRef = useRef(TAB_ORDER.indexOf(extTab));
  const [panelDir, setPanelDir] = useState<"next" | "prev">("next");

  const activeTabIdx = Math.max(0, TAB_ORDER.indexOf(extTab));

  useEffect(() => {
    const nextIdx = TAB_ORDER.indexOf(extTab);
    if (nextIdx !== prevTabIdxRef.current) {
      setPanelDir(nextIdx >= prevTabIdxRef.current ? "next" : "prev");
      prevTabIdxRef.current = nextIdx;
    }
  }, [extTab]);

  // Animate UI Rule A4: pause interval & CSS loops off-screen or when tab is hidden
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => setInView(entries.some((entry) => entry.isIntersecting)),
      { threshold: 0.05 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setTabVisible(document.visibilityState !== "hidden");
    onVis();
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const loopActive = inView && tabVisible;

  useEffect(() => {
    if (!autoplay || !loopActive || typeof window === "undefined") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

    const timer = window.setInterval(() => {
      setSpeaker((cur) => SPEAKER_CYCLE[(SPEAKER_CYCLE.indexOf(cur) + 1) % SPEAKER_CYCLE.length]);
    }, 3400);

    return () => window.clearInterval(timer);
  }, [autoplay, loopActive]);

  const handleSelectSpeaker = useCallback(
    (next: SpeakerKey) => {
      setAutoplay(false);
      setSpeaker(next);
      if (next === "tina") onSelectTab("ask");
      else onSelectTab("bilingual");
    },
    [onSelectTab],
  );

  const handleSelectTab = useCallback(
    (tab: ExtPreviewTab) => {
      setAutoplay(false);
      onSelectTab(tab);
      if (tab === "ask") setSpeaker("tina");
      else if (tab === "catchup") setSpeaker("linh");
    },
    [onSelectTab],
  );

  const tinaActive = speaker === "tina" || extTab === "ask";
  const voiceStatusLabel = tinaActive
    ? lang === "vi" ? "Đang trả lời" : "Speaking"
    : speaker === "linh"
      ? lang === "vi" ? "Đang nghe…" : "Listening…"
      : lang === "vi" ? "Đang dịch" : "Live VI+EN";

  return (
    <div
      ref={wrapRef}
      className={`${styles.wrap} ${!loopActive ? styles.wrapPaused : ""}`}
      aria-label="TINA Chrome Extension interactive preview"
    >
      <div className={styles.window}>
        {/* Browser chrome */}
        <div className={styles.chrome}>
          <span className={styles.chromeDots} aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <div className={styles.urlBar}>
            <span className={styles.meetMark} aria-hidden="true">
              <svg viewBox="0 0 24 24" width={13} height={13} fill="none">
                <rect x="2.5" y="5.5" width="12.5" height="13" rx="2.5" fill="#00AC47" />
                <path d="M15 10l5.5-3.6v11.2L15 14v-4Z" fill="#00832D" />
              </svg>
            </span>
            <span className={styles.urlText}>meet.google.com/q4-enterprise-sync</span>
          </div>
          <span className={styles.livePill}>
            <span className={styles.liveDot} aria-hidden="true" />
            <span>LIVE · 14:22</span>
          </span>
        </div>

        {/* Product split: Google Meet call + MeetTINA Chrome Extension side panel */}
        <div className={styles.workspace}>
          {/* Left: Google Meet call stage */}
          <div className={styles.meetStage}>
            <div className={styles.meetHeader}>
              <span className={styles.meetTitle}>
                {lang === "vi" ? "Đồng bộ triển khai Q4" : "Q4 Enterprise Sync"}
              </span>
              <span className={styles.langBadge}>VI ⇄ EN</span>
            </div>

            <div className={styles.tileGrid} role="group" aria-label={lang === "vi" ? "Người tham gia Google Meet" : "Google Meet participants"}>
              {MEET_PARTICIPANTS.map((p) => {
                const active = speaker === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`${styles.tile} ${p.isBot ? styles.tileBot : ""} ${active ? styles.tileActive : ""}`}
                    aria-label={`${p.name} (${lang === "vi" ? p.roleVi : p.roleEn})`}
                    aria-pressed={active}
                    onClick={() => handleSelectSpeaker(p.id)}
                  >
                    <div className={styles.tileCenter}>
                      <span
                        className={`${styles.avatar} ${styles[`avatar_${p.avatarTone}`]} ${active ? styles.avatarSpeaking : ""}`}
                        aria-hidden="true"
                      >
                        {p.isBot ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src="/tina-logo.svg" alt="" width={20} height={20} />
                        ) : (
                          p.initials
                        )}
                      </span>
                      {p.isBot && active && (
                        <span className={styles.eq} aria-hidden="true">
                          <i />
                          <i />
                          <i />
                          <i />
                        </span>
                      )}
                    </div>
                    <div className={styles.tileFoot}>
                      <span className={styles.tileName}>{p.name}</span>
                      <span className={styles.tileRole}>{lang === "vi" ? p.roleVi : p.roleEn}</span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Minimal Google Meet call dock */}
            <div className={styles.meetDock} aria-hidden="true">
              <span className={styles.dockBtn}>
                <svg viewBox="0 0 24 24" width={12} height={12} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="9" y="3" width="6" height="11" rx="3" />
                  <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
                </svg>
              </span>
              <span className={styles.dockBtn}>
                <svg viewBox="0 0 24 24" width={12} height={12} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="6" width="13" height="12" rx="2" />
                  <path d="m16 10 5-3v10l-5-3" />
                </svg>
              </span>
              <span className={`${styles.dockBtn} ${styles.dockBtnCc}`}>CC</span>
              <span className={`${styles.dockBtn} ${styles.dockBtnActive}`}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/tina-logo.svg" alt="" width={12} height={12} />
              </span>
            </div>
          </div>

          {/* Right: MeetTINA Chrome Extension side panel */}
          <div className={styles.panel}>
            <div className={styles.panelHead}>
              <div className={styles.panelBrand}>
                <span className={styles.panelLogo} aria-hidden="true">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/tina-logo.svg" alt="" width={13} height={13} />
                </span>
                <strong>MeetTINA</strong>
              </div>
              <span className={`${styles.voiceState} ${tinaActive ? styles.voiceStateSpeaking : ""}`}>
                <span className={styles.voiceOrb} aria-hidden="true" />
                <span>{voiceStatusLabel}</span>
              </span>
            </div>

            <div
              className={styles.tabBar}
              role="tablist"
              aria-label="Chrome Extension features"
              style={{ "--ext-tab-idx": activeTabIdx } as React.CSSProperties}
            >
              <span className={styles.tabHighlight} aria-hidden="true" />
              <button
                type="button"
                role="tab"
                aria-selected={extTab === "bilingual"}
                className={`${styles.tabBtn} ${extTab === "bilingual" ? styles.tabBtnActive : ""}`}
                onClick={() => handleSelectTab("bilingual")}
              >
                {copy.extension.tabs.bilingual}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={extTab === "catchup"}
                className={`${styles.tabBtn} ${extTab === "catchup" ? styles.tabBtnActive : ""}`}
                onClick={() => handleSelectTab("catchup")}
              >
                {copy.extension.tabs.catchup}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={extTab === "ask"}
                className={`${styles.tabBtn} ${extTab === "ask" ? styles.tabBtnActive : ""}`}
                onClick={() => handleSelectTab("ask")}
              >
                {copy.extension.tabs.ask}
              </button>
            </div>

            <div className={styles.panelBody} role="tabpanel">
              <div
                key={extTab}
                className={`${styles.panelSwap} ${panelDir === "next" ? styles.panelSwapNext : styles.panelSwapPrev}`}
              >
              {extTab === "bilingual" && (
                <div className={styles.feed}>
                  {copy.extension.bilingualRows.map((row, idx) => {
                    const rowSpeaker: SpeakerKey = idx === 0 ? "minh" : "daniel";
                    const active = speaker === rowSpeaker;
                    return (
                      <div
                        key={row.time}
                        className={`${styles.feedCard} ${active ? styles.feedCardActive : ""}`}
                      >
                        <div className={styles.rowMeta}>
                          <span className={styles.rowSpeaker}>{row.speaker}</span>
                          <span className={styles.rowBadge}>{row.time}</span>
                        </div>
                        <p className={styles.rowVi}>{row.vi}</p>
                        <p className={styles.rowEn}>{row.en}</p>
                      </div>
                    );
                  })}
                  <div className={`${styles.feedCard} ${styles.feedCardAgent} ${speaker === "tina" ? styles.feedCardActive : ""}`}>
                    <div className={styles.rowMeta}>
                      <span className={styles.rowSpeaker}>
                        <span className={styles.agentDot} aria-hidden="true" />
                        TINA Agent
                      </span>
                      <span className={styles.rowBadge}>VOICE TTS</span>
                    </div>
                    <p className={styles.rowVi}>{copy.extension.askAnswer}</p>
                    <span className={styles.rowCite}>{copy.extension.askCitation}</span>
                  </div>
                </div>
              )}

              {extTab === "catchup" && (
                <div className={styles.catchupBox}>
                  <span className={styles.catchupTag}>{copy.extension.catchupWindow}</span>
                  <p className={styles.catchupLead}>{copy.extension.catchupSummary}</p>
                  <ul className={styles.catchupList}>
                    {copy.extension.catchupBullets.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}

              {extTab === "ask" && (
                <div className={styles.askBox}>
                  <div className={styles.askQ}>{copy.extension.askQuestion}</div>
                  <div className={styles.askA}>
                    <div className={styles.rowMeta}>
                      <span className={styles.rowSpeaker}>
                        <span className={styles.agentDot} aria-hidden="true" />
                        TINA Agent
                      </span>
                      <span className={styles.rowBadge}>CITED</span>
                    </div>
                    <p className={styles.askAnswerText}>{copy.extension.askAnswer}</p>
                    <span className={styles.rowCite}>{copy.extension.askCitation}</span>
                    <button
                      type="button"
                      className={`${styles.wikiBtn} ${wikiSaved ? styles.wikiBtnSaved : ""}`}
                      onClick={onToggleWikiSaved}
                    >
                      <span
                        className={styles.swapBox}
                        data-sizer-a={copy.extension.askWikiBtn}
                        data-sizer-b={copy.extension.askWikiSaved}
                      >
                        <span key={wikiSaved ? "saved" : "idle"} className={styles.swapLabel}>
                          {wikiSaved ? copy.extension.askWikiSaved : copy.extension.askWikiBtn}
                        </span>
                      </span>
                    </button>
                  </div>
                </div>
              )}
              </div>
            </div>

            <div className={styles.panelFoot}>
              <span className={styles.syncStatus}>
                <span className={styles.syncCheck} aria-hidden="true">✓</span>
                <span>{lang === "vi" ? "Đã đồng bộ Wiki & Tasks" : "Synced to Wiki & Tasks"}</span>
              </span>
              <span className={styles.panelMode}>VI + EN</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
