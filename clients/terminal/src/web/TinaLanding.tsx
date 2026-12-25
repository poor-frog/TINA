"use client";
/** TinaLanding — Bilingual (EN / VI, English default) editorial pre-login landing
 *  & OAuth gate for TINA. Built for teams and enterprises: real-time VI+EN bilingual
 *  transcription, "Tina ơi" Voice TTS with source citations, Google Meet Chrome Extension
 *  spotlight, interactive cel-animated Hero scene, and private-infrastructure governance. */
import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import { CopyButton } from "@animate-ui/react/primitives/buttons/copy";
import { Effects } from "@animate-ui/react/primitives/effects/effect";
import { Shine } from "@animate-ui/react/primitives/effects/shine";
import { HighlightText } from "@animate-ui/react/primitives/texts/highlight";
import {
  blur,
  scale,
  transition as motionTransition,
  useShouldReduceMotion,
  useTempoTransition,
} from "@animate-ui/react/utils/motion";
import { ExtensionProductPreview, type ExtPreviewTab } from "./ExtensionProductPreview";
import { HeroMeetingScene } from "./HeroMeetingScene";
import { WebIcon } from "./Icons";
import { LandingKnowledgeGraphCard } from "./LandingKnowledgeGraphCard";
import { LANDING_COPY, type LandingLang } from "./landingCopy";
import { MotionLink } from "./MotionLink";
import { PrivateInfraIso } from "./PrivateInfraIso";
import { StepScene } from "./StepScene";
import { TinaFooter } from "./TinaFooter";
import "./lucian/lucianTokens.css";
import { LucianAutomationFlow } from "./lucian/LucianAutomationFlow";
import { LucianBentoGrid } from "./lucian/LucianBentoGrid";
import { LucianCursorGlowGrid } from "./lucian/LucianCursorGlowGrid";
import { LucianGlowCta } from "./lucian/LucianGlowCta";
import {
  TetGreetingBadge,
  TetHeaderLanterns,
  TetHeroDecor,
  TetPetalsLayer,
  TetQuickToggle,
} from "./tet/TetDecorations";
import { TetBrandLogo } from "./tet/TetIcons";
import { useUiTheme } from "../app/theme";
import styles from "./tinaLanding.module.css";
import "./tokens.css";

const LANG_STORAGE_KEY = "tina.landing.lang";

export interface TinaLandingProps {
  claiming: boolean;
  providers: { google: boolean; microsoft: boolean };
  directLoginAvailable: boolean;
  showDebug: boolean;
  onToggleDebug: () => void;
  email: string;
  onEmailChange: (value: string) => void;
  submitting: boolean;
  error: string | null;
  onDirectSubmit: (e: FormEvent) => void;
  onOAuthSignIn: (provider: "google" | "microsoft") => void;
  googleIcon: ReactNode;
  microsoftIcon: ReactNode;
}

export function TinaLanding({
  claiming,
  providers,
  directLoginAvailable,
  showDebug,
  onToggleDebug,
  email,
  onEmailChange,
  submitting,
  error,
  onDirectSubmit,
  onOAuthSignIn,
  googleIcon,
  microsoftIcon,
}: TinaLandingProps) {
  const [lang, setLang] = useState<LandingLang>("en");
  const [uiTheme] = useUiTheme();
  const [scrolled, setScrolled] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [tickerPaused, setTickerPaused] = useState(false);
  const [tickerInView, setTickerInView] = useState(true);
  const [tabVisible, setTabVisible] = useState(true);
  const [extTab, setExtTab] = useState<ExtPreviewTab>("bilingual");
  const [wikiSaved, setWikiSaved] = useState(false);
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [kgPulseKey, setKgPulseKey] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const tickerRef = useRef<HTMLDivElement>(null);
  const scrollBarRef = useRef<HTMLDivElement>(null);
  const navLinksRef = useRef<HTMLDivElement>(null);
  const navHighlightRef = useRef<HTMLSpanElement>(null);
  const scrolledRef = useRef(false);
  const reduceMotion = useShouldReduceMotion();
  const menuTransition = useTempoTransition(motionTransition.menu);

  const copy = LANDING_COPY[lang];
  const hasOAuth = providers.google || providers.microsoft;
  const tickerAction = tickerPaused ? copy.ticker.resume : copy.ticker.pause;
  const tickerEffectivePaused = tickerPaused || !tickerInView || !tabVisible;

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(LANG_STORAGE_KEY);
      if (saved === "vi" || saved === "en") setLang(saved);
    } catch {
      // Ignore storage access errors in restricted contexts.
    }
  }, []);

  const switchLang = (next: LandingLang) => {
    setLang(next);
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, next);
    } catch {
      // Ignore storage access errors.
    }
  };

  // Animate UI Rule A10: drive scroll progress bar via DOM transform ref (zero React re-renders per scroll frame)
  useEffect(() => {
    const onScroll = () => {
      const y = window.scrollY || 0;
      const nextScrolled = y > 12;
      if (nextScrolled !== scrolledRef.current) {
        scrolledRef.current = nextScrolled;
        setScrolled(nextScrolled);
      }
      const max = document.documentElement.scrollHeight - window.innerHeight;
      const ratio = max > 0 ? Math.min(1, Math.max(0, y / max)) : 0;
      if (scrollBarRef.current) {
        scrollBarRef.current.style.transform = `scaleX(${ratio})`;
      }
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // Animate UI page recipe: reveal below-the-fold sections once on scroll (and immediately on keyboard focus, Rule A17)
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const targets = Array.from(root.querySelectorAll<HTMLElement>("[data-reveal]"));
    if (targets.length === 0) return;
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || typeof IntersectionObserver === "undefined") {
      targets.forEach((el) => el.setAttribute("data-revealed", "true"));
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.setAttribute("data-revealed", "true");
            io.unobserve(entry.target);
          }
        }
      },
      { threshold: 0.08, rootMargin: "0px 0px -40px 0px" },
    );
    targets.forEach((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.top < window.innerHeight * 0.96) {
        el.setAttribute("data-revealed", "true");
      } else {
        el.setAttribute("data-reveal-ready", "true");
        io.observe(el);
      }
    });
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLElement | null;
      const host = target?.closest<HTMLElement>("[data-reveal]");
      if (host && host.getAttribute("data-revealed") !== "true") {
        host.setAttribute("data-revealed", "true");
        io.unobserve(host);
      }
    };
    root.addEventListener("focusin", onFocusIn);
    return () => {
      io.disconnect();
      root.removeEventListener("focusin", onFocusIn);
    };
  }, []);

  const moveNavHighlight = (el: HTMLAnchorElement) => {
    const container = navLinksRef.current;
    const pill = navHighlightRef.current;
    if (!container || !pill) return;
    const cr = container.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    pill.style.transform = `translate3d(${(er.left - cr.left).toFixed(1)}px, 0, 0)`;
    pill.style.width = `${er.width.toFixed(1)}px`;
    pill.style.opacity = "1";
  };

  const clearNavHighlight = () => {
    if (navHighlightRef.current) {
      navHighlightRef.current.style.opacity = "0";
    }
  };

  // Animate UI Rule A4: pause marquee ticker when off-screen or when tab is hidden
  useEffect(() => {
    const el = tickerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => setTickerInView(entries.some((entry) => entry.isIntersecting)),
      { threshold: 0.02 },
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

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuOpen]);

  const triggerPrimarySignIn = () => {
    if (providers.google) {
      onOAuthSignIn("google");
      return;
    }
    if (providers.microsoft) {
      onOAuthSignIn("microsoft");
      return;
    }
    const el = document.getElementById("signin");
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  return (
    <div ref={rootRef} className={`tina-landing ${styles.root}`} lang={lang}>
      <TetPetalsLayer />
      <div className={styles.grain} aria-hidden="true" />
      <div ref={scrollBarRef} className={styles.scrollBar} style={{ transform: "scaleX(0)" }} aria-hidden="true" />

      <header className={`${styles.navWrap} ${scrolled ? styles.navWrapScrolled : ""}`}>
        <TetHeaderLanterns variant="landing" />
        <div className={styles.container}>
          <nav className={styles.navRow} aria-label="Primary">
            <a className={styles.wordmark} href="#home-hero" aria-label="TINA home">
              <span className={styles.wordmarkBadge}>
                {uiTheme === "tet-2027" ? (
                  <TetBrandLogo size={20} />
                ) : (
                  /* eslint-disable-next-line @next/next/no-img-element */
                  <img src="/tina-logo.svg" alt="" width={20} height={20} />
                )}
              </span>
              <span className={styles.wordmarkName}>TINA</span>
            </a>

            <div
              ref={navLinksRef}
              className={styles.navLinks}
              onPointerLeave={(e) => {
                if (e.pointerType !== "touch") clearNavHighlight();
              }}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) clearNavHighlight();
              }}
            >
              <span ref={navHighlightRef} className={styles.navHoverPill} aria-hidden="true" />
              <a href="#extension" onPointerEnter={(e) => { if (e.pointerType !== "touch") moveNavHighlight(e.currentTarget); }} onFocus={(e) => moveNavHighlight(e.currentTarget)}>{copy.nav.extension}</a>
              <a href="#how" onPointerEnter={(e) => { if (e.pointerType !== "touch") moveNavHighlight(e.currentTarget); }} onFocus={(e) => moveNavHighlight(e.currentTarget)}>{copy.nav.how}</a>
              <a href="#use-cases" onPointerEnter={(e) => { if (e.pointerType !== "touch") moveNavHighlight(e.currentTarget); }} onFocus={(e) => moveNavHighlight(e.currentTarget)}>{copy.nav.useCases}</a>
              <a href="#privacy" onPointerEnter={(e) => { if (e.pointerType !== "touch") moveNavHighlight(e.currentTarget); }} onFocus={(e) => moveNavHighlight(e.currentTarget)}>{copy.nav.privacy}</a>
              <a href="#faq" onPointerEnter={(e) => { if (e.pointerType !== "touch") moveNavHighlight(e.currentTarget); }} onFocus={(e) => moveNavHighlight(e.currentTarget)}>{copy.nav.faq}</a>
            </div>

            <div className={styles.navActions}>
              <TetQuickToggle compact />
              <div
                className={styles.langSwitch}
                role="group"
                aria-label="Language"
                style={{ "--lang-idx": lang === "en" ? 0 : 1 } as CSSProperties}
              >
                <span className={styles.langIndicator} aria-hidden="true" />
                <button
                  type="button"
                  className={`${styles.langBtn} ${lang === "en" ? styles.langBtnActive : ""}`}
                  aria-pressed={lang === "en"}
                  onClick={() => switchLang("en")}
                >
                  EN
                </button>
                <button
                  type="button"
                  className={`${styles.langBtn} ${lang === "vi" ? styles.langBtnActive : ""}`}
                  aria-pressed={lang === "vi"}
                  onClick={() => switchLang("vi")}
                >
                  VI
                </button>
              </div>

              <button
                type="button"
                className={`${styles.button} ${styles.buttonDark} ${styles.navSignIn}`}
                onClick={triggerPrimarySignIn}
              >
                <span>{claiming ? copy.nav.claimAdmin : copy.nav.signIn}</span>
              </button>

              <button
                type="button"
                className={styles.navToggle}
                aria-label={copy.nav.toggleNav}
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((v) => !v)}
              >
                <span />
                <span />
                <span />
              </button>
            </div>
          </nav>
        </div>

        <AnimatePresence>
          {menuOpen && (
            <motion.nav
              key="mobile-menu"
              className={styles.mobileMenu}
              aria-label="Mobile navigation"
              style={{ transformOrigin: "top center" }}
              initial={{
                opacity: 0,
                filter: blur.surface,
                transform: reduceMotion ? "scale(1)" : `translateY(-8px) scale(${scale.menu})`,
              }}
              animate={{
                opacity: 1,
                filter: "blur(0px)",
                transform: "translateY(0px) scale(1)",
                transition: menuTransition,
              }}
              exit={{
                opacity: 0,
                filter: blur.surface,
                transform: reduceMotion ? "scale(1)" : `translateY(-6px) scale(${scale.menu})`,
                transition: menuTransition,
              }}
            >
              <a href="#extension" onClick={() => setMenuOpen(false)}>{copy.nav.extension}</a>
              <a href="#how" onClick={() => setMenuOpen(false)}>{copy.nav.how}</a>
              <a href="#use-cases" onClick={() => setMenuOpen(false)}>{copy.nav.useCases}</a>
              <a href="#privacy" onClick={() => setMenuOpen(false)}>{copy.nav.privacy}</a>
              <a href="#faq" onClick={() => setMenuOpen(false)}>{copy.nav.faq}</a>
            </motion.nav>
          )}
        </AnimatePresence>
      </header>

      <main className={styles.main}>
        {/* HERO + OAUTH SIGN-IN + INTERACTIVE SCENE */}
        <section className={styles.homeHero} id="home-hero">
          <TetHeroDecor variant="landing" />
          <div className={styles.container}>
            <div className={styles.heroGrid}>
              <div className={styles.heroCopy}>
                <TetGreetingBadge lang={lang} />
                {claiming && (
                  <div className={styles.claimBadge}>
                    <span className={styles.claimDot} aria-hidden="true" />
                    <span>{copy.hero.claimBadge}</span>
                  </div>
                )}

                <div className={styles.heroHeadingGroup}>
                  <h1 className={styles.heroTitle}>
                    {claiming ? copy.hero.claimHeading : copy.hero.titleLine1}
                  </h1>
                  {!claiming && (
                    <p className={styles.heroSubline}>{copy.hero.titleLine2}</p>
                  )}
                </div>

                <p className={styles.heroLead}>
                  {claiming ? copy.hero.claimLead : copy.hero.lead}
                </p>

                <div className={styles.authBox} id="signin">
                  {claiming && !hasOAuth && directLoginAvailable && (
                    <div className={styles.notice}>
                      {copy.hero.devNoticePrefix}
                      <code>GOOGLE_CLIENT_ID</code>/<code>SECRET</code> · <code>MICROSOFT_CLIENT_ID</code>/<code>SECRET</code>
                      {copy.hero.devNoticeSuffix}
                    </div>
                  )}

                  {claiming && !hasOAuth && !directLoginAvailable && (
                    <div className={styles.notice}>{copy.hero.noOAuthClaimNotice}</div>
                  )}

                  {!claiming && !hasOAuth && !directLoginAvailable && (
                    <div className={styles.notice}>{copy.hero.noOAuthNotice}</div>
                  )}

                  <div className={styles.heroActions}>
                    {providers.google && (
                      <Shine asChild enableOnHover color="#ffffff" opacity={0.35} duration={850}>
                        <button
                          type="button"
                          className={`${styles.button} ${styles.buttonLime} ${styles.oauthBtn}`}
                          onClick={() => onOAuthSignIn("google")}
                        >
                          {googleIcon}
                          <span>{copy.hero.googleCta}</span>
                        </button>
                      </Shine>
                    )}

                    {providers.microsoft && (
                      <button
                        type="button"
                        className={`${styles.button} ${styles.oauthBtn}`}
                        onClick={() => onOAuthSignIn("microsoft")}
                      >
                        {microsoftIcon}
                        <span>{copy.hero.microsoftCta}</span>
                      </button>
                    )}

                    <a className={styles.buttonPlain} href="#extension">
                      <span>{copy.hero.secondaryCta}</span>
                    </a>
                  </div>

                  {hasOAuth && directLoginAvailable && (
                    <button type="button" className={styles.debugToggle} onClick={onToggleDebug}>
                      {showDebug ? copy.hero.debugHide : copy.hero.debugShow}
                    </button>
                  )}

                  {directLoginAvailable && (!hasOAuth || showDebug) && (
                    <form className={styles.directForm} onSubmit={onDirectSubmit}>
                      <div className={styles.directHint}>
                        {claiming && !hasOAuth ? copy.hero.directHintClaim : copy.hero.directHintDebug}
                      </div>
                      <div className={styles.directRow}>
                        <input
                          type="email"
                          required
                          className={styles.directInput}
                          value={email}
                          onChange={(e) => onEmailChange(e.target.value)}
                          placeholder="you@example.test"
                        />
                        <button
                          type="submit"
                          className={`${styles.button} ${styles.buttonDark}`}
                          disabled={!email.trim() || submitting}
                        >
                          {submitting
                            ? copy.hero.directSubmitting
                            : claiming
                              ? copy.hero.directSubmitAdmin
                              : copy.hero.directSubmit}
                        </button>
                      </div>
                      {error && (
                        <div role="alert" className={styles.directError}>
                          {error}
                        </div>
                      )}
                    </form>
                  )}

                  {claiming && <p className={styles.claimFoot}>{copy.hero.claimFoot}</p>}

                </div>
              </div>

              <HeroMeetingScene lang={lang} />
            </div>
          </div>
        </section>

        <div ref={tickerRef} className={styles.ticker} role="region" aria-label={copy.ticker.label}>
          <div className={styles.tickerViewport}>
            <div className={styles.tickerTrack} data-paused={tickerEffectivePaused}>
              {[false, true].map((duplicate) => (
                <ul key={String(duplicate)} className={styles.tickerList} role="list" aria-hidden={duplicate || undefined}>
                  {copy.ticker.items.map((label) => (
                    <li key={label} className={styles.tickerItem}>
                      <span>{label}</span>
                      <span className={styles.tickerStar} aria-hidden="true">✦</span>
                    </li>
                  ))}
                </ul>
              ))}
            </div>
          </div>
          <button
            type="button"
            className={styles.tickerToggle}
            aria-label={tickerAction}
            title={tickerAction}
            onClick={() => setTickerPaused((paused) => !paused)}
          >
            <WebIcon name={tickerPaused ? "play" : "pause"} size={16} />
          </button>
        </div>

        {/* 01 · TINA CHROME EXTENSION SPOTLIGHT */}
        <section className={`${styles.homeSection} ${styles.homeSectionTinted} ${styles.revealSection}`} id="extension" data-reveal="">
          <div className={styles.squiggle} aria-hidden="true" />
          <div className={styles.container}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionLabel}>{copy.extension.label}</span>
              <h2 className={styles.sectionTitle}>
                {copy.extension.titleLead}
                <HighlightText
                  text={copy.extension.titleSerif}
                  inView
                  inViewOnce
                  className={styles.titleHighlight}
                />
              </h2>
              <p className={styles.sectionSub}>{copy.extension.sub}</p>
            </div>

            <div className={styles.extGrid}>
              <div className={styles.extPoints}>
                <Effects
                  asChild
                  inView
                  inViewOnce
                  fade
                  slide={{ offset: 14 }}
                  blur={{ initialBlur: 3 }}
                  holdDelay={80}
                >
                  {copy.extension.points.map((pt) => (
                    <article key={pt.tag} className={styles.extPointCard}>
                      <div className={styles.extPointHead}>
                        <span className={styles.extPointTag}>{pt.tag}</span>
                        <h3>{pt.title}</h3>
                      </div>
                      <p>{pt.body}</p>
                    </article>
                  ))}
                </Effects>
              </div>

              <ExtensionProductPreview
                lang={lang}
                extTab={extTab}
                onSelectTab={setExtTab}
                wikiSaved={wikiSaved}
                onToggleWikiSaved={() => setWikiSaved((v) => !v)}
              />
            </div>
          </div>
        </section>

        {/* 03 · HOW IT WORKS (3 hand-drawn illustration cards) */}
        <section className={`${styles.homeHow} ${styles.revealSection}`} id="how" data-reveal="">
          <div className={styles.container}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionLabel}>{copy.how.label}</span>
              <h2 className={styles.sectionTitle}>
                {copy.how.titleLine1}
                {" "}
                {copy.how.titleSerif}
                {copy.how.titleLine2Rest}
              </h2>
              <p className={styles.sectionSub}>{copy.how.sub}</p>
            </div>

            <div className={styles.stepsGrid}>
              <Effects
                asChild
                inView
                inViewOnce
                fade
                slide={{ offset: 16 }}
                blur={{ initialBlur: 4 }}
                holdDelay={90}
              >
                <article key="step-1" className={styles.stepCard}>
                  <div className={styles.stepArt}>
                    <StepScene step={1} />
                  </div>
                  <div className={styles.stepBody}>
                    <div className={styles.stepKicker}>
                      <span className={styles.stepNumber}>01</span>
                      <span className={styles.stepSymbol} aria-hidden="true">↓</span>
                      <span>{copy.how.steps[0].kicker}</span>
                    </div>
                    <h3>{copy.how.steps[0].title}</h3>
                    <p>{copy.how.steps[0].body}</p>
                  </div>
                </article>

                <article key="step-2" className={styles.stepCard}>
                  <div className={styles.stepArt}>
                    <StepScene step={2} />
                  </div>
                  <div className={styles.stepBody}>
                    <div className={styles.stepKicker}>
                      <span className={styles.stepNumber}>02</span>
                      <span className={`${styles.stepSymbol} ${styles.stepSymbolBlue}`} aria-hidden="true">◇</span>
                      <span>{copy.how.steps[1].kicker}</span>
                    </div>
                    <h3>{copy.how.steps[1].title}</h3>
                    <p>{copy.how.steps[1].body}</p>
                  </div>
                </article>

                <article key="step-3" className={styles.stepCard}>
                  <div className={styles.stepArt}>
                    <StepScene step={3} />
                  </div>
                  <div className={styles.stepBody}>
                    <div className={styles.stepKicker}>
                      <span className={styles.stepNumber}>03</span>
                      <span>{copy.how.steps[2].kicker}</span>
                    </div>
                    <h3>{copy.how.steps[2].title}</h3>
                    <p>{copy.how.steps[2].body}</p>
                    <CopyButton
                      type="button"
                      content={copy.how.steps[2].wakePrompt}
                      copied={copiedPrompt}
                      onCopiedChange={(next) => setCopiedPrompt(next)}
                      delay={1800}
                      className={styles.snippet}
                    >
                      <code>“{copy.how.steps[2].wakePrompt}”</code>
                      <span
                        className={`${styles.copyStatus} ${copiedPrompt ? styles.copyStatusDone : ""}`}
                        data-sizer-a={copy.how.copy}
                        data-sizer-b={copy.how.copied}
                      >
                        <span key={copiedPrompt ? "copied" : "copy"} className={styles.copyLabel}>
                          {copiedPrompt ? copy.how.copied : copy.how.copy}
                        </span>
                      </span>
                    </CopyButton>
                  </div>
                </article>
              </Effects>
            </div>

            <h3 className={styles.workflowHeading}>{copy.how.workflowHeading}</h3>
            <div className={styles.howInteractiveRow}>
              <LucianAutomationFlow lang={lang} onRunComplete={() => setKgPulseKey((k) => k + 1)} />
              <LandingKnowledgeGraphCard lang={lang} pulseKey={kgPulseKey} />
            </div>
          </div>
        </section>

        {/* 04 · SYNCED SURFACES + ENTERPRISE USE CASES */}
        <section className={`${styles.homeSection} ${styles.homeSectionTinted} ${styles.revealSection}`} id="use-cases" data-reveal="">
          <div className={styles.squiggle} aria-hidden="true" />
          <div className={styles.container}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionLabel}>{copy.useCases.label}</span>
              <h2 className={styles.sectionTitle}>
                {copy.useCases.titleLead}
                {copy.useCases.titleSerif}
                {copy.useCases.titleTail}
              </h2>
              <p className={styles.sectionSub}>{copy.useCases.sub}</p>
            </div>

            <LucianBentoGrid lang={lang} />

            <div className={styles.casesBlock}>
              <h3 className={styles.casesSubhead}>{copy.useCases.casesHeading}</h3>
              <LucianCursorGlowGrid items={copy.useCases.cases} ariaLabel={copy.useCases.casesHeading} />
            </div>
          </div>
        </section>

        {/* 05 · PRIVACY + SUPPORTED PLATFORMS & MODELS */}
        <section className={`${styles.homeSection} ${styles.revealSection}`} id="privacy" data-reveal="">
          <div className={styles.squiggle} aria-hidden="true" />
          <div className={styles.container}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionLabel}>{copy.privacy.label}</span>
              <h2 className={styles.sectionTitle}>
                {copy.privacy.titleLead}
                {copy.privacy.titleSerif}
              </h2>
              <p className={styles.sectionSub}>{copy.privacy.sub}</p>
              <MotionLink className={styles.privacyPolicyLink} href="/privacy" direction="forward">
                {copy.privacy.policyLink} <span aria-hidden="true">↗</span>
              </MotionLink>
            </div>

            <div className={styles.privacyLayout}>
              <div className={styles.privacyDiagram}>
                <PrivateInfraIso lang={lang} />
              </div>

              <div className={styles.privacyClaims}>
                <Effects
                  asChild
                  inView
                  inViewOnce
                  fade
                  slide={{ offset: 16 }}
                  blur={{ initialBlur: 4 }}
                  holdDelay={85}
                >
                  {copy.privacy.cards.map((card) => (
                    <article key={card.tag} className={`${styles.modeCard} ${styles.inkCard}`}>
                      <span className={styles.miniLabel}>{card.tag}</span>
                      <h3>{card.title}</h3>
                      <p>{card.body}</p>
                    </article>
                  ))}
                </Effects>
              </div>
            </div>

            <div className={styles.platformWrap} id="platforms">
              <div className={styles.platformShowcase}>
                <div className={styles.sectionHead}>
                  <span className={styles.sectionLabel}>{copy.privacy.platformsLabel}</span>
                  <h2 className={styles.sectionTitle}>
                    {copy.privacy.platformsTitleLead}
                    {copy.privacy.platformsTitleSerif}
                    {copy.privacy.platformsTitleTail}
                  </h2>
                  <p className={styles.sectionSub}>{copy.privacy.platformsSub}</p>
                </div>

                <div className={styles.platformPanels}>
                  <div className={styles.platformPanel}>
                    <h3>{copy.privacy.leftColTitle}</h3>
                    <ul className={styles.platformList}>
                      {copy.privacy.leftColItems.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>

                  <div className={styles.platformPanel}>
                    <h3>{copy.privacy.rightColTitle}</h3>
                    <ul className={styles.platformList}>
                      {copy.privacy.rightColItems.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* 06 · FAQ */}
        <section className={`${styles.homeSection} ${styles.revealSection}`} id="faq" data-reveal="">
          <div className={styles.squiggle} aria-hidden="true" />
          <div className={styles.container}>
            <div className={`${styles.sectionHead} ${styles.sectionHeadCenter}`}>
              <h2 className={styles.sectionTitle}>
                {copy.faq.label}
              </h2>
            </div>

            <div className={styles.narrow}>
              <div className={styles.faqList}>
                {copy.faq.items.map((item, idx) => {
                  const isOpen = openFaq === idx;
                  return (
                    <details
                      key={item.q}
                      className={styles.faqItem}
                      open={isOpen}
                      onToggle={(e) => {
                        const target = e.currentTarget;
                        if (target.open) setOpenFaq(idx);
                        else if (openFaq === idx) setOpenFaq(null);
                      }}
                    >
                      <summary className={styles.faqQ}>
                        <span>{item.q}</span>
                        <span className={`${styles.faqSign} ${isOpen ? styles.faqSignOpen : ""}`} aria-hidden="true">
                          +
                        </span>
                      </summary>
                      <div className={styles.faqAnswer}>{item.a}</div>
                    </details>
                  );
                })}
              </div>
            </div>
          </div>
        </section>

        {/* FINAL CTA */}
        <section className={styles.ctaSection} id="home-cta">
          <div className={styles.container}>
            <LucianGlowCta
              titleLine1={copy.cta.titleLine1}
              titleSerif={copy.cta.titleSerif}
              sub={copy.cta.sub}
              primaryLabel={claiming ? copy.cta.primaryClaim : copy.cta.primary}
              secondaryLabel={copy.cta.backToTop}
              secondaryHref="#home-hero"
              onPrimaryClick={triggerPrimarySignIn}
            />
          </div>
        </section>
      </main>

      <TinaFooter
        lang={lang}
        claiming={claiming}
        onPrimarySignIn={triggerPrimarySignIn}
        onSwitchLang={switchLang}
      />
    </div>
  );
}
