import { Page } from "playwright";
import { log, callAwaitingAdmissionCallback, callBlockedCallback } from "../_host";
import { BotConfig } from "../_host";
import { checkEscalation, triggerEscalation, getEscalationExtensionMs } from "../shared/escalation";
import {
  googleInitialAdmissionIndicators,
  googleWaitingRoomIndicators,
  googleRejectionIndicators,
  googleConsentPromptIndicators,
  googleJoinRefusedIndicators
} from "./selectors";

// AdmissionError + AdmissionOutcome moved to ../shared/admission so every platform (jitsi/zoom/
// teams) throws the SAME typed error the JoinDriver maps, without one platform depending on another.
import { AdmissionError } from "../shared/admission";
import { isGoogleMeetProductRedirect } from "./join";
import {
  checkForGoogleJoinRefused,
  getRecordedGoogleJoinRefusal,
  GoogleJoinRefusedError,
  throwIfGoogleJoinRefused,
} from "./refusal";

// A LIVE reCAPTCHA challenge is a VISIBLE, challenge-sized `iframe[src*="recaptcha"]` —
// the "I'm not a robot" anchor or the opened bframe. Frame-URL presence is NOT a
// challenge: Google Meet loads reCAPTCHA Enterprise INVISIBLY on every normal join (a
// background bot-scoring frame whose iframe is display:none), so a `/recaptcha/` frame
// exists on clean joins and on host-denial screens alike. A live challenge keeps the bot
// ON the page (instead of quitting) so it can be solved by a human over VNC or an agent
// over CDP — after which the normal admission poll proceeds into the meeting.
const CAPTCHA_MIN_WIDTH = 120;
const CAPTCHA_MIN_HEIGHT = 40;
const JOIN_CTA_CONFIRMATION_MS = 10_000;
const ASK_TO_JOIN = 'button:enabled:has-text("Ask to join")';

/** Compiled selector descriptor evaluated inside browser context via a single page.evaluate(). */
export interface SelectorProbe {
  selector: string;
  kind: "exact" | "sub" | "has_text" | "css";
  css?: string;
  text?: string;
  lower?: string;
}

export interface AdmissionProbeSpec {
  joinRefused: SelectorProbe[];
  explicitDenials: SelectorProbe[];
  ambiguousRejections: SelectorProbe[];
  waitingRoom: SelectorProbe[];
  consentPrompt: SelectorProbe[];
  askToJoin: SelectorProbe;
  captchaMinWidth: number;
  captchaMinHeight: number;
}

export interface AdmissionDomSnapshot {
  joinRefused: boolean;
  explicitDenialSelector: string | null;
  ambiguousRejectionSelector: string | null;
  waitingRoom: boolean;
  consentPrompt: boolean;
  hasVisibleRecaptcha: boolean;
  realParticipantTiles: number;
  selfNameCount: number;
  askToJoinVisible: boolean;
}

function compileSelectorProbe(selector: string): SelectorProbe {
  if (selector.startsWith('text="') && selector.endsWith('"')) {
    const text = selector.slice(6, -1).replace(/\s+/g, " ").trim();
    return { selector, kind: "exact", text, lower: text.toLowerCase() };
  }
  if (selector.startsWith("text=")) {
    const text = selector.slice(5).replace(/\s+/g, " ").trim();
    return { selector, kind: "sub", text, lower: text.toLowerCase() };
  }
  const hasText = /^(.*):has-text\("((?:\\.|[^"\\])*)"\)$/.exec(selector);
  if (hasText) {
    const css = hasText[1].trim() || "*";
    const text = hasText[2].replace(/\\"/g, '"').replace(/\s+/g, " ").trim();
    return { selector, kind: "has_text", css, text, lower: text.toLowerCase() };
  }
  return { selector, kind: "css", css: selector };
}

/**
 * Self-contained browser-context probe executed in ONE page.evaluate() round-trip per poll tick
 * (replaces ~48–60 sequential/parallel Playwright locator IPC calls during lobby polling and
 * waiting-room → admitted transitions). Closures over module scope are forbidden because Playwright
 * serializes this function's source into Chromium (and unit tests execute it directly in jsdom).
 */
export function probeGoogleAdmissionDom(spec: AdmissionProbeSpec): AdmissionDomSnapshot {
  const root = document.body;
  const norm = (value: string | null | undefined): string =>
    (value || "").replace(/\s+/g, " ").trim();

  const isElVisible = (el: Element | null): boolean => {
    if (!el || !el.isConnected) return false;
    if (el.closest("[hidden]")) return false;
    const anyEl = el as HTMLElement & { checkVisibility?: (opts?: Record<string, boolean>) => boolean };
    if (typeof anyEl.checkVisibility === "function") {
      try {
        if (!anyEl.checkVisibility({ checkVisibilityCSS: true })) return false;
      } catch { /* fall through to computed style + rect check */ }
    }
    const view = el.ownerDocument?.defaultView;
    const style = view?.getComputedStyle?.(el);
    if (style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse")) {
      return false;
    }
    if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) {
      if (typeof el.getBoundingClientRect === "function") {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return false;
      } else {
        return false;
      }
    }
    return true;
  };

  // Use innerText when available (skips <script>/<style>/display:none without walking them).
  // Fall back to textContent for minimal DOM engines (e.g. jsdom where innerText may be undefined).
  let bodyText = "";
  if (root) {
    const rawInner = (root as HTMLElement).innerText;
    bodyText = norm(typeof rawInner === "string" ? rawInner : root.textContent || "");
  }
  const bodyLower = bodyText.toLowerCase();

  let cachedTextNodes: { lower: string; raw: string; el: Element }[] | null = null;
  const getVisibleTextNodes = (): { lower: string; raw: string; el: Element }[] => {
    if (cachedTextNodes !== null) return cachedTextNodes;
    cachedTextNodes = [];
    if (!root || typeof document.createTreeWalker !== "function") return cachedTextNodes;
    const showText = typeof NodeFilter !== "undefined" ? NodeFilter.SHOW_TEXT : 4;
    const walker = document.createTreeWalker(root, showText);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent) continue;
      const tag = parent.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") continue;
      const raw = norm(node.nodeValue);
      if (!raw || !isElVisible(parent)) continue;
      cachedTextNodes.push({ raw, lower: raw.toLowerCase(), el: parent });
    }
    return cachedTextNodes;
  };

  const matchesProbe = (probe: SelectorProbe): boolean => {
    if (!root) return false;
    if (probe.kind === "css") {
      try {
        const els = document.querySelectorAll(probe.css!);
        for (let i = 0; i < els.length; i++) {
          if (isElVisible(els[i])) return true;
        }
      } catch { /* ignore invalid selector */ }
      return false;
    }
    if (probe.kind === "has_text") {
      if (!bodyLower.includes(probe.lower!)) return false;
      try {
        const els = document.querySelectorAll(probe.css!);
        for (let i = 0; i < els.length; i++) {
          const el = els[i];
          if (!isElVisible(el)) continue;
          if (norm(el.textContent).toLowerCase().includes(probe.lower!)) return true;
        }
      } catch { /* ignore invalid selector */ }
      return false;
    }
    if (!bodyLower.includes(probe.lower!)) return false;
    const nodes = getVisibleTextNodes();
    if (probe.kind === "exact") {
      for (let i = 0; i < nodes.length; i++) {
        if (nodes[i].raw === probe.text) return true;
      }
      // Handle phrases split across sibling inline spans inside a small container.
      const containers = document.querySelectorAll("span,div,p,h1,h2,h3,button,a,li,[role='status'],[role='alert']");
      for (let i = 0; i < containers.length; i++) {
        const el = containers[i];
        if (el.children.length > 3 || !isElVisible(el)) continue;
        if (norm(el.textContent) === probe.text) return true;
      }
      return false;
    }
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].lower.includes(probe.lower!)) return true;
    }
    // Fallback for unquoted substring split across inline elements (e.g. <span>You'll <b>join</b></span>).
    const containers = document.querySelectorAll("span,div,p,h1,h2,h3,button,a,li,[role='status'],[role='alert']");
    for (let i = 0; i < containers.length; i++) {
      const el = containers[i];
      if (el.children.length > 4 || !isElVisible(el)) continue;
      if (norm(el.textContent).toLowerCase().includes(probe.lower!)) return true;
    }
    return false;
  };

  const firstMatch = (probes: SelectorProbe[]): string | null => {
    for (let i = 0; i < probes.length; i++) {
      if (matchesProbe(probes[i])) return probes[i].selector;
    }
    return null;
  };

  const explicitDenialSelector = firstMatch(spec.explicitDenials);
  const ambiguousRejectionSelector = explicitDenialSelector
    ? null
    : firstMatch(spec.ambiguousRejections);

  let hasVisibleRecaptcha = false;
  if (ambiguousRejectionSelector) {
    const iframes = document.querySelectorAll('iframe[src*="recaptcha"]');
    for (let i = 0; i < iframes.length; i++) {
      const el = iframes[i];
      if (!isElVisible(el)) continue;
      if (typeof el.getBoundingClientRect !== "function") {
        hasVisibleRecaptcha = true;
        break;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width >= spec.captchaMinWidth && rect.height >= spec.captchaMinHeight) {
        hasVisibleRecaptcha = true;
        break;
      }
    }
  }

  const effectsTileRe = /visual_effects|backgrounds and effects/i;
  let realParticipantTiles = 0;
  const tiles = document.querySelectorAll("[data-participant-id]");
  for (let i = 0; i < tiles.length; i++) {
    const tile = tiles[i];
    const label = tile.getAttribute("aria-label") || (tile.textContent || "").trim();
    if (label && !effectsTileRe.test(label)) realParticipantTiles += 1;
  }

  const selfNameCount = document.querySelectorAll("[data-self-name]").length;
  const joinRefused = firstMatch(spec.joinRefused) !== null;
  const waitingRoom = !joinRefused && firstMatch(spec.waitingRoom) !== null;
  const consentPrompt = firstMatch(spec.consentPrompt) !== null;
  const askToJoinVisible = !waitingRoom && !realParticipantTiles && !selfNameCount && matchesProbe(spec.askToJoin);

  return {
    joinRefused,
    explicitDenialSelector,
    ambiguousRejectionSelector,
    waitingRoom,
    consentPrompt,
    hasVisibleRecaptcha,
    realParticipantTiles,
    selfNameCount,
    askToJoinVisible,
  };
}

let cachedAdmissionProbeSpec: AdmissionProbeSpec | null = null;
export function getAdmissionProbeSpec(): AdmissionProbeSpec {
  if (!cachedAdmissionProbeSpec) {
    cachedAdmissionProbeSpec = {
      joinRefused: googleJoinRefusedIndicators.map(compileSelectorProbe),
      explicitDenials: googleRejectionIndicators.filter(isExplicitDenialIndicator).map(compileSelectorProbe),
      ambiguousRejections: googleRejectionIndicators.filter(s => !isExplicitDenialIndicator(s)).map(compileSelectorProbe),
      waitingRoom: googleWaitingRoomIndicators.map(compileSelectorProbe),
      consentPrompt: googleConsentPromptIndicators.map(compileSelectorProbe),
      askToJoin: compileSelectorProbe(ASK_TO_JOIN),
      captchaMinWidth: CAPTCHA_MIN_WIDTH,
      captchaMinHeight: CAPTCHA_MIN_HEIGHT,
    };
  }
  return cachedAdmissionProbeSpec;
}

async function readAdmissionSnapshot(page: Page): Promise<AdmissionDomSnapshot | null> {
  if (typeof (page as any)?.evaluate !== "function") return null;
  try {
    return await page.evaluate(probeGoogleAdmissionDom, getAdmissionProbeSpec());
  } catch {
    return null;
  }
}

function handleRejectionFromSnapshot(
  page: Page,
  snap: AdmissionDomSnapshot,
  context: string,
  now: number = Date.now(),
): void {
  const evidence: string[] = [];
  const recorded = getRecordedGoogleJoinRefusal(page);
  if (recorded) evidence.push(recorded);
  if (snap.joinRefused) evidence.push("Meet showed ‘You can't join this video call’");
  if (evidence.length) {
    const joined = evidence.join("; ");
    log(`Google Meet refused the join (${joined}, ${context})`);
    throw new GoogleJoinRefusedError(joined);
  }
  if (isGoogleMeetProductRedirect(page.url())) {
    throw new AdmissionError("join_failure", "Google Meet navigation failed: redirected to workspace.google.com/products/meet; the bot is no longer requesting admission. Verify the meeting link and Google Meet access.");
  }
  if (snap.explicitDenialSelector) {
    captchaSuppressionSince.delete(page as unknown as object);
    log(`🚨 Google Meet admission rejection detected: explicit host denial "${snap.explicitDenialSelector}" (wins over any reCAPTCHA element on the page)`);
    log(`🚨 Bot admission concluded terminal for the Google Meet meeting (host_denial, ${context})`);
    throw new AdmissionError("denial", REJECTION_MESSAGE.host_denial);
  }
  if (snap.ambiguousRejectionSelector) {
    const selector = snap.ambiguousRejectionSelector;
    const hasRecaptchaFrame = page.frames().some(f => (f.url() || "").includes("/recaptcha/"));
    if (hasRecaptchaFrame && snap.hasVisibleRecaptcha) {
      const since = captchaSuppressionSince.get(page as unknown as object) ?? now;
      captchaSuppressionSince.set(page as unknown as object, since);
      const waited = now - since;
      if (waited < CAPTCHA_SOLVE_GRACE_MS) {
        log(`🤖 Live reCAPTCHA challenge alongside ambiguous indicator "${selector}" — treating as bot-detection, NOT admin rejection. Staying for manual/agent solve (${Math.round(waited / 1000)}s/${Math.round(CAPTCHA_SOLVE_GRACE_MS / 1000)}s).`);
        return;
      }
      captchaSuppressionSince.delete(page as unknown as object);
      log(`⏱️ reCAPTCHA stay-for-solve bound exceeded (${Math.round(waited / 1000)}s > ${Math.round(CAPTCHA_SOLVE_GRACE_MS / 1000)}s) with "${selector}" still on screen — concluding terminal instead of polling forever.`);
      log(`🚨 Bot admission concluded terminal for the Google Meet meeting (captcha_unsolved, ${context})`);
      throw new AdmissionError("join_failure", REJECTION_MESSAGE.captcha_unsolved);
    }
    captchaSuppressionSince.delete(page as unknown as object);
    log(`🚫 Google Meet showed a generic error/block indicator "${selector}"; this is not a host denial`);
    log(`🚨 Bot admission concluded terminal for the Google Meet meeting (blocked, ${context})`);
    throw new AdmissionError("join_failure", REJECTION_MESSAGE.blocked);
  }
  captchaSuppressionSince.delete(page as unknown as object);
}

function admissionFromSnapshot(snap: AdmissionDomSnapshot): boolean | null {
  if (snap.waitingRoom || snap.consentPrompt) return false;
  if (snap.realParticipantTiles > 0) {
    log(`✅ Admitted: ${snap.realParticipantTiles} real participant tile(s) present (effects phantom excluded)`);
    return true;
  }
  if (snap.selfNameCount > 0) {
    log(`✅ Found Google Meet admission indicator (DOM presence, auto-hide-proof): [data-self-name]`);
    return true;
  }
  return null;
}

export async function hasRecaptchaChallenge(page: Page): Promise<boolean> {
  try {
    const frames = page.frames().filter(f => (f.url() || "").includes("/recaptcha/"));
    if (frames.length === 0) return false;
    const iframes = page.locator('iframe[src*="recaptcha"]');
    const count = await iframes.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const el = iframes.nth(i);
      if (!(await el.isVisible().catch(() => false))) continue;
      // Size guard: a scoring/telemetry stub can be a 1x1 or 0x0 visible node; a real
      // challenge widget is at least checkbox-sized. Unmeasurable box → keep the
      // conservative "stay for solve" reading (the stay is now bounded, see below).
      const box = typeof (el as any).boundingBox === "function"
        ? await (el as any).boundingBox().catch(() => null)
        : null;
      if (!box) return true;
      if (box.width >= CAPTCHA_MIN_WIDTH && box.height >= CAPTCHA_MIN_HEIGHT) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// EXPLICIT host-denial copy. Generic error affordances ("Try again", "Go back", "Access
// denied") are not host decisions: Google also renders them on bot-block/invalid-state pages.
const EXPLICIT_HOST_DENIAL_COPY = [
  "denied your request",
  "request to join was denied",
  "you were denied",
  "weren't allowed to join",
  "weren’t allowed to join",
  "not allowed to join",
  "not admitted",
  "ask to join again",
];
export function isExplicitDenialIndicator(selector: string): boolean {
  const s = (selector || "").toLowerCase();
  return EXPLICIT_HOST_DENIAL_COPY.some(copy => s.includes(copy));
}

// Bound on the stay-for-solve path. Suppressing a rejection indicator because a captcha
// is on screen is a WAGER that a human/agent will solve it; the wager must expire, or the
// bot polls until the admission timeout and the meeting never reaches a terminal state.
export const CAPTCHA_SOLVE_GRACE_MS = 120_000;
// First moment we suppressed a rejection indicator for this page. Per-page (WeakMap) so a
// bot's pages never share the clock and nothing leaks after the page is gone.
const captchaSuppressionSince = new WeakMap<object, number>();

export type GoogleRejectionReason = "host_denial" | "blocked" | "captcha_unsolved";
export type GoogleRejectionVerdict = {
  rejected: boolean;
  reason: GoogleRejectionReason | null;
  selector: string | null;
};

/**
 * Classify the page into a rejection verdict. The discrimination rule, in order:
 *
 *  1. EXPLICIT host-denial copy visible → REJECTED (`host_denial`), whatever else is on
 *     the page. A reCAPTCHA element cannot overturn a host's "no" (#840).
 *  2. Ambiguous error affordance + LIVE captcha challenge → not rejected, stay for solve,
 *     but only within CAPTCHA_SOLVE_GRACE_MS of the first suppression.
 *  3. Grace expired → REJECTED (`captcha_unsolved`): terminal beats hanging.
 *  4. Ambiguous error affordance, no live challenge → a Google block/error (`blocked`),
 *     never a host denial.
 */
async function findFirstVisibleSelector(page: Page, selectors: string[]): Promise<string | null> {
  if (selectors.length === 0) return null;
  const checks = await Promise.all(
    selectors.map(async (selector) => {
      try {
        return await page.locator(selector).first().isVisible();
      } catch {
        return false;
      }
    }),
  );
  const idx = checks.indexOf(true);
  return idx >= 0 ? selectors[idx] : null;
}

export async function classifyGoogleRejection(
  page: Page,
  now: number = Date.now(),
): Promise<GoogleRejectionVerdict> {
  try {
    // Check all rejection selectors in one parallel batch to avoid dozens of sequential
    // Playwright round-trips per poll while preserving Pass-1 explicit-denial priority.
    const visible = await Promise.all(
      googleRejectionIndicators.map(async (selector) => {
        try {
          return await page.locator(selector).first().isVisible();
        } catch {
          return false;
        }
      }),
    );

    // PASS 1 — explicit host denials, scanned BEFORE anything ambiguous so the verdict
    // does not depend on the order of googleRejectionIndicators.
    for (let i = 0; i < googleRejectionIndicators.length; i++) {
      const selector = googleRejectionIndicators[i];
      if (!isExplicitDenialIndicator(selector) || !visible[i]) continue;
      captchaSuppressionSince.delete(page as unknown as object);
      log(`🚨 Google Meet admission rejection detected: explicit host denial "${selector}" (wins over any reCAPTCHA element on the page)`);
      return { rejected: true, reason: "host_denial", selector };
    }

    // PASS 2 — ambiguous error affordances; these, and only these, may be re-read as
    // bot-detection while a live challenge is on screen.
    for (let i = 0; i < googleRejectionIndicators.length; i++) {
      const selector = googleRejectionIndicators[i];
      if (isExplicitDenialIndicator(selector) || !visible[i]) continue;
      try {
        if (await hasRecaptchaChallenge(page)) {
          const since = captchaSuppressionSince.get(page as unknown as object) ?? now;
          captchaSuppressionSince.set(page as unknown as object, since);
          const waited = now - since;
          if (waited < CAPTCHA_SOLVE_GRACE_MS) {
            log(`🤖 Live reCAPTCHA challenge alongside ambiguous indicator "${selector}" — treating as bot-detection, NOT admin rejection. Staying for manual/agent solve (${Math.round(waited / 1000)}s/${Math.round(CAPTCHA_SOLVE_GRACE_MS / 1000)}s).`);
            return { rejected: false, reason: null, selector };
          }
          captchaSuppressionSince.delete(page as unknown as object);
          log(`⏱️ reCAPTCHA stay-for-solve bound exceeded (${Math.round(waited / 1000)}s > ${Math.round(CAPTCHA_SOLVE_GRACE_MS / 1000)}s) with "${selector}" still on screen — concluding terminal instead of polling forever.`);
          return { rejected: true, reason: "captcha_unsolved", selector };
        }

        captchaSuppressionSince.delete(page as unknown as object);
        log(`🚫 Google Meet showed a generic error/block indicator "${selector}"; this is not a host denial`);
        return { rejected: true, reason: "blocked", selector };
      } catch (e) {
        // Continue checking other selectors
        continue;
      }
    }
    captchaSuppressionSince.delete(page as unknown as object);
    return { rejected: false, reason: null, selector: null };
  } catch (error: any) {
    log(`Error checking for Google Meet rejection: ${error.message}`);
    return { rejected: false, reason: null, selector: null };
  }
}

// Function to check if bot has been rejected from the meeting
export async function checkForGoogleRejection(page: Page, now: number = Date.now()): Promise<boolean> {
  return (await classifyGoogleRejection(page, now)).rejected;
}

// Helper function to check for any visible and enabled admission indicators
/**
 * Diagnostic: dump the exact DOM truth the admission oracle keys on, so a live
 * run can be cross-checked against the host participant list (no false pos/neg).
 * Gated on DEBUG_ADMISSION so it never runs in production.
 */
/**
 * Count REAL participant tiles, excluding the self "Backgrounds and effects" panel.
 *
 * Google Meet gives the local effects/self-preview element a `data-participant-id`
 * too (its label leads with the "visual_effects" icon ligature / "Backgrounds and
 * effects"), so it is present in BOTH the lobby and the call. Raw `[data-participant-id]`
 * count is therefore >=1 even in the lobby (verified live 2026-06-12 vs host ground
 * truth) — making admission depend entirely on the waiting-room negative guard.
 * A REAL participant tile (self once in-call, or any remote) has a human-name label.
 * Presence of >=1 such tile is a POSITIVE admitted signal independent of that guard.
 */
const EFFECTS_TILE = /visual_effects|backgrounds and effects/i;
export async function countRealParticipantTiles(page: Page): Promise<number> {
  try {
    const labels = await page.locator("[data-participant-id]").evaluateAll(
      els => els.map(e => e.getAttribute("aria-label") || (e.textContent || "").trim()),
    );
    return labels.filter(l => l && !EFFECTS_TILE.test(l)).length;
  } catch {
    return 0;
  }
}

export async function dumpAdmissionState(page: Page, tag: string): Promise<void> {
  if (!process.env.DEBUG_ADMISSION) return;
  try {
    const url = page.url();
    const wr = await checkForWaitingRoomIndicators(page).catch(() => null);
    const pid = await page.locator("[data-participant-id]").evaluateAll(
      els => els.map(e => ({ id: e.getAttribute("data-participant-id"), label: e.getAttribute("aria-label") || (e.textContent || "").trim().slice(0, 30) })),
    ).catch(() => []);
    const self = await page.locator("[data-self-name]").evaluateAll(
      els => els.map(e => e.getAttribute("data-self-name") || ""),
    ).catch(() => []);
    const recaptchaFrames = page.frames().filter(f => (f.url() || "").includes("/recaptcha/")).length;
    const realTiles = await countRealParticipantTiles(page);
    log(`🔎 [ADMIT-DUMP ${tag}] url=${url} waitingRoom=${wr} realTiles=${realTiles} participantTiles=${pid.length} ${JSON.stringify(pid)} selfName=${self.length}${self.length ? " " + JSON.stringify(self) : ""} recaptchaFrames=${recaptchaFrames}`);
  } catch (e: any) {
    log(`🔎 [ADMIT-DUMP ${tag}] dump error: ${e?.message}`);
  }
}

export async function checkForGoogleAdmissionIndicators(
  page: Page,
  opts: { skipWaitingRoomCheck?: boolean } = {},
): Promise<boolean> {
  await dumpAdmissionState(page, "check");
  // 1. NEGATIVE GUARDS (run in parallel when waiting room has not just been checked):
  //    - If any waiting room indicator is visible, lobby toolbar buttons are false positives.
  //    - If a Gemini "take notes" consent prompt is visible, the bot is not truly participating
  //      until a human accepts/declines (source issue #429).
  const [inWaitingRoom, consentPending] = await Promise.all([
    opts.skipWaitingRoomCheck ? Promise.resolve(false) : checkForWaitingRoomIndicators(page),
    hasConsentPrompt(page),
  ]);
  if (inWaitingRoom) {
    log(`⚠️ Waiting room indicator visible — suppressing admission (lobby buttons are false positives)`);
    return false;
  }
  if (consentPending) {
    log(`⚠️ Gemini consent prompt visible — suppressing admission (consent pending; bot not truly in the call)`);
    return false;
  }

  // 2. Structural auto-hide-proof selectors FIRST — they do NOT require moving the mouse
  //    to wake the auto-hiding toolbar, so we avoid synthetic pointer IPC on the hot path
  //    when Meet has already mounted participant tiles or [data-self-name].
  const [realTiles, selfCount] = await Promise.all([
    countRealParticipantTiles(page),
    page.locator('[data-self-name]').count().catch(() => 0),
  ]);
  if (realTiles > 0) {
    log(`✅ Admitted: ${realTiles} real participant tile(s) present (effects phantom excluded)`);
    return true;
  }
  if (selfCount > 0) {
    log(`✅ Found Google Meet admission indicator (DOM presence, auto-hide-proof): [data-self-name]`);
    return true;
  }

  // Wake the UI only before probing auto-hiding toolbar buttons (Share screen / Present now).
  try {
    await page.mouse.move(640, 360);
    await page.mouse.move(960, 540);
  } catch { /* headless/no-input edge — fall through to toolbar checks */ }

  const presenceSelectors = new Set(['[data-participant-id]', '[data-self-name]']);
  const toolbarSelectors = googleInitialAdmissionIndicators.filter(sel => !presenceSelectors.has(sel));
  for (const selector of toolbarSelectors) {
    try {
      const element = page.locator(selector).first();
      const isVisible = await element.isVisible();
      if (isVisible) {
        const isDisabled = await element.getAttribute('aria-disabled');
        if (isDisabled !== 'true') {
          log(`✅ Found Google Meet admission indicator: ${selector}`);
          return true;
        }
      }
    } catch (error) {
      // Continue to next selector if this one fails
      continue;
    }
  }
  return false;
}

// Silent admission check (doesn't send callbacks) - used for verification
export async function checkForGoogleAdmissionSilent(page: Page): Promise<boolean> {
  return await checkForGoogleAdmissionIndicators(page);
}

// Helper function to check for waiting room indicators
export async function checkForWaitingRoomIndicators(page: Page): Promise<boolean> {
  const hit = await findFirstVisibleSelector(page, googleWaitingRoomIndicators);
  if (!hit) return false;
  return !(await checkForGoogleJoinRefused(page));
}

// Detect Google's Gemini "take notes for me" in-call consent prompt — a consent
// gate where the bot isn't truly participating until a human accepts/declines
// (source issue #429). Mirrors checkForWaitingRoomIndicators: a pre-admission
// state that suppresses the "admitted" signal. Consent must be a human decision,
// so callers escalate to needs_human_help rather than auto-clicking it.
export async function hasConsentPrompt(page: Page): Promise<boolean> {
  return (await findFirstVisibleSelector(page, googleConsentPromptIndicators)) !== null;
}

// Terminal admission verdicts carry an honest reason: a host denial says so, and an
// unsolved captcha says THAT — both map to AdmissionError("denial") (PERMANENT, no
// re-knock), which the JoinDriver records as `awaiting_admission_rejected`.
const REJECTION_MESSAGE: Record<GoogleRejectionReason, string> = {
  host_denial: "Bot admission was rejected by meeting admin",
  blocked: "Google Meet showed a bot-block or invalid-state page; no host admission decision was detected",
  captcha_unsolved: `Bot faced a reCAPTCHA challenge that went unsolved for ${Math.round(CAPTCHA_SOLVE_GRACE_MS / 1000)}s alongside a rejection screen`,
};

async function throwIfGoogleAdmissionRejected(page: Page, context: string): Promise<void> {
  await throwIfGoogleJoinRefused(page, context);
  if (isGoogleMeetProductRedirect(page.url())) {
    throw new AdmissionError("join_failure", "Google Meet navigation failed: redirected to workspace.google.com/products/meet; the bot is no longer requesting admission. Verify the meeting link and Google Meet access.");
  }
  const verdict = await classifyGoogleRejection(page);
  if (verdict.rejected) {
    log(`🚨 Bot admission concluded terminal for the Google Meet meeting (${verdict.reason}, ${context})`);
    throw new AdmissionError(
      verdict.reason === "host_denial" ? "denial" : "join_failure",
      REJECTION_MESSAGE[verdict.reason!],
    );
  }
}

// New function to wait for Google Meet meeting admission (canonical Teams-style)
export async function waitForGoogleMeetingAdmission(
  page: Page,
  timeout: number,
  botConfig: BotConfig
): Promise<boolean> {
  try {
    log("Waiting for Google Meet meeting admission...");
    const debugScreenshots = process.env.BOT_DEBUG_SCREENSHOTS === "1";

    // Take screenshot at start of admission check (opt-in via BOT_DEBUG_SCREENSHOTS=1)
    if (debugScreenshots) {
      await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-1-admission-start.png', fullPage: true });
      log("📸 Screenshot taken: Start of admission check");
    }
    await throwIfGoogleAdmissionRejected(page, "initial admission check");
    
    // FIRST: Check if bot is already admitted (no waiting room needed)
    log("Checking if bot is already admitted to the Google Meet meeting...");
    
    // Check for any visible admission indicator (multiple selectors for robustness)
    // If meeting controls are visible, the bot is admitted — lobby indicators are unreliable
    const initialAdmissionFound = await checkForGoogleAdmissionIndicators(page);

    if (initialAdmissionFound) {
      log(`Found Google Meet admission indicator: visible meeting controls - Bot is already admitted to the meeting!`);
      
      // Take screenshot when already admitted
      if (debugScreenshots) {
        await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-2-admitted.png', fullPage: true });
        log("📸 Screenshot taken: Bot confirmed already admitted to meeting");
      }
      
      // --- Call awaiting admission callback even for immediate admission ---
      try {
        await callAwaitingAdmissionCallback(botConfig);
        log("Awaiting admission callback sent successfully (immediate admission)");
      } catch (callbackError: any) {
        log(`Warning: Failed to send awaiting admission callback: ${callbackError.message}. Continuing...`);
      }
      
      log("Successfully admitted to the Google Meet meeting - no waiting room required");
      return true;
    }

    // Consent gate: if Google's Gemini "take notes" consent prompt is present,
    // the bot is held behind a human decision (accept/decline) — not admitted.
    // Do NOT auto-click it; consent is the user's choice (source issue #429).
    // Summon a human via needs_human_help and keep polling, so admission
    // proceeds once consent is granted (mirrors the reCAPTCHA "stay for human
    // solve" handling).
    if (await hasConsentPrompt(page)) {
      log("🧑‍⚖️ Gemini consent prompt detected — bot is behind a consent gate (not admitted). Escalating to needs_human_help; not auto-consenting.");
      await triggerEscalation(botConfig, "consent_required");
    }

    log("Bot not yet admitted - checking for Google Meet waiting room indicators...");
    
    // Check for waiting room indicators using visibility checks
    let stillInWaitingRoom = false;
    
    const waitingRoomVisible = await checkForWaitingRoomIndicators(page);
    
    if (waitingRoomVisible) {
      log(`Found Google Meet waiting room indicator - Bot is still in waiting room`);
      
      // Take screenshot when waiting room indicator found
      if (debugScreenshots) {
        await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-4-waiting-room.png', fullPage: true });
        log("📸 Screenshot taken: Bot confirmed in waiting room");
      }
      
      // --- Call awaiting admission callback to notify meeting-api that bot is waiting ---
      try {
        await callAwaitingAdmissionCallback(botConfig);
        log("Awaiting admission callback sent successfully");
      } catch (callbackError: any) {
        log(`Warning: Failed to send awaiting admission callback: ${callbackError.message}. Continuing with admission wait...`);
      }
      
      stillInWaitingRoom = true;
    }
    
    // If we're in waiting room, wait for the full timeout period for admission
    if (stillInWaitingRoom) {
      log(`Bot is in Google Meet waiting room. Waiting for ${timeout}ms for admission...`);

      const checkInterval = 200; // Snappy admission detection once host admits in waiting room
      const startTime = Date.now();
      let lastLogAt = startTime;
      let unknownStateDuration = 0;
      const effectiveTimeout = () => timeout + getEscalationExtensionMs();

      while (Date.now() - startTime < effectiveTimeout()) {
        // Fast path: evaluate rejection, waiting-room, consent, and structural admission
        // signals in ONE browser-context round-trip (~5ms vs ~300ms+ of locator IPC).
        const snap = await readAdmissionSnapshot(page);
        if (snap) {
          handleRejectionFromSnapshot(page, snap, "waiting-room polling");
          if (snap.waitingRoom) {
            unknownStateDuration = 0;
          } else {
            log("Google Meet waiting room indicator disappeared - checking if bot was admitted or rejected...");
            unknownStateDuration += checkInterval;
            const fastAdmitted = admissionFromSnapshot(snap);
            if (fastAdmitted === true) {
              log(`✅ Bot was admitted to the Google Meet meeting: meeting controls confirmed`);
              return true;
            }
            if (fastAdmitted === null) {
              // Structural tiles not mounted yet — still probe auto-hiding toolbar buttons once.
              const admissionFound = await checkForGoogleAdmissionIndicators(page, { skipWaitingRoomCheck: true });
              if (admissionFound) {
                log(`✅ Bot was admitted to the Google Meet meeting: meeting controls confirmed`);
                return true;
              }
            }
          }
        } else {
          // Host denial can leave stale waiting-room text in the DOM. Check the
          // terminal rejection state before treating the page as still waiting.
          await throwIfGoogleAdmissionRejected(page, "waiting-room polling");

          // Check if we're still in waiting room using visibility
          const stillWaiting = await checkForWaitingRoomIndicators(page);

          if (!stillWaiting) {
            log("Google Meet waiting room indicator disappeared - checking if bot was admitted or rejected...");
            unknownStateDuration += checkInterval;

            // Waiting room was just confirmed absent — skip the duplicate check.
            const admissionFound = await checkForGoogleAdmissionIndicators(page, { skipWaitingRoomCheck: true });

            if (admissionFound) {
              log(`✅ Bot was admitted to the Google Meet meeting: meeting controls confirmed`);
              return true;
            }

            // Keep waiting if neither admitted nor rejected
          } else {
            unknownStateDuration = 0;
          }
        }

        // Escalation check
        const elapsedMs = Date.now() - startTime;
        const escalation = checkEscalation(elapsedMs, timeout, unknownStateDuration);
        if (escalation) {
          await triggerEscalation(botConfig, escalation.reason);
        }

        // Wait before next check
        await page.waitForTimeout(checkInterval);
        const now = Date.now();
        if (now - lastLogAt >= 2000) {
          lastLogAt = now;
          log(`Still in Google Meet waiting room... ${Math.round((now - startTime) / 1000)}s elapsed`);
        }
      }
      
      // After waiting, check if we're still in waiting room using visibility
      const finalWaitingCheck = await checkForWaitingRoomIndicators(page);
      
      if (finalWaitingCheck) {
        throw new AdmissionError("lobby_timeout", "Bot is still in the Google Meet waiting room after timeout - not admitted to the meeting");
      }
    } else {
      // Not in waiting room and not admitted yet: actively poll during the timeout
      log(`No waiting room detected. Polling for admission for up to ${timeout}ms...`);
      const checkInterval = 500;
      const startTime = Date.now();
      let lastPollLogAt = startTime;
      let unknownStateDuration2 = 0;
      let joinCtaSince: number | undefined;
      const effectiveTimeout2 = () => timeout + getEscalationExtensionMs();
      while (Date.now() - startTime < effectiveTimeout2()) {
        // #444 — the `blocked` state is wired (callBlockedCallback), but NOT emitted yet.
        // hasRecaptchaChallenge() detects a VISIBLE, challenge-sized widget, which is the
        // narrow half of the signal; the blank block page half needs a run that actually
        // reproduces a block (datacenter egress arm) before it can drive `blocked` without
        // false positives.

        const snap = await readAdmissionSnapshot(page);
        let askToJoinVisible = false;
        let consentPending = false;
        let hasLiveCaptcha = false;

        if (snap) {
          handleRejectionFromSnapshot(page, snap, "polling mode");
          const fastAdmitted = admissionFromSnapshot(snap);
          if (fastAdmitted === true) {
            log("✅ Bot admitted during polling window (meeting controls visible)");
            return true;
          }
          if (fastAdmitted === null) {
            const admissionFound = await checkForGoogleAdmissionIndicators(page, { skipWaitingRoomCheck: true });
            if (admissionFound) {
              log("✅ Bot admitted during polling window (meeting controls visible)");
              return true;
            }
          }
          if (snap.waitingRoom) {
            log("ℹ️ Waiting room appeared during polling. Switching to waiting-room monitoring...");
            try {
              await callAwaitingAdmissionCallback(botConfig);
              log("Awaiting admission callback sent successfully (during polling)");
            } catch (callbackError: any) {
              log(`Warning: Failed to send awaiting admission callback: ${callbackError.message}. Continuing...`);
            }
            stillInWaitingRoom = true;
            unknownStateDuration2 = 0;
            break;
          }
          askToJoinVisible = snap.askToJoinVisible;
          consentPending = snap.consentPrompt;
          if (askToJoinVisible && !consentPending) {
            hasLiveCaptcha = await hasRecaptchaChallenge(page);
          }
        } else {
          // Rejection check first
          await throwIfGoogleAdmissionRejected(page, "polling mode");

          // Admission indicators — if meeting controls are visible, bot is admitted
          // regardless of any residual lobby-like elements in the DOM
          const admissionFound = await checkForGoogleAdmissionIndicators(page);
          if (admissionFound) {
            log("✅ Bot admitted during polling window (meeting controls visible)");
            return true;
          }

          // If lobby appears later, switch to waiting-room handling by breaking
          const lobbyVisible = await checkForWaitingRoomIndicators(page);
          if (lobbyVisible) {
            log("ℹ️ Waiting room appeared during polling. Switching to waiting-room monitoring...");

            // --- Call awaiting admission callback when waiting room appears during polling ---
            try {
              await callAwaitingAdmissionCallback(botConfig);
              log("Awaiting admission callback sent successfully (during polling)");
            } catch (callbackError: any) {
              log(`Warning: Failed to send awaiting admission callback: ${callbackError.message}. Continuing...`);
            }

            stillInWaitingRoom = true;
            unknownStateDuration2 = 0;
            break;
          }

          askToJoinVisible = await page.locator(ASK_TO_JOIN).first().isVisible();
          if (askToJoinVisible) {
            consentPending = await hasConsentPrompt(page);
            if (!consentPending) hasLiveCaptcha = await hasRecaptchaChallenge(page);
          }
        }

        // An enabled join button still visible after the click is evidence that we never reached admission.
        if (askToJoinVisible && !consentPending && !hasLiveCaptcha) {
          joinCtaSince ??= Date.now();
          if (Date.now() - joinCtaSince >= JOIN_CTA_CONFIRMATION_MS) {
            throw new AdmissionError("join_failure", "Google Meet kept the join button visible after the click; no admission request was confirmed.");
          }
        } else {
          joinCtaSince = undefined;
        }

        // Track unknown state for escalation
        if (joinCtaSince !== undefined) {
          await page.waitForTimeout(checkInterval);
          continue;
        }
        unknownStateDuration2 += checkInterval;
        const elapsedMs = Date.now() - startTime;
        const escalation = checkEscalation(elapsedMs, timeout, unknownStateDuration2);
        if (escalation) {
          await triggerEscalation(botConfig, escalation.reason);
        }

        await page.waitForTimeout(checkInterval);
        const now2 = Date.now();
        if (now2 - lastPollLogAt >= 2000) {
          lastPollLogAt = now2;
          log(`Polling for Google Meet admission... ${Math.round((now2 - startTime) / 1000)}s elapsed`);
        }
      }

      if (stillInWaitingRoom) {
        // Re-run the waiting room loop with the remaining time
        const checkInterval = 200;
        const startTime2 = Date.now();
        while (Date.now() - startTime2 < timeout) {
          const snap = await readAdmissionSnapshot(page);
          if (snap) {
            handleRejectionFromSnapshot(page, snap, "late waiting-room polling");
            if (!snap.waitingRoom) {
              const fastAdmitted = admissionFromSnapshot(snap);
              if (fastAdmitted === true) return true;
              if (fastAdmitted === null && await checkForGoogleAdmissionIndicators(page, { skipWaitingRoomCheck: true })) {
                return true;
              }
            }
          } else {
            await throwIfGoogleAdmissionRejected(page, "late waiting-room polling");

            const stillWaiting = await checkForWaitingRoomIndicators(page);
            if (!stillWaiting) {
              const admissionFound2 = await checkForGoogleAdmissionIndicators(page, { skipWaitingRoomCheck: true });
              if (admissionFound2) return true;
            }
          }
          await page.waitForTimeout(checkInterval);
        }
      }
    }
    
    // Final check after waiting/polling
    log("Performing final admission check after waiting/polling window...");
    const finalAdmissionFound = await checkForGoogleAdmissionIndicators(page);
    const finalLobbyVisible = await checkForWaitingRoomIndicators(page);
    if (finalAdmissionFound && !finalLobbyVisible) {
      if (debugScreenshots) {
        await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-2-admitted.png', fullPage: true });
        log("📸 Screenshot taken: Bot confirmed admitted to meeting");
      }
      log("Successfully admitted to the Google Meet meeting");
      return true;
    }

    // Before concluding failure, check for rejection one last time
    log("No admission indicators after timeout - checking rejection one last time...");
    await throwIfGoogleAdmissionRejected(page, "final check");

    // Distinguish lobby-timeout from join-failure by checking waiting-room state
    const lobbyStillVisible = await checkForWaitingRoomIndicators(page);
    await page.screenshot({ path: '/app/storage/screenshots/bot-checkpoint-3-no-indicators.png', fullPage: true });
    log("📸 Screenshot taken: No meeting indicators found after timeout");
    if (lobbyStillVisible) {
      throw new AdmissionError("lobby_timeout", "Bot is still in the Google Meet waiting room after timeout — host did not admit");
    }
    throw new AdmissionError("join_failure", "Bot failed to join the Google Meet meeting — no meeting indicators found within timeout");

  } catch (error: any) {
    // Re-throw AdmissionError instances unchanged so callers can inspect outcome.
    if (error instanceof AdmissionError) throw error;
    throw new AdmissionError("join_failure",
      `Bot was not admitted into the Google Meet meeting within the timeout period: ${error.message}`
    );
  }
}
