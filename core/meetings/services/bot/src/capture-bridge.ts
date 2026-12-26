/**
 * Capture bridge (2b) — the browser-resident capture → pipeline pump + the speak path.
 *
 * ╔══════════════════════════════════════════════════════════════════════════════════════╗
 * ║ L4 (O6/VM): live-validated against a real meeting.                                      ║
 * ║ This whole file is BROWSER-RESIDENT glue: it injects page-side capture, bridges PCM     ║
 * ║ frames over the Playwright boundary, and drives the meeting-UI mic for speaking. None   ║
 * ║ of it can be proven by a unit test (no DOM, no MediaRecorder, no PulseAudio in CI) — it ║
 * ║ is code-complete + build-clean, and PROVEN only by the O6 VM run. The offline-provable  ║
 * ║ engine it pumps into is pipeline.ts (L2/L3).                                            ║
 * ╚══════════════════════════════════════════════════════════════════════════════════════╝
 *
 * Ported faithfully from the working production bot
 *   services/tina-bot/core/src/index.ts:
 *     • launch (authenticated, persistent context + S3 restore)  → index.ts:2313–2347
 *     • the per-speaker bridge binding + page-side capture wiring → index.ts:1930, 1947–1957
 *     • the Node-side frame callback shape (speakerIndex, number[]) → index.ts:1598–1605
 *     • the speak path (Redis act → meeting-UI mic unmute → PulseAudio tts_sink) → index.ts:595, 1039–1059
 *
 * Isolation note: the page-side capture module (@tina/gmeet-capture / @tina/capture-codec) is
 * NOT a bot dependency (gate:isolation) — it is a BROWSER bundle loaded into the page at runtime
 * (production's `window.TinaBrowserUtils`, installed via addInitScript of the prebuilt
 * browser-utils.global.js). The Node side here imports nothing from those packages; PCM frames
 * cross as plain `(speakerIndex: number, samples: number[])` over `page.exposeFunction`, exactly
 * as production does, so the bot's import surface stays within the gate.
 */
import {
  launchPersistentBrowser,
  syncBrowserDataFromS3Async,
  syncBrowserDataToS3Async,
  cleanStaleLocks,
  getAuthenticatedBrowserArgs,
  makeEphemeralProfileDir,
  removeProfileDir,
  type Page,
  type BrowserContext,
} from '@tina/remote-browser';
import { getJoinBrowserArgs } from '@tina/join';
import type { RecordingMasterFormat } from '@tina/recording';
import { isMixedLanePlatform, isPerTrackLanePlatform, type Invocation } from './config.js';
import type { BotPipeline } from './pipeline.js';
import type { BotRecordingSink } from './recording.js';
import type { TelemetrySink } from './ports.js';
import type { RemoteAudioActivityTap } from './aloneness.js';
import { createTtsPlayback, type TtsPlayback, type PlaybackOutcome, type PreparedSpeech, type SpeechTiming, type KeepOpenOption } from './tts-playback.js';
import type {NoiseFrame} from './noise-suppression.js';
import {setMeetingMicrophone} from './meeting-microphone.js';
import { decodePcmWire, type PcmWirePayload } from './pcm-wire.js';

/** Float32 PCM → base64 of its little-endian bytes — the EXACT codec wire payload, so a stored
 *  captured-signal.v1 frame round-trips through @tina/capture-codec (encode→decode→same PCM). */
export function pcmToBase64(pcm: Float32Array): string {
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64');
}
/** Cheap level read for a captured frame (and the no-signal/silence oracle later). */
export function rmsOf(pcm: Float32Array): number {
  if (!pcm.length) return 0;
  let s = 0;
  for (let i = 0; i < pcm.length; i++) s += pcm[i] * pcm[i];
  return Math.sqrt(s / pcm.length);
}

/** The activity observer sits only on REMOTE browser capture callbacks. The local speak/TTS
 * path never calls it, so bot speech cannot extend the meeting's silence window. */
export function makeRemoteAudioEnergyTap(activity?: RemoteAudioActivityTap) {
  return (pcm: Float32Array): void => activity?.observeRemoteEnergy(rmsOf(pcm));
}

/**
 * Build the O-TEL-1 raw-signal tap — the EXACT closure the capture bridge tees each frame into,
 * factored out so it is offline-provable WITHOUT a Playwright page (telemetry.test.ts drives this
 * directly). When `telemetry` is unset the returned tap is a single truthiness check — zero
 * overhead, the proven O6 capture path is byte-for-byte unchanged. captureFrame is fire-and-forget;
 * a tap throw is swallowed so it can NEVER reach the pipeline.
 */
export function makeTelemetryTap(lane: 'gmeet' | 'mixed', telemetry?: TelemetrySink) {
  let seq = 0;
  return (speakerIndex: number, pcm: Float32Array, ts: number, speakerName?:string,hint?:string,startSample?:number):void=>{
    if (!telemetry) return;   // unset ⇒ one branch, nothing computed (never alter the capture path)
    try {
      const frameSeq=seq++;
      telemetry.captureFrame({ seq:frameSeq,ts, speakerIndex, speakerName, hint, pcm: pcmToBase64(pcm), pcm_len: pcm.length, rms: rmsOf(pcm), lane });
      if(startSample!==undefined && Number.isSafeInteger(startSample)) (telemetry as ObservationCapableSink).captureObservation?.({
        type:'observation',t:ts,source:'audio-timeline',lane,
        observation:{type:'source-frame',frame_seq:frameSeq,speakerIndex,start_sample:startSample,end_sample:startSample+pcm.length,sample_rate:16000}});
    } catch { /* telemetry must not break capture */ }
  };
}

/**
 * Build the mixed-lane speaker-hint sink — the EXACT closure the bridge exposes as
 * `__tinaSpeakerHint`, factored out so it is offline-provable WITHOUT a Playwright page.
 *
 * CLOCK CONTRACT: hint tMs and audio tsMs entering the pipeline share ONE domain —
 * epoch ms. The page-side watchers stamp Date.now() (epoch), so normally the value
 * passes through untouched; a page that emits a non-epoch time (e.g. a relative
 * performance.now()) would make every hint window miss every speech turn, so an
 * implausible skew is re-stamped Node-side and warned LOUDLY, never silently bound
 * to nothing. Also counts arrivals (C1 hop 2: page → Node).
 */
export const HINT_MAX_SKEW_MS = 10 * 60 * 1000;
export function makeSpeakerHintSink(
  pipeline: Pick<BotPipeline, 'recordHint'>,
  warn: (m: string) => void = (m) => console.warn(m),
  /** O-TEL-1: the same sink the audio tap feeds. Mixed-lane hints arrive HERE, not on the audio
   *  frames, so a session recorded without this tee stores audio that can never reproduce
   *  attribution offline. Teed with the post-guard `t`, so the stored hint carries the clock the
   *  pipeline actually saw. */
  telemetry?: TelemetrySink,
): { sink: (name: string, tMs?: number, isEnd?: boolean) => void; crossed: () => number } {
  let crossed = 0;
  return {
    crossed: () => crossed,
    sink: (name: string, tMs?: number, isEnd?: boolean): void => {
      crossed++;
      let t = tMs ?? Date.now();
      const skew = Math.abs(t - Date.now());
      if (skew > HINT_MAX_SKEW_MS) {
        warn(`[bot] hint-clock-skew: hint tMs=${t} is ${Math.round(skew / 1000)}s off the epoch audio clock — page emitted a non-epoch timestamp; re-stamping (name=${name})`);
        t = Date.now();
      }
      if (telemetry?.captureHint) {
        try { telemetry.captureHint({ type: 'hint', t, name, isEnd, lane: 'mixed' }); }
        catch { /* telemetry must not break capture */ }
      }
      pipeline.recordHint(name, t, isEnd);
    },
  };
}

/**
 * One CSRC transition as it crosses the capture bridge — the transport sensor's captured-signal
 * record.
 *
 * The mixed lane's audio is a single server-side mix, so nothing in the waveform says who is
 * speaking; the RTP layer, however, labels that mix with the sources it mixed. A transition is a
 * turn edge OBSERVED rather than inferred: `csrc` is the transport's own per-stream-stable id for
 * a source (a number, not a name — this record names nobody) and `active` is the edge's direction.
 *
 * Like `TeamsCaptionRecord` it is deliberately NOT a `HintEvent`: a hint feeds the name binder, and
 * an observation that silently became one would change attribution behaviour under cover of a
 * diagnostic. In this iteration NOTHING reads this record. `t` shares the audio frames' epoch-ms
 * clock — the only reason a stored tape can line these edges up against the audio at all.
 */
export interface CsrcRecord {
  type: 'csrc';
  t: number;
  /** The RTP contributing-source identifier (an unsigned 32-bit number, stable per stream). */
  csrc: number;
  active: boolean;
  /** 0..1 where the UA supplies it. Carried for offline analysis; never interpreted here. */
  audioLevel?: number;
  /** The media clock of the contribution, for offline alignment against the audio. */
  rtpTimestamp?: number;
  lane: 'mixed';
}

/** A telemetry sink that can ALSO store CSRC transitions. Structural + OPTIONAL for the same
 *  reason as the caption sink below: a recorder without the method degrades to log-only rather
 *  than to a throw inside the capture path. */
export type CsrcCapableSink = TelemetrySink & { captureCsrc?: (rec: CsrcRecord) => void };

/**
 * One typed observation from the capture path, as it crosses the bridge.
 *
 * Every producer here already emits typed observations — `signal-absent`, `indicator-silent`,
 * `captions-absent`, `main-audio-absent`, `csrc-poll-error` — and until now every one of them was
 * ONLY a log line, in a pod that is deleted minutes later. So a stored fixture could reproduce
 * what the bot HEARD but never what it NOTICED, and the question a fixture is usually asked —
 * "was the signal missing, or did we mis-read a signal that was there?" — had no answer inside
 * the fixture at all. They are data now. The log lines are unchanged: this is additive.
 *
 * `observation` is the producer's own payload, carried VERBATIM. The bridge adds only arrival
 * metadata (when, from which producer, in which lane) and interprets nothing — a bridge that
 * normalized these would be deciding, at capture time, what a later analysis is allowed to see.
 */
export interface ObservationRecord {
  type: 'observation';
  /** Epoch ms — the same clock the frames, hints, captions and transitions carry. */
  t: number;
  /** Which producer emitted it: 'teams-speakers' · 'teams-captions' · 'mixed' · 'csrc' · 'bot'. */
  source: string;
  lane: 'gmeet' | 'mixed';
  observation: Record<string, unknown>;
}

/** A telemetry sink that can ALSO store observations. Structural + OPTIONAL, as above. */
export type ObservationCapableSink = TelemetrySink & { captureObservation?: (rec: ObservationRecord) => void };

/**
 * Build the observation sink — the EXACT closure the bridge exposes as `__tinaObservation`,
 * factored out like its siblings so it is offline-provable WITHOUT a Playwright page.
 *
 * A payload that is not an object (a page handing over a string, or nothing at all) is wrapped
 * rather than dropped: a malformed observation still says that something happened, and dropping
 * it would make the sidecar quietly disagree with the log. Clock guard as everywhere else.
 */
export function makeObservationSink(
  lane: 'gmeet' | 'mixed',
  telemetry?: ObservationCapableSink,
  warn: (m: string) => void = (m) => console.warn(m),
  /** The ONE observation the lane consumes rather than merely stores: a roster display name.
   *  Everything else here stays a diagnostic. Called with the re-stamped time, after storage, for
   *  the same reason the transport edges are — a fixture that lacks what the run acted on cannot
   *  reproduce the run. */
  consumeRosterName?: (name: string, tMs: number) => void,
  /** …and the producer's account of how much of the roster it could read. */
  consumeRosterCoverage?: (named: number, participants: number, tMs: number) => void,
): { sink: (source: string, obs: unknown, tMs?: number) => void; crossed: () => number; stored: () => number } {
  let crossed = 0;
  let stored = 0;
  return {
    crossed: () => crossed,
    stored: () => stored,
    sink: (source: string, obs: unknown, tMs?: number): void => {
      crossed++;
      let t = tMs ?? Date.now();
      const skew = Math.abs(t - Date.now());
      if (skew > HINT_MAX_SKEW_MS) {
        warn(`[bot] observation-clock-skew: tMs=${t} is ${Math.round(skew / 1000)}s off the epoch audio clock — page emitted a non-epoch timestamp; re-stamping (source=${source})`);
        t = Date.now();
      }
      const payload: Record<string, unknown> = obs && typeof obs === 'object'
        ? obs as Record<string, unknown>
        : { note: String(obs) };
      if (typeof telemetry?.captureObservation === 'function') {
        try { telemetry.captureObservation({ type: 'observation', t, source, lane, observation: payload }); stored++; }
        catch { /* telemetry must not break capture */ }
      }
      // A roster name is WHO IS IN THE ROOM. It is not a hint and carries no time of speech, so it
      // can never attribute a turn on its own — it supplies canonical casing and it is what lets the
      // namer conclude, when one track and one name are all that remain, that they are each other.
      if (payload.type === 'roster-name' && typeof payload.name === 'string' && payload.name) {
        try { consumeRosterName?.(payload.name, t); } catch { /* never breaks capture */ }
      }
      if (payload.type === 'roster-coverage'
        && typeof payload.named === 'number' && typeof payload.participants === 'number') {
        try { consumeRosterCoverage?.(payload.named, payload.participants, t); } catch { /* never breaks capture */ }
      }
    },
  };
}

/**
 * Build the mixed-lane CSRC sink — the EXACT closure the bridge exposes as `__tinaCsrc`, factored
 * out like makeSpeakerHintSink / makeTeamsCaptionSink so it is offline-provable WITHOUT a
 * Playwright page.
 *
 * CLOCK CONTRACT is the hint sink's, for the same reason and with the same treatment: the page
 * resolves each contributing source's timestamp into epoch ms before it crosses, and a page that
 * emitted something else (a raw performance clock, a media clock) would store turn edges against a
 * clock the audio does not share — so an implausible skew is re-stamped Node-side and warned
 * LOUDLY rather than silently bound to nothing.
 *
 * Never throws into the capture path: this is a diagnostic, and a diagnostic that can break a
 * meeting is worse than no diagnostic at all.
 */
export function makeCsrcSink(
  telemetry?: CsrcCapableSink,
  warn: (m: string) => void = (m) => console.warn(m),
  /** The mixed lane's turn spine. Receives the RE-STAMPED record, so the pipeline and the stored
   *  sidecar can never disagree about when an edge happened — which is the whole basis on which a
   *  replay reproduces a live run. Optional: the gmeet lane has no server-side mix to consult. */
  consume?: (ev: { csrc: number; active: boolean; tMs: number; audioLevel?: number }) => void,
): {
  sink: (csrc: number, active: boolean, tMs?: number, audioLevel?: number, rtpTimestamp?: number) => void;
  crossed: () => number;
  stored: () => number;
} {
  let crossed = 0;
  let stored = 0;
  return {
    crossed: () => crossed,
    stored: () => stored,
    sink: (csrc: number, active: boolean, tMs?: number, audioLevel?: number, rtpTimestamp?: number): void => {
      crossed++;
      let t = tMs ?? Date.now();
      const skew = Math.abs(t - Date.now());
      if (skew > HINT_MAX_SKEW_MS) {
        warn(`[bot] csrc-clock-skew: transition tMs=${t} is ${Math.round(skew / 1000)}s off the epoch audio clock — page emitted a non-epoch timestamp; re-stamping (csrc=${csrc})`);
        t = Date.now();
      }
      const record: CsrcRecord = {
        type: 'csrc', t, csrc, active, lane: 'mixed',
        ...(typeof audioLevel === 'number' ? { audioLevel } : {}),
        ...(typeof rtpTimestamp === 'number' ? { rtpTimestamp } : {}),
      };
      if (typeof telemetry?.captureCsrc === 'function') {
        try { telemetry.captureCsrc(record); stored++; }
        catch { /* telemetry must not break capture */ }
      }
      // The lane consumes the edge AFTER it is stored: an edge the live run acted on but the
      // fixture does not contain is an edge no replay can ever reproduce.
      try { consume?.({ csrc, active, tMs: t, ...(typeof audioLevel === 'number' ? { audioLevel } : {}) }); }
      catch { /* the spine must not break capture either */ }
    },
  };
}

/** One Teams live-caption entry as it crosses the capture bridge — the caption lane's
 *  captured-signal record. Teams' OWN ASR attributes each caption to a named participant, so this
 *  is an ALTERNATIVE speaker-attribution SOURCE to the voice-level-outline hints; in THIS
 *  iteration it is observation data only. It is deliberately NOT a `HintEvent`: a hint feeds the
 *  name binder, and a caption that silently became one would change attribution behaviour under
 *  cover of a diagnostic. `t` shares the audio frames' epoch-ms clock. */
export interface TeamsCaptionRecord {
  type: 'caption';
  t: number;
  platform: 'teams';
  name: string;
  text: string;
  /** false ⇒ flushed mid-refinement at teardown (the meeting's tail), not settled. */
  stable: boolean;
  lane: 'mixed';
}

/** A telemetry sink that can ALSO store caption records. Structural and OPTIONAL: the recorder in
 *  telemetry.ts does not implement `captureCaption` yet (that file is another session's surface
 *  today), so captions currently land on the bot's log only, and the tape write lights up the
 *  moment the recorder grows the method — with no change here. Duck-typed through a named type
 *  rather than an inline cast, so the shape the recorder must implement is written down. */
export type CaptionCapableSink = TelemetrySink & { captureCaption?: (caption: TeamsCaptionRecord) => void };

/**
 * Build the Teams caption sink — the EXACT closure the bridge exposes as `__tinaTeamsCaption`,
 * factored out like makeSpeakerHintSink / makeTelemetryTap so it is offline-provable WITHOUT a
 * Playwright page.
 *
 * CLOCK CONTRACT is the hint sink's, for the same reason: the page stamps Date.now() (epoch), and
 * a page emitting a non-epoch time would store captions against a clock nothing else shares — so
 * an implausible skew is re-stamped Node-side and warned LOUDLY rather than silently kept.
 *
 * Never throws into the capture path: a caption is a diagnostic, and a diagnostic that can break a
 * meeting is worse than no diagnostic at all.
 */
export function makeTeamsCaptionSink(
  telemetry?: CaptionCapableSink,
  log: (m: string) => void = (m) => console.log(m),
  warn: (m: string) => void = (m) => console.warn(m),
  /** The caption AUTHOR, as name evidence for a transport track. Only the name and the time cross:
   *  the caption TEXT is Teams' ASR and never becomes our transcript. */
  consumeName?: (name: string, tMs: number) => void,
): { sink: (name: string, text: string, tMs?: number, stable?: boolean) => void; count: () => number; stored: () => number } {
  let count = 0;
  let stored = 0;
  return {
    count: () => count,
    stored: () => stored,
    sink: (name: string, text: string, tMs?: number, stable?: boolean): void => {
      count++;
      let t = tMs ?? Date.now();
      const skew = Math.abs(t - Date.now());
      if (skew > HINT_MAX_SKEW_MS) {
        warn(`[bot] caption-clock-skew: caption tMs=${t} is ${Math.round(skew / 1000)}s off the epoch audio clock — page emitted a non-epoch timestamp; re-stamping (name=${name})`);
        t = Date.now();
      }
      const record: TeamsCaptionRecord = { type: 'caption', t, platform: 'teams', name, text, stable: stable !== false, lane: 'mixed' };
      if (typeof telemetry?.captureCaption === 'function') {
        try { telemetry.captureCaption(record); stored++; }
        catch { /* telemetry must not break capture */ }
      }
      // Only a SETTLED caption is evidence: a mid-refinement entry can still change its author.
      if (record.stable && name) { try { consumeName?.(name, t); } catch { /* never break capture */ } }
      log(`[bot] teams-caption ${record.stable ? 'stable' : 'partial'} ${name}: ${text.length} characters`);
    },
  };
}

/**
 * Captions are OFF by default (founder ruling, 2026-08-11), reversing the earlier default.
 *
 * Enabling them meant the bot clicking through the meeting's own UI — changing what the humans in
 * the room see — to obtain a name source. That trade is no longer worth making, because it was
 * measured and the source turned out to be redundant: replaying the m30, m34 and m36 tapes with
 * caption evidence WITHHELD produced byte-identical naming on all three (m34's per-track evidence
 * 7132/10372/82831 ms either way, m36's 46923 ms either way). Every track that captions helped name
 * was already named by the DOM and the roster. The lane paid a visible intrusion for nothing.
 *
 * The code path is kept and unchanged, behind this flag: set TINA_TEAMS_ENABLE_CAPTIONS=1 to switch
 * it back on. It is a second, independent attribution source and is worth having available — for a
 * tenant whose outline never renders, or the next time a fixture argues for it. What it may no
 * longer do is switch itself on in somebody's meeting by default.
 *
 * A meeting where captions are already on is unaffected: this governs whether the BOT enables them,
 * not whether the reader consumes what it finds.
 */
const TEAMS_ENABLE_CAPTIONS = process.env.TINA_TEAMS_ENABLE_CAPTIONS === '1';
/** How many times to try the menu path before giving up (each attempt is ~3 s of UI waits). */
const TEAMS_ENABLE_CAPTIONS_ATTEMPTS = Math.max(1, Number(process.env.TINA_TEAMS_ENABLE_CAPTIONS_ATTEMPTS || 3));

/** Outcome of one enable attempt. `already-on` and `clicked` are successes; `failed` carries WHY,
 *  because "captions never appeared" has two very different causes — the menu path changed, or the
 *  tenant blocks captions — and only the reason distinguishes them on the first live run. */
export interface TeamsCaptionEnableResult {
  outcome: 'already-on' | 'clicked' | 'failed';
  reason?: 'more-button-unreachable' | 'menu-item-not-found' | 'error';
  /** Bounded, human-readable context (the visible menu items, or the error string). */
  detail?: string;
}

/** The typed observation the bridge logs when captions could not be switched on. It mirrors the
 * page-side caption observations' shape so both halves of the CC lane read as one stream in the
 * logs — it is declared HERE rather than imported because the bot may not import the page-side
 * brick (gate:isolation); page code crosses this boundary as plain values only. */
export interface TeamsCaptionsEnableFailedObservation {
  type: 'captions-enable-failed';
  platform: 'teams';
  signal: 'closed-caption';
  reason: 'more-button-unreachable' | 'menu-item-not-found' | 'error';
  attempts: number;
  detail?: string;
  tMs: number;
}

/**
 * Turn Teams live captions ON for the BOT's own session — ported from v0.10.6/v0.10.7
 * `services/tina-bot/core/src/platforms/msteams/captions.ts` (byte-identical across those tags).
 *
 * Flow, both menu shapes the 0.10 bot met live:
 *   GUEST menu: More → "Captions" (a direct item)
 *   HOST menu:  More → "Language and speech" → "…live captions"
 * The renderer wrapper is checked afterwards, but its ABSENCE is not failure: Teams mounts it only
 * once somebody has spoken, so the authority on whether captions are live is the page-side
 * watcher's `captions-active`, not this function.
 *
 * NEVER throws to the caller and NEVER blocks the join: it is invoked fire-and-forget after the
 * capture path is already wired, an open menu is dismissed with Escape on any failure, and every
 * outcome is a log line.
 */
export async function enableTeamsLiveCaptions(page: Page, log: (m: string) => void = (m) => console.log(m)): Promise<TeamsCaptionEnableResult> {
  const WRAPPERS = [
    '[data-tid="closed-caption-renderer-wrapper"]',
    '[data-tid="closed-caption-v2-virtual-list-content"]',
    '[data-tid="closed-captions-renderer"]',
  ].join(', ');
  try {
    // The evaluate bodies below run IN THE BROWSER; this file type-checks against the Node lib, so
    // DOM globals are reached through globalThis exactly as the capture wiring does.
    if (await page.evaluate((sel) => !!(globalThis as any).document.querySelector(sel), WRAPPERS)) {
      log('[bot] teams-captions: already enabled');
      return { outcome: 'already-on' };
    }
    // Step 1 — open the meeting toolbar's More menu (stable id/data-tid first, EN + VI aria-label fallbacks).
    try {
      await page.locator(
        '#callingButtons-showMoreBtn, button[data-tid="more-button"], '
        + 'button[aria-label="More"], button[aria-label="More options"], button[aria-label="More actions"], '
        + 'button[aria-label="Thêm"], button[aria-label="Tác vụ khác"], button[aria-label="Tùy chọn khác"]',
      ).first().click({ timeout: 8000 });
    } catch (e) {
      await page.keyboard.press('Escape').catch(() => { /* best-effort */ });
      return { outcome: 'failed', reason: 'more-button-unreachable', detail: String(e).slice(0, 200) };
    }
    await page.waitForTimeout(1000);

    // Step 2 — guest path (a direct "Captions" / "Phụ đề" item) then host path (Language and speech submenu).
    const opened = await page.evaluate(() => {
      const doc = (globalThis as any).document;
      const items: any[] = Array.prototype.slice
        .call(doc.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]'))
        .filter((el: any) => el.offsetParent !== null);
      for (const el of items) {
        const tid = (el.getAttribute?.('data-tid') || '').toLowerCase();
        const text = (el.textContent || '').trim().toLowerCase();
        if (/(settings|cài đặt)/.test(text)) continue;
        const isCaptionItem =
          tid === 'closed-captions-button'
          || tid.includes('closed-caption')
          || text === 'captions'
          || text === 'live captions'
          || text === 'show live captions'
          || text === 'turn on live captions'
          || text === 'turn off live captions'
          || text === 'hide live captions'
          || text === 'phụ đề'
          || text === 'phụ đề trực tiếp'
          || text === 'bật phụ đề trực tiếp'
          || text === 'hiển thị phụ đề trực tiếp'
          || text === 'tắt phụ đề trực tiếp'
          || text === 'ẩn phụ đề trực tiếp';
        if (isCaptionItem) {
          if (el.getAttribute?.('aria-checked') === 'true' || /(turn off|hide|tắt|ẩn)/.test(text)) {
            return { clicked: null, path: 'already-on' as const, available: '' };
          }
          el.click();
          return { clicked: (el.textContent || '').trim() || tid, path: 'direct' as const, available: '' };
        }
      }
      for (const el of items) {
        const tid = (el.getAttribute?.('data-tid') || '').toLowerCase();
        const text = (el.textContent || '').toLowerCase();
        if (
          tid.includes('language-and-speech')
          || (text.includes('language') && text.includes('speech'))
          || (text.includes('ngôn ngữ') && (text.includes('giọng nói') || text.includes('lời nói')))
        ) {
          el.click();
          return { clicked: (el.textContent || '').trim() || tid, path: 'submenu' as const, available: '' };
        }
      }
      return { clicked: null, path: 'none' as const, available: items.map((el: any) => (el.textContent || '').trim().slice(0, 40)).join(' | ') };
    });
    if (opened.path === 'already-on') {
      await page.keyboard.press('Escape').catch(() => { /* best-effort */ });
      log('[bot] teams-captions: already enabled (direct menu toggle checked/off-label)');
      return { outcome: 'already-on' };
    }
    if (!opened.clicked) {
      // The visible menu is carried out verbatim (bounded): when the client renames the item, this
      // line is what tells us the new name instead of another blind live run.
      await page.keyboard.press('Escape').catch(() => { /* best-effort */ });
      return { outcome: 'failed', reason: 'menu-item-not-found', detail: opened.available.slice(0, 300) };
    }
    log(`[bot] teams-captions: clicked "${opened.clicked}" (${opened.path})`);
    await page.waitForTimeout(1000);

    if (opened.path === 'submenu') {
      const sub = await page.evaluate(() => {
        const doc = (globalThis as any).document;
        const items: any[] = Array.prototype.slice
          .call(doc.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]'));
        for (const el of items) {
          if (!el.offsetParent) continue;
          const tid = (el.getAttribute?.('data-tid') || '').toLowerCase();
          const text = (el.textContent || '').toLowerCase();
          if (/(settings|cài đặt)/.test(text)) continue;
          if (
            tid === 'closed-captions-button'
            || tid.includes('closed-caption')
            || text.includes('live captions')
            || text.includes('phụ đề trực tiếp')
            || text.includes('bật phụ đề')
            || text.includes('tắt phụ đề')
          ) {
            if (el.getAttribute?.('aria-checked') === 'true' || /(turn off|hide|tắt|ẩn)/.test(text)) {
              return { clicked: null, alreadyOn: true };
            }
            el.click();
            return { clicked: (el.textContent || '').trim() || tid, alreadyOn: false };
          }
        }
        return { clicked: null, alreadyOn: false };
      });
      if (sub.alreadyOn) {
        await page.keyboard.press('Escape').catch(() => { /* best-effort */ });
        log('[bot] teams-captions: already enabled (submenu toggle checked/off-label)');
        return { outcome: 'already-on' };
      }
      if (!sub.clicked) {
        await page.keyboard.press('Escape').catch(() => { /* best-effort */ });
        log('[bot] teams-captions: live-captions item not in the submenu');
        return { outcome: 'failed', reason: 'menu-item-not-found', detail: 'live-captions-not-in-submenu' };
      }
      log(`[bot] teams-captions: clicked submenu "${sub.clicked}"`);
      await page.waitForTimeout(1500);
    }

    const on = await page.evaluate((sel) => !!(globalThis as any).document.querySelector(sel), WRAPPERS);
    // The wrapper mounts only once somebody speaks, so "not yet" is not failure — the page-side
    // watcher reports captions-active the moment it appears, and IT is the authority.
    log(on
      ? '[bot] teams-captions: enabled (renderer wrapper present)'
      : '[bot] teams-captions: menu clicked, renderer wrapper not present yet — the watcher will report it');
    return { outcome: 'clicked' };
  } catch (e) {
    await page.keyboard.press('Escape').catch(() => { /* best-effort */ });
    return { outcome: 'failed', reason: 'error', detail: String(e).slice(0, 200) };
  }
}

/**
 * Run the enable flow at join with a short retry, then report. The retry exists because the Teams
 * toolbar is not present the instant the bot lands (the meeting UI settles over a few seconds) —
 * but it is BOUNDED and asynchronous, so a meeting whose tenant blocks captions costs us a few
 * seconds of background clicking and nothing else.
 *
 * A failure is a typed `captions-enable-failed` OBSERVATION on the same log stream as the
 * page-side caption observations — never an exception, never a lifecycle failure. The DOM
 * voice-level watcher is running in parallel throughout and is entirely unaffected by any of this.
 */
export async function runTeamsCaptionEnable(
  page: Page,
  log: (m: string) => void = (m) => console.log(m),
  attempts: number = TEAMS_ENABLE_CAPTIONS_ATTEMPTS,
  waitBetweenMs = 5000,
  /** Tee the typed failure into the fixture as well as the log. Optional: the enable flow must
   *  work identically for a bot that is not taping. */
  onObservation?: (source: string, obs: unknown, tMs?: number) => void,
): Promise<TeamsCaptionEnableResult> {
  let last: TeamsCaptionEnableResult = { outcome: 'failed', reason: 'error', detail: 'not attempted' };
  for (let i = 1; i <= attempts; i++) {
    last = await enableTeamsLiveCaptions(page, log).catch((e): TeamsCaptionEnableResult =>
      ({ outcome: 'failed', reason: 'error', detail: String(e).slice(0, 200) }));
    if (last.outcome !== 'failed') {
      log(`[bot] teams-captions: enable ${last.outcome} on attempt ${i}/${attempts}`);
      return last;
    }
    log(`[bot] teams-captions: enable attempt ${i}/${attempts} failed (${last.reason}) — ${last.detail ?? ''}`);
    if (i < attempts) await page.waitForTimeout(waitBetweenMs).catch(() => { /* page may be closing */ });
  }
  const observation: TeamsCaptionsEnableFailedObservation = {
    type: 'captions-enable-failed',
    platform: 'teams',
    signal: 'closed-caption',
    reason: last.reason ?? 'error',
    attempts,
    detail: last.detail,
    tMs: Date.now(),
  };
  // Same line shape as the page-side caption observations, so the CC lane reads as one stream —
  // and into the fixture beside them, so a tape says whether captions were off because the tenant
  // blocks them or because our menu path rotted.
  log(`[TeamsCaptions] observation ${JSON.stringify(observation)}`);
  try { onObservation?.('teams-captions', observation, observation.tMs); } catch { /* never breaks the join */ }
  log('[bot] teams-captions: could not switch captions on — continuing on the voice-level-outline '
    + 'watcher alone (the join and the transcript are unaffected)');
  return last;
}

/** Path (in the bot container image) to the prebuilt page-side capture bundle that defines
 *  window.TinaBrowserUtils (createGmeetCapture / createGmeetSpeakers / mixed taps). Mirrors
 *  production's browser-utils.global.js; injected via addInitScript so it is present on every
 *  navigation. Overridable by env for the VM harness. */
const BROWSER_UTILS_PATH = process.env.TINA_BROWSER_UTILS_PATH ?? '/app/browser-utils.global.js';

export interface BrowserSessionCloseOptions {
  /** Whether to write the live profile back to S3 on teardown (authenticated mode only).
   *  Callers pass false when the bot did not reach a healthy completed session so a failed or
   *  signed-out run never overwrites a working stored profile. Defaults to true. */
  persistSession?: boolean;
}

/** A handle to the live browser the bot drives. The composition root closes it on teardown. */
export interface BrowserSession {
  context: BrowserContext;
  page: Page;
  close(options?: BrowserSessionCloseOptions): Promise<void>;
}

/**
 * Only write rotated Google cookies back to S3 when the bot actually completed a signed-in
 * meeting cleanly; failed joins (including auth_session_missing or pre-admission refusals) must
 * leave the durable S3 profile untouched.
 */
export function shouldPersistAuthSession(
  result?: { status?: string; completionReason?: string } | null,
): boolean {
  return result?.status === 'completed';
}

/**
 * Assemble the Chromium launch args for a meeting bot.
 * Authenticated joins MUST omit --incognito so Chromium preserves restored Google session cookies
 * from the persistent profile dir; anonymous joins keep --incognito for clean guest isolation.
 * Multiple --disable-features=... flags are coalesced into one comma-separated flag because
 * Chromium lets a later --disable-features= overwrite an earlier one.
 */
export function buildBotBrowserArgs(authenticated?: boolean): string[] {
  const merged = [
    ...getAuthenticatedBrowserArgs(),
    ...getJoinBrowserArgs({ authenticated: !!authenticated }),
  ];
  const disabledFeatures: string[] = [];
  const seenFeatures = new Set<string>();
  const nonFeatureArgs: string[] = [];
  for (const arg of merged) {
    if (authenticated && arg === '--incognito') continue;
    if (arg.startsWith('--disable-features=')) {
      for (const feat of arg.slice('--disable-features='.length).split(',')) {
        const trimmed = feat.trim();
        if (trimmed && !seenFeatures.has(trimmed)) {
          seenFeatures.add(trimmed);
          disabledFeatures.push(trimmed);
        }
      }
      continue;
    }
    nonFeatureArgs.push(arg);
  }
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (let i = nonFeatureArgs.length - 1; i >= 0; i--) {
    const arg = nonFeatureArgs[i];
    if (!seen.has(arg)) {
      seen.add(arg);
      deduped.push(arg);
    }
  }
  deduped.reverse();
  if (disabledFeatures.length > 0) {
    deduped.push(`--disable-features=${disabledFeatures.join(',')}`);
  }
  return deduped;
}

/**
 * Page-context global fault & capture-console logger (#593 A1 + Patchright console bridge).
 * Installed via addInitScript at document-start AFTER `context.exposeFunction('logBot', ...)`.
 * Patchright disables CDP Runtime.enable so JS console.* calls do not fire `page.on('console')`;
 * this tees matching capture/error console lines to `window.logBot` without re-enabling Runtime.enable.
 */
export const PAGE_FAULT_AND_CONSOLE_INIT_SCRIPT = `(() => {
  if (window.__tinaFaultLoggerInstalled) return;
  window.__tinaFaultLoggerInstalled = true;
  var inReport = false;
  var pending = (window.__tinaPendingLogBot = window.__tinaPendingLogBot || []);
  var inflight = [];
  var safeCallLogBot = function (msg) {
    try {
      var res = window.logBot(msg);
      if (res && typeof res.then === 'function') {
        var settled = res.then(function () {}, function () {});
        inflight.push(settled);
        settled.then(function () {
          var idx = inflight.indexOf(settled);
          if (idx >= 0) inflight.splice(idx, 1);
        });
        return settled;
      }
    } catch (e) {}
    return Promise.resolve();
  };
  var flushPending = function () {
    if (typeof window.logBot === 'function' && pending.length) {
      var batch = pending.splice(0, pending.length);
      for (var k = 0; k < batch.length; k++) {
        safeCallLogBot(batch[k]);
      }
    }
    return inflight.length ? Promise.all(inflight.slice()).then(function () {}) : Promise.resolve();
  };
  window.__tinaFlushLogBot = flushPending;
  var report = function (m) {
    if (inReport) return;
    inReport = true;
    try {
      if (typeof window.logBot === 'function') {
        flushPending();
        safeCallLogBot(m);
      } else {
        // Under Patchright, exposed context bindings attach lazily to MAIN world on the first
        // MAIN-world evaluate after navigation; buffer early lines so zero faults are lost.
        if (pending.length < 50) pending.push(m);
      }
    } catch (e) {} finally { inReport = false; }
  };
  window.addEventListener('unhandledrejection', function (ev) {
    var r = ev && ev.reason;
    var msg = (r && (r.message || r.name)) ? ((r.name || 'Error') + ': ' + (r.message || '')) : String(r);
    var stack = (r && r.stack) ? r.stack : '(no stack)';
    report('[page-fault] unhandledrejection: ' + msg + ' :: ' + stack);
  });
  window.addEventListener('error', function (ev) {
    var msg;
    if (ev && ev.error && (ev.error.message || ev.error.stack)) {
      msg = (ev.error.name || 'Error') + ': ' + (ev.error.message || '') + ' :: ' + (ev.error.stack || '(no stack)');
    } else {
      var t = ev && ev.target;
      var tag = t && (t.tagName || t.nodeName);
      var src = t && (t.src || t.href || t.currentSrc);
      msg = 'event type=' + (ev && ev.type) + (tag ? ' target=' + tag : '') + (src ? ' src=' + src : '') + ' isTrusted=' + (ev && ev.isTrusted);
    }
    report('[page-fault] error: ' + msg);
  });
  var matchRe = /perspeaker|capture|stream|tinabrowser|audiocontext|error|fail/i;
  var levels = ['log', 'info', 'warn', 'error'];
  for (var i = 0; i < levels.length; i++) {
    (function (level) {
      var orig = console && console[level];
      if (typeof orig !== 'function') return;
      var wrapped = function () {
        if (!inReport) {
          try {
            var parts = [];
            for (var j = 0; j < arguments.length; j++) {
              var a = arguments[j];
              if (typeof a === 'string') parts.push(a);
              else if (a && typeof a === 'object' && typeof a.message === 'string') parts.push((a.name ? a.name + ': ' : '') + a.message);
              else { try { parts.push(String(a)); } catch (e) {} }
            }
            var text = parts.join(' ');
            if (matchRe.test(text)) report('[page-console:' + level + '] ' + text.slice(0, 500));
          } catch (e) {}
        }
        return orig.apply(this, arguments);
      };
      try { wrapped.toString = orig.toString.bind(orig); } catch (e) {}
      console[level] = wrapped;
    })(levels[i]);
  }
})();`;

export async function launchBrowser(
  inv: Invocation,
  options: { signal?: AbortSignal } = {},
): Promise<BrowserSession> {
  // Every bot gets its OWN profile dir — concurrent bots sharing one dir die on Chromium's
  // SingletonLock (#478: joining → failed <1s, "Opening in existing browser session").
  // Authenticated: restore the S3 userdata into this bot's dir before launch (index.ts:2313–2347).
  const dataDir = makeEphemeralProfileDir();
  const s3Config = {
    userdataS3Path: inv.userdataS3Path,
    s3Endpoint: inv.s3Endpoint,
    s3Bucket: inv.s3Bucket,
    s3AccessKey: inv.s3AccessKey,
    s3SecretKey: inv.s3SecretKey,
  };
  if (inv.authenticated && inv.userdataS3Path) {
    // Fail-loud restore: an unreachable/misconfigured store surfaces as a typed SessionSyncError
    // naming the session-restore step (the composition root drives it to a clean terminal failed)
    // — an authenticated bot never silently proceeds to join signed-out on a failed restore.
    try {
      await syncBrowserDataFromS3Async(s3Config, dataDir, {
        signal: options.signal,
        timeoutMs: 15_000,
      });
    } catch (e) {
      removeProfileDir(dataDir);
      throw e;
    }
    cleanStaleLocks(dataDir);
  }
  if (options.signal?.aborted) {
    removeProfileDir(dataDir);
    throw new Error('browser launch cancelled by shutdown');
  }

  // getAuthenticatedBrowserArgs() is the minimal clean set remote-browser uses for signed-in
  // joins; getJoinBrowserArgs() adds the fake-device / autoplay flags the join lane needs. The
  // join args win on conflict (later wins in Chromium arg parsing), and authenticated mode strips
  // --incognito so restored cookies remain active.
  const args = buildBotBrowserArgs(inv.authenticated);
  const { context, page } = await launchPersistentBrowser({ dataDir, args });
  if (options.signal?.aborted) {
    await context.close().catch(() => { /* shutdown raced browser startup */ });
    removeProfileDir(dataDir);
    throw new Error('browser launch cancelled by shutdown');
  }

  // Observability (L4): register `logBot` BEFORE any addInitScript so document-start scripts
  // (browser-utils, fault/console logger, WebRTC hook) already see `window.logBot` on every
  // navigation. Patchright executes init scripts in registration order.
  await context.exposeFunction('logBot', (m: string) => console.log(`[page] ${m}`)).catch(() => { /* already registered */ });

  // Voice-agent gate the page reads to decide whether to keep the mic hot (production parity).
  await context.addInitScript(`window.__tina_voice_agent_enabled = ${!!inv.voiceAgentEnabled};`);
  // #593 A1 + Patchright console bridge: installed at document-start on EVERY frame/nav.
  await context.addInitScript(PAGE_FAULT_AND_CONSOLE_INIT_SCRIPT).catch(() => { /* never fatal at launch */ });
  // Inject the page-side capture bundle on every navigation (defines window.TinaBrowserUtils).
  await context.addInitScript({ path: BROWSER_UTILS_PATH }).catch(() => {
    // The bundle may be loaded by other means in some images; capture wiring degrades to the
    // inline fallback below. Never fatal at launch.
  });

  // Zoom/Teams expose NO per-participant <audio> in the DOM — install the WebRTC hook so each
  // remote audio track is mirrored into a hidden <audio> element (→ __tinaCapturedRemoteAudioStreams)
  // the mixed lane combines. Jitsi rides the same hook: its remote audio also arrives as WebRTC
  // tracks, and hooking RTCPeerConnection is version-proof where its DOM <audio> ids are not.
  // MUST run before the page builds its RTCPeerConnections; addInitScript
  // runs at document-start, after the bundle above has defined window.TinaBrowserUtils. (L4 — Zoom/Teams.)
  if (isMixedLanePlatform(inv.platform)) {
    await context.addInitScript(
      `try { window.TinaBrowserUtils && window.TinaBrowserUtils.installRemoteAudioHook({}); } catch (e) {}`,
    ).catch(() => { /* non-fatal */ });
  } else if (inv.platform === 'google_meet') {
    // Passive document-start observer for Google Meet on Chromium 160+ (detached new Audio(),
    // WebAudio destination tees for WASM NetEq playout, and passive RTCPeerConnection tracks).
    // Strictly non-invasive: native DOM <audio> remains Priority 1; fallback activates only when
    // DOM scanning finds 0 audio-bearing elements.
    await context.addInitScript(
      `try { window.TinaBrowserUtils && window.TinaBrowserUtils.installGmeetAudioHook && window.TinaBrowserUtils.installGmeetAudioHook({}); } catch (e) {}`,
    ).catch(() => { /* non-fatal */ });
  }

  // Browser-level console events (C++ warnings via Log.entryAdded under Patchright, plus full
  // console events on stock Playwright). JS console.* lines also route via PAGE_FAULT_AND_CONSOLE_INIT_SCRIPT.
  page.on('console', (msg) => {
    const t = msg.text();
    if (/perspeaker|capture|stream|tinabrowser|audiocontext|error|fail/i.test(t)) console.log(`[page-console:${msg.type()}] ${t}`);
  });

  return {
    context,
    page,
    async close(closeOptions?: BrowserSessionCloseOptions) {
      // Flush any buffered pre-admission page faults / console errors before tearing down the
      // context (crucial when join fails before startCaptureBridge ever runs). Bounded to 500ms.
      let flushTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        evaluateMainWorld(page, () => (globalThis as any).__tinaFlushLogBot?.()).catch(() => { /* best-effort */ }),
        new Promise<void>((resolve) => { flushTimer = setTimeout(resolve, 500); }),
      ]);
      if (flushTimer) clearTimeout(flushTimer);
      await context.close().catch(() => { /* best-effort */ });
      // Write-back on clean teardown (#725): Google rotates session cookies during use, so the
      // durable copy is refreshed from the LIVE profile dir after the context flushes — the next
      // spawn restores the freshest state instead of a decaying snapshot. Clean completed runs only:
      // a SIGKILL or failed/signed-out join must never overwrite the durable copy with degraded state.
      if (inv.authenticated && inv.userdataS3Path) {
        if (closeOptions?.persistSession === false) {
          console.log('[bot] skipping session write-back (meeting did not complete signed-in)');
        } else {
          try {
            await syncBrowserDataToS3Async(s3Config, dataDir);
          } catch (e) {
            console.error(`[bot] session write-back failed (durable copy stays at last restore): ${String(e)}`);
          }
        }
      }
      removeProfileDir(dataDir);   // per-bot dir — leaking one per bot fills the disk in tina-lite
    },
  };
}

/**
 * Run `fn` in the page's MAIN execution world ({ isolatedContext: false } under Patchright 1.66+).
 * Capture and recording bridges interact with MAIN-world globals installed by addInitScript
 * (`window.TinaBrowserUtils`, `window.__tinaCapturedRemoteAudioStreams`, `window.__tina_peer_connections`).
 * Standard Playwright and test doubles safely ignore the 3rd options argument.
 */
export function evaluateMainWorld<R, Arg = undefined>(
  page: Page,
  fn: ((arg: Arg) => R | Promise<R>) | string,
  arg?: Arg,
): Promise<R> {
  return (page.evaluate as any)(fn, arg, { isolatedContext: false });
}

/**
 * Wire the page-side capture to pipeline.feedAudio. Exposes the Node bridge binding
 * `__tinaPerSpeakerAudioData(speakerIndex, samples[], tsMs?)` and starts the in-page capture
 * (preferring the shared TinaBrowserUtils module, with production's inline fallback). For the
 * mixed lane (Zoom/Teams) it instead pumps the single mixed stream + active-speaker hints.
 * Returns a stop fn that tears the page-side capture down.
 *   // L4 (O6/VM): live-validated against a real meeting.
 *   Ported from services/tina-bot/core/src/index.ts:1930, 1947–1957, 1598–1605.
 */
export async function startCaptureBridge(
  page: Page,
  inv: Invocation,
  pipeline: BotPipeline,
  telemetry?: TelemetrySink,
  /** In-meeting chat sink (jitsi lane) — each captured chat message crosses here;
   *  the composition root publishes it as a transcript.v1 `source:'chat'` segment. */
  onChat?: (sender: string, text: string) => void,
  /** Active-phase silence signal. It remains unavailable until page capture reports ready. */
  activity?: RemoteAudioActivityTap,
  voiceAudio?: (channel: number, pcm: Float32Array, stamp: number, participant?: string | null, startSample?: number) => void,
  filterAudio?: (frame:NoiseFrame,deliver:(pcm:Float32Array)=>void)=>void,
  onParticipantAvatars?: (avatars: Record<string, string>) => void,
): Promise<() => Promise<void>> {
  const mixed = isMixedLanePlatform(inv.platform);
  const perTrack = isPerTrackLanePlatform(inv.platform);   // Zoom: per-track through the per-channel lane
  const useMix = mixed && !perTrack;                        // Teams/Jitsi: the pyannote mixed lane
  const jitsi = inv.platform === 'jitsi';
  const lane: 'gmeet' | 'mixed' = mixed ? 'mixed' : 'gmeet';

  // ── O-TEL-1 raw-signal tap (a DUAL-sink) ──────────────────────────────────────────────────
  // When a TelemetrySink is wired, tee each raw frame to it BEFORE the pipeline consumes it, so a
  // live bug's exact signal is stored as captured-signal.v1 and replays offline (O-TEL-2). The tap
  // is OPTIONAL + zero-overhead when unset (makeTelemetryTap short-circuits to a single truthiness
  // check), so the proven O6 capture path is byte-for-byte unchanged. captureFrame is fire-and-forget.
  const tee = makeTelemetryTap(lane, telemetry);
  const observeRemoteAudio = makeRemoteAudioEnergyTap(activity);

  // ── Node-side frame sink: one capture.v1 frame crossing the Playwright boundary. ──
  // The page encodes PCM as compact Int16LE base64 ('i16:<b64>', ~7× smaller than JSON number[]);
  // decodePcmWire restores Float32Array and still accepts legacy number[] / 'f32:<b64>'.
  let badWireLogged = 0;
  const safeDecodePcm = (samples: PcmWirePayload): Float32Array | null => {
    try {
      const pcm = decodePcmWire(samples);
      return pcm.length > 0 ? pcm : null;
    } catch (e) {
      if (badWireLogged < 5) {
        badWireLogged++;
        console.warn(`[bot] capture bridge: dropped malformed PCM wire frame: ${String(e)}`);
      }
      return null;
    }
  };
  const onPerSpeakerAudio=(speakerIndex:number,samples:PcmWirePayload,tsMs?:number,startSample?:number):void=>{
    const pcm = safeDecodePcm(samples);
    if (!pcm) return;
    const ts = tsMs ?? Date.now();
    observeRemoteAudio(pcm);
    tee(speakerIndex,pcm,ts,undefined,undefined,startSample);                                 // O-TEL-1: tap BEFORE the pipeline
    // Teams/Jitsi (useMix): one combined stream → the pyannote mixed lane. Zoom + gmeet: per-channel —
    // an unbound track (name not yet resolved) arrives with no name → the per-channel lane opens the
    // turn UNKNOWN and upgrades it the moment the resolver binds (gmeet-pipeline onset-adopt); the
    // named path is __tinaNamedAudioData.
    const activeParticipant = inv.platform === 'teams' ? pipeline.activeParticipant?.() : undefined;
    const deliver=(audio:Float32Array)=>{
      if (useMix) pipeline.feedMixedAudio(audio, ts);
      else pipeline.feedAudio(speakerIndex,undefined,audio,ts,undefined,startSample);
      if (inv.platform === 'google_meet' || inv.platform === 'teams') {
        try { voiceAudio?.(speakerIndex, audio, ts, activeParticipant, startSample); } catch { /* voice cannot interrupt transcript */ }
      }
    };
    if((inv.platform==='google_meet'||inv.platform==='teams')&&filterAudio) {
      filterAudio({channel:speakerIndex,pcm,stamp:ts,participant:activeParticipant,startSample},deliver);
    }
    else deliver(pcm);
  };
  // gmeet: the v1 producer stamps the glow name page-side; this named variant carries it through.
  const onNamedAudio = (channel: number, glowName: string | undefined, samples: PcmWirePayload, tsMs?: number, participantId?:string|null,startSample?:number):void=>{
    const pcm = safeDecodePcm(samples);
    if (!pcm) return;
    const ts = tsMs ?? Date.now();
    observeRemoteAudio(pcm);
    tee(channel,pcm,ts,glowName,undefined,startSample);                            // O-TEL-1: tap BEFORE the pipeline
    const deliver=(audio:Float32Array)=>{
      pipeline.feedAudio(channel, glowName, audio, ts, inv.platform === "google_meet" && (participantId === null || (typeof participantId === "string" && participantId.length <= 512)) ? participantId : undefined,startSample);
      if (inv.platform === 'google_meet') { try { voiceAudio?.(channel, audio, ts, participantId, startSample); } catch { /* voice cannot interrupt transcript */ } }
    };
    if(inv.platform==='google_meet'&&filterAudio)filterAudio({channel,pcm,stamp:ts,participant:participantId,startSample},deliver);
    else deliver(pcm);
  };
  // mixed lane "who is lit" hint (Zoom/Teams active-speaker → the namer's time window).
  // Epoch-clock-guarded + counted; see makeSpeakerHintSink for the clock contract.
  const { sink: onSpeakerHint, crossed: hintsBridgeCrossed } = makeSpeakerHintSink(pipeline, undefined, telemetry);
  // Teams live captions: Teams' own ASR names the speaker, which is a second, independent naming
  // source beside the voice-level outline. The AUTHOR (never the text) is now offered to the lane
  // as evidence for a transport TRACK — still not to pipeline.recordHint, because a caption is not
  // a turn and the binder's per-turn window is exactly the machinery the track spine avoids.
  const { sink: onTeamsCaption, count: captionsBridgeCrossed } = makeTeamsCaptionSink(
    telemetry, undefined, undefined,
    mixed ? (name, tMs) => pipeline.recordCaptionName?.(name, tMs) : undefined,
  );
  // The transport sensor's edges (mixed lane, every platform): RTP contributing-source
  // activations/deactivations. They are stored AND fed to the lane, where they are the turn SPINE —
  // never a name. A1 deliberately stopped short of this hop; A2 is the hop.
  const { sink: onCsrc, crossed: csrcBridgeCrossed } = makeCsrcSink(
    telemetry, undefined,
    mixed ? (ev) => pipeline.recordTransportEvent?.(ev) : undefined,
  );
  // Every typed observation the capture path produces, teed to the fixture instead of dying with
  // the pod. Page-side producers call __tinaObservation alongside their existing log line; the
  // Node-side ones (the caption-enable outcome) call this sink directly.
  const { sink: onObservation, crossed: obsBridgeCrossed } = makeObservationSink(
    lane, telemetry, undefined,
    mixed ? (name, tMs) => pipeline.recordRosterName?.(name, tMs) : undefined,
    mixed ? (named, participants, tMs) => pipeline.recordRosterCoverage?.(named, participants, tMs) : undefined,
  );
  // C1: the four hint hops on one periodic, cumulative counter line —
  // page-emitted lives in the page console ([TeamsSpeakers]/[JitsiSpeakers] logs);
  // bridge-crossed / pipeline-received / binder matched|missed are Node-side.
  // Only the pyannote mixed lane exposes hintCounters (the binder's hop tally). The per-channel
  // lane names tracks page-side (the resolver), so there is no binder to count — skip the line.
  const countersTimer = pipeline.hintCounters ? setInterval(() => {
    const c = pipeline.hintCounters;
    console.log(`[bot] hint-counters bridge-crossed=${hintsBridgeCrossed()} pipeline-received=${c?.received ?? 0} binder-matched=${c?.matched ?? 0} binder-missed=${c?.missed ?? 0} teams-captions=${captionsBridgeCrossed()} csrc-crossed=${csrcBridgeCrossed()} observations=${obsBridgeCrossed()}`);
  }, 30_000) : null;
  countersTimer?.unref?.();   // observability only — never holds the process open

  await page.exposeFunction('__tinaPerSpeakerAudioData', onPerSpeakerAudio).catch((e: Error) => {
    if (!String(e.message).includes('already registered')) throw e;
  });
  await page.exposeFunction('__tinaNamedAudioData', onNamedAudio).catch(() => { /* optional */ });
  await page.exposeFunction('__tinaSpeakerHint', onSpeakerHint).catch(() => { /* optional */ });
  await page.exposeFunction('__tinaTeamsCaption', onTeamsCaption).catch(() => { /* optional */ });
  await page.exposeFunction('__tinaCsrc', onCsrc).catch(() => { /* optional */ });
  await page.exposeFunction('__tinaObservation', onObservation).catch(() => { /* optional */ });
  await page.exposeFunction('__tinaRemoteAudioReady', (): void => activity?.ready()).catch((e: Error) => {
    if (!String(e.message).includes('already registered')) throw e;
  });
  // #1192: how many remote streams the mix is CURRENTLY connected to and receiving from. Frame
  // arrival alone cannot separate an emptied room and a dead capture chain; this is the bit that
  // separates them, and it exists only on the page. Optional by design — the gmeet lane never
  // calls it, so its aloneness behaviour is unchanged.
  await page.exposeFunction('__tinaStreamPresence', (count: number): void => activity?.observeStreamPresence?.(count)).catch((e: Error) => {
    if (!String(e.message).includes('already registered')) throw e;
  });
  // jitsi chat → the embedder's sink (a transcript.v1 `chat` segment at the composition root).
  await page.exposeFunction('__tinaChatMessage', (sender: string, text: string): void => {
    try { onChat?.(sender, text); } catch (e) { console.error(`[bot] chat sink rejected: ${String(e)}`); }
  }).catch(() => { /* optional */ });
  // gmeet participant avatars → internal meeting-api callback (best-effort, validated on both sides).
  if (inv.platform === 'google_meet') {
    await page.exposeFunction('__tinaParticipantAvatars', (avatars: Record<string, string>): void => {
      try { onParticipantAvatars?.(avatars); } catch { /* best-effort */ }
    }).catch(() => { /* optional */ });
  }

  // ── Start the page-side capture (TinaBrowserUtils preferred; production inline fallback). ──
  // The body of this callback runs IN THE BROWSER's MAIN world (Patchright defaults page.evaluate
  // to an isolated world, where window.TinaBrowserUtils and the WebRTC hook registry are hidden).
  await evaluateMainWorld(page, async ({ isMixed, isPerTrack, isJitsi, isTeams, isZoom, botName, captureBufferSize, mainAudioGraceMs, mainAudioSilenceMs, mainAudioEnergyRms }) => {
    const w = (globalThis as any) as Record<string, any>;
    try { w.__tinaFlushLogBot?.(); } catch { /* flush buffered pre-capture page faults/console lines */ }
    // Compact Int16LE + base64 wire encoder for crossing Playwright exposeFunction (~7× smaller
    // than JSON-serialized number[], reusing one scratch byte buffer to avoid per-frame GC).
    let pcmScratch = new Uint8Array(4096 * 2);
    const encodePcmWire = (pcm: Float32Array): string | number[] => {
      const byteLen = pcm.length * 2;
      if (pcmScratch.length < byteLen) pcmScratch = new Uint8Array(byteLen);
      const bytes = pcmScratch.subarray(0, byteLen);
      for (let i = 0; i < pcm.length; i++) {
        const raw = pcm[i];
        const s = Number.isFinite(raw) ? (raw < -1 ? -1 : raw > 1 ? 1 : raw) : 0;
        const q = s < 0 ? Math.max(-32768, Math.round(s * 0x8000)) : Math.min(32767, Math.round(s * 0x7fff));
        bytes[i * 2] = q & 0xff;
        bytes[i * 2 + 1] = (q >> 8) & 0xff;
      }
      const btoaFn = (globalThis as any).btoa;
      if (typeof btoaFn === 'function') {
        let bin = '';
        for (let i = 0; i < byteLen; i += 4096) {
          const chunk = bytes.subarray(i, Math.min(i + 4096, byteLen));
          bin += String.fromCharCode.apply(null, chunk as any);
        }
        return 'i16:' + btoaFn(bin);
      }
      if (typeof Buffer !== 'undefined') {
        return 'i16:' + Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
      }
      return Array.from(pcm);
    };
    if (isMixed) {
      // Zoom/Teams/Jitsi ride the WebRTC hook (installRemoteAudioHook, installed pre-nav), which mirrors
      // each remote participant's audio track into w.__tinaCapturedRemoteAudioStreams AND into a hidden
      // <audio data-tina-injected> element (that latter copy is what the recorder taps — untouched by
      // either path below). Two transcription topologies split here:
      //   • PER-TRACK (Zoom — confirmed live: multi-stream, stable per-participant, 0 teardowns): capture
      //     EACH track on its OWN channel and name it from the active-speaker hints, through the SAME
      //     per-channel, name-at-onset engine Google Meet uses. A track = one speaker (ground truth), so
      //     overlap is separated by the tracks themselves.
      //   • MIXED (Teams/Jitsi — per-track topology NOT yet witnessed; Teams may use remapped active-
      //     speaker SLOTS): combine every track into ONE stream and let @tina/mixed-pipeline (pyannote)
      //     re-separate speakers, named by time-windowed hints. Kept until each platform's streams are
      //     seen live (streams ≈ participants → safe to flip to per-track; streams ≫ participants → slots).
      if (isPerTrack) {
      // ── The track→name resolver ──────────────────────────────────────────────────────────────
      // Zoom's remote audio is STABLE per participant: verified live that each speaker gets their OWN
      // WebRTC stream (a permanent channel here), appearing when they first become active and never
      // remapped or reused — 5 streams for 5 speakers, ch=3/ch=4 arriving only when the 4th/5th person
      // first spoke. The unreliable part is the NAME: Zoom's active-speaker DOM is a sticky dominant-
      // speaker spotlight (worse under screen-share) that lags/holds the wrong person. Attaching each
      // stable channel to the right name and DEFENDING it against that DOM is the resolver's whole job,
      // and it is the SAME job GmeetChannelBinder does for Meet's glow and TrackNamer for the Teams
      // CSRC spine — so, like both of those, it is a pure module (@tina/zoom-capture,
      // createTrackNameResolver: vote · margin hysteresis · 1:1 by identity · purity co-hold · idle
      // release · self-exclusion · Speaker A/B/C) with goldens, bundled into TinaBrowserUtils. It is
      // NOT written here: an attribution algorithm inside a serialized page closure cannot be tested,
      // diffed against its two siblings, or replayed against a fixture, which is exactly why this lane
      // was the one lane with no offline evidence.
      if (!w.__tinaTrackNamer) {
        const makeResolver = w.TinaBrowserUtils?.createTrackNameResolver;
        if (makeResolver) {
          w.__tinaTrackNamer = makeResolver({
            mode: isTeams ? 'additive' : 'exclusive',
            // The leak-proof backstop: our own tile can never become a remote channel's identity,
            // even in the window where the watcher's self marker is transiently absent.
            selfName: botName,
            onBind: (ch: number, name: string, votes: number): void => {
              // A FLIP (the resolver changing its mind about a channel) is a different event from a
              // first BIND and reads differently in a tape: the first is the algorithm working, the
              // second is it correcting a wrong name — which the per-channel lane cannot repaint, so
              // an unexplained flip rate is the symptom that would send us to the fixture.
              if (!w.__tinaTrackBound) w.__tinaTrackBound = new Map();
              const prev = w.__tinaTrackBound.get(ch);
              w.__tinaTrackBound.set(ch, name);
              w.logBot?.('[pertrack] bound ch=' + ch + ' → ' + name + ' (' + votes + ' votes)');
              w.__tinaObservation?.('pertrack', {
                type: prev ? 'pertrack-flip' : 'pertrack-bind',
                channel: ch, name, previous: prev, votes, tMs: Date.now(),
              }, Date.now());
            },
          });
        } else {
          // Absence of an expected signal is itself a reportable state (P18/ADR-0010): without the
          // resolver every channel stays unnamed, which is a degraded run, not a broken one — so say
          // so as DATA and keep capturing.
          w.logBot?.('[pertrack] resolver unavailable — TinaBrowserUtils.createTrackNameResolver missing; channels stay unnamed');
          w.__tinaObservation?.('pertrack', { type: 'pertrack-resolver-absent', tMs: Date.now() }, Date.now());
        }
      }

      // ── Per-track capture: one 16 kHz PCM tap per remote track, each on its own stable channel ──
      // ONE shared AudioContext hosts every track's tap (Chromium hard-caps concurrent AudioContexts
      // at 6 — a per-track context would drop the 7th+ participant in a large meeting). Each track gets
      // its own ScriptProcessor on that context; callbacks share the page's main thread.
      // All tracks use one epoch-anchored monotonic page clock. Each frame is stamped at
      // callback time minus its duration; skipped callbacks cannot compress elapsed time.
      // Resolver hints and frame times remain on the same epoch timeline.
      // #1195 — the deaf-capture guard's presence oracle, on THIS lane too. The guard abstains
      // whenever it is never told about streams (aloneness.ts row 2: `streamsPresentAt === undefined`
      // → 'alone', i.e. no objection), so a capture branch that never calls __tinaStreamPresence
      // silently opts its platform OUT of the guard: a Zoom bot whose capture chain dies mid-meeting
      // could once again leave a LIVE meeting as completed(left_alone) — a recorded success, and
      // silent. The mixed branch walks __tinaMixStreamRefs; per-track walks the hook's own array and
      // counts the same bit — an audio track that is `live` and not `muted` (a remote track mutes
      // when packets stop arriving). Reported on every rescan INCLUDING the zero case, because zero
      // is what row 2 (the genuinely empty room) is made of.
      const reportPerTrackPresence = (): void => {
        let live = 0;
        for (const s of (w.__tinaCapturedRemoteAudioStreams || []) as Array<any>) {
          try {
            const tracks = s?.getAudioTracks ? s.getAudioTracks() : [];
            for (const t of tracks) {
              if (t && t.readyState === 'live' && t.muted !== true) { live++; break; }
            }
          } catch { /* a stream may have been torn down mid-walk */ }
        }
        try { w.__tinaStreamPresence?.(live); } catch { /* presence must never break capture */ }
      };
      // The lane's SHAPE as data (P18/ADR-0010), not only as a log line — the same reason
      // mix-topology exists, and the csrc-wiring test's own assertion: "the mix topology crossed as
      // DATA". N per-participant tracks behave nothing like one server mix, and the difference
      // decides how a tape may be read. Emitted on the first capture and on every CHANGE, so the
      // fixture carries the shape over time rather than one snapshot taken before everyone arrived.
      const countAttachedTracks = (): number => {
        if (!w.__tinaTrackCaps) return 0;
        let n = 0;
        for (const e of w.__tinaTrackCaps.values()) {
          if (e && !e.disposed && (e.node || e.proc)) n++;
        }
        return n;
      };
      const reportPerTrackTopology = (): void => {
        const n = countAttachedTracks();
        if (w.__tinaTrackTopology === n) return;
        w.__tinaTrackTopology = n;
        w.__tinaObservation?.('pertrack', { type: 'pertrack-topology', streams: n, tMs: Date.now() }, Date.now());
      };
      const setupPerTrack = (): void => {
        reportPerTrackPresence();
        const streams = (w.__tinaCapturedRemoteAudioStreams || []) as Array<{ id: string }>;
        if (!streams.length) return;
        if (!w.__tinaTrackCtx) {
          w.__tinaTrackCtx = new (globalThis as any).AudioContext({ sampleRate: 16000 });
          w.__tinaTrackCtx.resume?.();
          w.__tinaTrackEpochMs = Date.now() - performance.now();
          w.__tinaTrackCaps = new Map();
          w.__tinaTrackNextCh = 0;
        }
        const ctx = w.__tinaTrackCtx;
        const SR = 16000;
        for (const s of streams) {
          if (!s || w.__tinaTrackCaps.has(s.id)) continue;
          const allTracks: any[] = typeof (s as any).getAudioTracks === 'function' ? (s as any).getAudioTracks() : [];
          const liveTracks = allTracks.filter((t) => t && t.readyState !== 'ended');
          if (allTracks.length > 0 && liveTracks.length === 0) continue;
          const ch: number = w.__tinaTrackNextCh++;
          let src: any = null;
          let entry: Record<string, any> | null = null;
          const detachWorkletNode = (node: any): void => {
            if (!node) return;
            try { if (node.port) node.port.onmessage = null; } catch { /* */ }
            try { node.disconnect?.(); } catch { /* */ }
          };
          const evictEntry = (): void => {
            if (entry?.disposed) return;
            if (entry) {
              entry.disposed = true;
              detachWorkletNode(entry.node);
              entry.node = null;
              try { if (entry.proc) { entry.proc.onaudioprocess = null; entry.proc.disconnect(); entry.proc = null; } } catch { /* */ }
              if (w.__tinaTrackCaps?.get(s.id) === entry) w.__tinaTrackCaps.delete(s.id);
            }
            try { src?.disconnect?.(); } catch { /* */ }
            reportPerTrackTopology();
          };
          try {
            src = ctx.createMediaStreamSource(s);
            let lastFrameEndMs: number | undefined;
            let lastGapReportMs = -Infinity;
            let nextStartSample = 0;
            const handleTrackFrame = (input: Float32Array, timeline?: { captureMs: number; startSample: number }): void => {
              const frameMs = (input.length / SR) * 1000;
              const frameEndMs = timeline ? timeline.captureMs + frameMs : w.__tinaTrackEpochMs + performance.now();
              const ts = timeline ? timeline.captureMs : frameEndMs - frameMs;
              const startSample = timeline ? timeline.startSample : nextStartSample;
              nextStartSample = startSample + input.length;
              // Callback delivery approximates capture time; it cannot reconstruct audio
              // lost upstream. Report discontinuities before silence gating so they remain
              // distinguishable from a participant simply not speaking.
              const gapMs = lastFrameEndMs === undefined ? 0 : ts - lastFrameEndMs;
              if (gapMs > 1000 && frameEndMs - lastGapReportMs >= 10000) {
                w.__tinaObservation?.('pertrack', { type: 'capture-clock-gap', channel: ch, gapMs, frameMs, tMs: ts }, ts);
                lastGapReportMs = frameEndMs;
              }
              lastFrameEndMs = frameEndMs;
              let maxVal = 0, energy = 0;
              for (let i = 0; i < input.length; i++) { const a = Math.abs(input[i]); if (a > maxVal) maxVal = a; energy += input[i] * input[i]; }
              if (!(Math.sqrt(energy / input.length) >= 0.0001)) return;
              // Quiet audio reaches ASR without becoming new evidence for a speaker name.
              if (maxVal > 0.005) w.__tinaTrackNamer?.markHot(ch, ts, maxVal);
              const name = w.__tinaTrackNamer?.resolve(ch, ts);
              const wire = encodePcmWire(input);
              // An UNBOUND channel deliberately crosses with NO name, not with its Speaker A/B/C
              // label: the per-channel lane opens such a turn UNKNOWN and RENAMES it in place the
              // moment the resolver binds (gmeet-pipeline's onset-adopt). Handing it a label instead
              // would make that turn already-named, so the real name would arrive as a rotation and
              // SPLIT one person's turn in two. The label is what a reader should see for a channel
              // that never earns a name; carrying it to the transcript needs the retroactive repaint
              // the transport spine has (stable speaker_key) and the per-channel lane does not — the
              // Commit-B follow-up. Until then it is reported as data on the bind observations.
              if (name) w.__tinaNamedAudioData(ch, name, wire, ts, undefined, startSample);
              else w.__tinaPerSpeakerAudioData(ch, wire, ts, startSample);
            };
            entry = { ch, src, proc: null, node: null, mode: 'script-processor', disposed: false };
            const activeEntry = entry;
            const attachScriptProcessor = (): void => {
              if (activeEntry.disposed) return;
              const proc = ctx.createScriptProcessor(4096, 1, 1);
              proc.onaudioprocess = (e: any): void => {
                if (activeEntry.disposed) return;
                handleTrackFrame(e.inputBuffer.getChannelData(0) as Float32Array);
              };
              try {
                src.connect(proc);
                proc.connect(ctx.destination);                   // pull the processor (it outputs silence)
              } catch (connectErr) {
                try { proc.onaudioprocess = null; proc.disconnect(); } catch { /* */ }
                throw connectErr;
              }
              activeEntry.proc = proc;
              activeEntry.mode = 'script-processor';
            };
            w.__tinaTrackCaps.set(s.id, activeEntry);
            const endedTracks = new Set<any>();
            const checkTrackEnd = (endedTrack: any): void => {
              endedTracks.add(endedTrack);
              const currentTracks: any[] = typeof (s as any).getAudioTracks === 'function' ? (s as any).getAudioTracks() : [];
              const tracksToCheck = currentTracks.length > 0 ? currentTracks : liveTracks;
              if (tracksToCheck.every((t) => !t || endedTracks.has(t) || t.readyState === 'ended')) {
                evictEntry();
              }
            };
            for (const audioTrack of liveTracks) {
              if (typeof audioTrack.addEventListener === 'function') {
                audioTrack.addEventListener('ended', () => { checkTrackEnd(audioTrack); }, { once: true });
              }
            }
            const canWorklet = Boolean(
              ctx.audioWorklet
              && typeof (globalThis as any).AudioWorkletNode === 'function'
              && typeof w.TinaBrowserUtils?.createPcmCaptureNode === 'function',
            );
            if (canWorklet) {
              activeEntry.mode = 'worklet';
              w.TinaBrowserUtils.createPcmCaptureNode(
                ctx,
                (pcm: Float32Array, tl?: { captureMs: number; startSample: number }) => {
                  if (!activeEntry.disposed) handleTrackFrame(pcm, tl);
                },
                undefined,
                4096,
              ).then((node: any) => {
                if (activeEntry.disposed) {
                  detachWorkletNode(node);
                  return;
                }
                try {
                  src.connect(node);
                  node.connect(ctx.destination);
                  activeEntry.node = node;
                } catch (connectErr) {
                  detachWorkletNode(node);
                  throw connectErr;
                }
                w.logBot?.('[pertrack] capturing ch=' + ch + ' via AudioWorklet (' + countAttachedTracks() + ' track(s))');
                reportPerTrackTopology();
                w.__tinaRemoteAudioReady?.();
              }).catch((workletErr: any) => {
                if (activeEntry.disposed) return;
                w.logBot?.('[pertrack] AudioWorklet failed ch=' + ch + ' — falling back to ScriptProcessor: ' + String(workletErr));
                w.__tinaObservation?.('pertrack', { type: 'pertrack-worklet-fallback', channel: ch, error: String(workletErr), tMs: Date.now() }, Date.now());
                try {
                  attachScriptProcessor();
                  reportPerTrackTopology();
                  w.__tinaRemoteAudioReady?.();
                } catch (fbErr: any) {
                  evictEntry();
                  w.logBot?.('[pertrack] ScriptProcessor fallback failed ch=' + ch + ': ' + String(fbErr));
                  w.__tinaObservation?.('pertrack', { type: 'pertrack-capture-failed', channel: ch, error: String(fbErr), tMs: Date.now() }, Date.now());
                }
              });
            } else {
              attachScriptProcessor();
              w.logBot?.('[pertrack] capturing ch=' + ch + ' (' + countAttachedTracks() + ' track(s))');
              reportPerTrackTopology();
              w.__tinaRemoteAudioReady?.();
            }
          } catch (e: any) {
            evictEntry();
            // A track we could not tap is a participant we cannot hear — a fault, and one that only
            // this line ever sees. It crosses as data for the same reason the watcher's no-signal
            // observation does: absence of an expected signal is itself a reportable state.
            w.logBot?.('[pertrack] track setup failed ch=' + ch + ': ' + String(e));
            w.__tinaObservation?.('pertrack', { type: 'pertrack-capture-failed', channel: ch, error: String(e), tMs: Date.now() }, Date.now());
          }
        }
      };
      setupPerTrack();
      w.__tinaMixRescan = (globalThis as any).setInterval(setupPerTrack, 2000); // pick up late-joining tracks
      // Zoom's active-speaker DOM watcher — the WHO signal the resolver correlates with per-track energy
      // (also teed to __tinaSpeakerHint for telemetry; the pipeline's recordHint is a no-op on this lane).
      if (isZoom && w.TinaBrowserUtils?.createZoomSpeakers && !w.__tinaZoomSpeakers) {
        let lastActive: string | null = null;
        w.__tinaZoomSpeakers = w.TinaBrowserUtils.createZoomSpeakers({
          selfName: botName,
          log: (m: string) => w.logBot?.('[ZoomSpeakers] ' + m),
          onSpeakerChange: (name: string | null) => {
            const tMs = Date.now();
            if (name) { w.__tinaTrackNamer?.onSpeak(name, tMs, false); w.__tinaSpeakerHint?.(name, tMs, false); }
            else if (lastActive) { w.__tinaTrackNamer?.onSpeak(lastActive, tMs, true); w.__tinaSpeakerHint?.(lastActive, tMs, true); }
            lastActive = name;
          },
        });
      }
      return;
      }
      // ── MIXED lane (Teams/Jitsi): one combined stream, pyannote re-separates speakers ──
      // Kept until each platform's per-track topology is witnessed live (see the split note above): a
      // Teams slot-remap OR a single mixed stream would defeat per-track, and the mix + pyannote is robust
      // to both. Teams delivers the COMPLETE meeting audio as a single server-side mix whose track id is
      // prefixed "mainAudio" — witnessed live: the standard web client receives exactly ONE audio receiver.
      // The bot is ALSO handed a redundant track (e.g. a dominant-speaker copy) whose audio is already
      // inside that mix; combining both double-feeds every word to the transcriber → repeated words. So on
      // Teams mix ONLY the mainAudio track. Jitsi keeps combining all tracks (its topology isn't witnessed).

      // #1192 — report how many connected remote streams are LIVE and carrying data, every rescan.
      // `__tinaMixSeen` cannot answer this: it is a monotonic id ledger (dedupe for the connect
      // loop), so it counts streams EVER connected — crossing that number would leave a bot that
      // once saw a participant unable to resolve left_alone for the rest of the meeting. This walks
      // the connected stream objects instead and counts the ones whose audio track is `live` and
      // not `muted` (a remote track mutes when packets stop arriving). Node-side the count is
      // sticky over a staleness window, so the DTX gap between talk spurts cannot read as an
      // empty room.
      const reportStreamPresence = (): void => {
        let live = 0;
        for (const s of (w.__tinaMixStreamRefs || []) as Array<any>) {
          try {
            const tracks = s?.getAudioTracks ? s.getAudioTracks() : [];
            for (const t of tracks) {
              if (t && t.readyState === 'live' && t.muted !== true) { live++; break; }
            }
          } catch { /* a stream may have been torn down mid-walk */ }
        }
        try { w.__tinaStreamPresence?.(live); } catch { /* presence must never break capture */ }
      };
      const setupMix = (): void => {
        reportStreamPresence();
        let streams = (w.__tinaCapturedRemoteAudioStreams || []) as Array<any>;
        let teamsSelectedMainAudio = false;
        if (isTeams && streams.length) {
          // selectTeamsMixStreams (bundled via TinaBrowserUtils) prefers the server mix and FAILS OPEN
          // if it never appears — see its doc for why an unconditional preference is the more
          // dangerous bug. Kept out of this callback so the page and its unit test run one
          // implementation; a hand-copied twin here would drift from the test on the first edit.
          const select = w.TinaBrowserUtils?.selectTeamsMixStreams;
          if (select) {
            // PRESENCE IS NOT LIVENESS. A mainAudio track that appears and then carries pure silence
            // passes the absence check forever, so the bot captures nothing while the real tracks sit
            // mirrored and unused — and the lane's own csrc→pyannote watchdog cannot rescue it,
            // because that demotion needs ENERGETIC audio to fire. Latch the verdict once (so the
            // pick cannot oscillate as the fallback's own audio arrives) and keep reporting it.
            const provedSilent = w.TinaBrowserUtils?.mainAudioProvedSilent;
            // Only evaluate mainAudio silence once a mainAudio-* stream has actually been selected;
            // initial silence during fallback-all must never prematurely latch mainAudioDead.
            if (w.__tinaTeamsMainAudioSelected && !w.__tinaTeamsMainAudioDead && provedSilent?.({
              captureStartedMs: w.__tinaMixCaptureStartedMs ?? null,
              energeticMs: w.__tinaMixEnergeticMs || 0,
              nowMs: Date.now(),
              silenceMs: mainAudioSilenceMs,
            })) {
              w.__tinaTeamsMainAudioDead = true;
              // SAY IT. The counters showed a healthy-looking bot for the whole of 26040 while it
              // captured nothing; the only trace was a number nobody was reading. A capture that
              // has proved dead is a typed observation, so it lands in the tape beside the silence
              // it is describing and a replay can find it without a human noticing first.
              w.logBot?.('[mixed] MAIN-AUDIO ABSENT — the picked mix produced no sound; falling back to every track');
              w.__tinaObservation?.('mixed', {
                type: 'main-audio-absent',
                platform: isTeams ? 'teams' : 'mixed',
                capturedMs: w.__tinaMixCaptureStartedMs ? Date.now() - w.__tinaMixCaptureStartedMs : 0,
                energeticMs: w.__tinaMixEnergeticMs || 0,
                framesSeen: w.__tinaMixFrames || 0,
                silenceMs: mainAudioSilenceMs,
                tMs: Date.now(),
              }, Date.now());
            }
            const sel = select(streams, {
              firstMissMs: w.__tinaTeamsNoMainSince ?? null,
              nowMs: Date.now(),
              graceMs: mainAudioGraceMs,
              mainAudioSilent: !!w.__tinaTeamsMainAudioDead,
              mainAudioCapturedMs: w.__tinaMixCaptureStartedMs ? Date.now() - w.__tinaMixCaptureStartedMs : 0,
            });
            if (sel.outcome === 'main-audio') {
              w.__tinaTeamsNoMainSince = null;
              w.__tinaTeamsMainAudioSelected = true;
              teamsSelectedMainAudio = true;
            }
            else {
              w.__tinaTeamsNoMainSince = w.__tinaTeamsNoMainSince || Date.now();
              w.__tinaTeamsMainAudioSelected = false;
            }
            // Re-emitted on EVERY falling-back rescan, deliberately: the latched one-shot warning it
            // replaces meant a bot capturing the wrong thing said so once and looked healthy after.
            if (sel.observation) {
              w.logBot?.('[mixed] observation ' + JSON.stringify(sel.observation));
              w.__tinaObservation?.('mixed', sel.observation, Date.now());
            }
            streams = sel.streams;
          }
        }
        if (!streams.length) return;
        // How many streams the mix is built from is a FACT about the meeting's topology, not a
        // log line: one server-side mix behaves nothing like N per-participant tracks, and the
        // difference decides how a tape may be read. Emitted on the first mix and again on every
        // CHANGE (a late track joining), so the tape carries the shape over time rather than one
        // snapshot taken before everyone arrived.
        const reportTopology = (): void => {
          const n = w.__tinaMixSeen ? w.__tinaMixSeen.size : 0;
          if (w.__tinaMixTopology === n) return;
          w.__tinaMixTopology = n;
          w.__tinaObservation?.('mixed', { type: 'mix-topology', streams: n, tMs: Date.now() }, Date.now());
        };
        if (!w.__tinaMixCtx) {
          w.__tinaMixCtx = new (globalThis as any).AudioContext({ sampleRate: 16000 });
          w.__tinaMixCtx.resume?.();
          w.__tinaMixDest = w.__tinaMixCtx.createMediaStreamDestination();
          w.__tinaMixSeen = new Set();
          w.__tinaMixSources = new Map();
        }
        if (!w.__tinaMixSources) w.__tinaMixSources = new Map();
        for (const s of streams) {
          if (!s || w.__tinaMixSeen.has(s.id)) continue;
          try {
            const srcNode = w.__tinaMixCtx.createMediaStreamSource(s);
            srcNode.connect(w.__tinaMixDest);
            w.__tinaMixSeen.add(s.id);
            w.__tinaMixSources.set(s.id, srcNode);
            (w.__tinaMixStreamRefs = w.__tinaMixStreamRefs || []).push(s);
            w.logBot?.('[mixed] connected remote stream ' + w.__tinaMixSeen.size + (s.id ? ' (' + String(s.id).slice(0, 32) + ')' : ''));
            reportTopology();
          } catch { /* a stream may not be connectable yet */ }
        }
        // If Teams fell back to capturing all streams before mainAudio-* arrived, cleanly disconnect
        // redundant non-mainAudio sources once mainAudio-* is connected so audio is never double-fed.
        if (teamsSelectedMainAudio && w.__tinaMixSources?.size) {
          const keepIds = new Set(streams.map((s: any) => s?.id).filter(Boolean));
          const hasConnectedMain = [...keepIds].some((id) => w.__tinaMixSeen.has(id));
          if (hasConnectedMain) {
            let pruned = 0;
            for (const [id, srcNode] of [...w.__tinaMixSources.entries()]) {
              if (keepIds.has(id)) continue;
              try { srcNode?.disconnect?.(); } catch { /* */ }
              w.__tinaMixSources.delete(id);
              w.__tinaMixSeen.delete(id);
              pruned++;
            }
            if (pruned > 0) {
              w.__tinaMixStreamRefs = (w.__tinaMixStreamRefs || []).filter((s: any) => s && keepIds.has(s.id));
              // Reset silence-detection metering so prior fallback-all audio cannot mask a dead mainAudio stream.
              w.__tinaMixCaptureStartedMs = Date.now();
              w.__tinaMixEnergeticMs = 0;
              w.__tinaMixFrames = 0;
              w.logBot?.('[mixed] promoted to mainAudio stream — disconnected ' + pruned + ' redundant stream(s)');
              reportTopology();
            }
          }
        }
        if (!w.__tinaMixedCapture && w.__tinaMixSeen.size && w.TinaBrowserUtils?.createMixedAudioCapture) {
          const mixGen = (w.__tinaMixGen = (w.__tinaMixGen || 0) + 1);
          w.__tinaMixedCapture = true; // guard re-entry while the async create resolves
          // Meter the mix as it is captured: the silence verdict above needs to know whether the
          // stream we PICKED ever carried sound, and this callback is the only place that sees it.
          const meterAndForward = (pcm: Float32Array, tsMs?: number, startSample?: number): void => {
            if (w.__tinaMixGen !== mixGen) return;
            if (w.__tinaMixCaptureStartedMs === undefined || w.__tinaMixCaptureStartedMs === null) {
              w.__tinaMixCaptureStartedMs = Date.now();
            }
            // Frames seen at all — the difference between a mix that is QUIET and one that is not
            // there. Both end in the same fallback, but a fixture should not have to infer which.
            w.__tinaMixFrames = (w.__tinaMixFrames || 0) + 1;
            let sum = 0;
            for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
            if (pcm.length && Math.sqrt(sum / pcm.length) >= mainAudioEnergyRms) {
              w.__tinaMixEnergeticMs = (w.__tinaMixEnergeticMs || 0) + (pcm.length / 16000) * 1000;
            }
            // Stamp each frame with the ACCUMULATED-AUDIO-TIME clock the capture provides (tsMs = the
            // wall-clock of the audio the frame HOLDS — anchor + samples/rate — on the page clock, the same
            // domain as the hints' tMs). Passing that through (not Node RECEIPT time, and not Date.now() at
            // callback time which still carries the ~256ms ScriptProcessor buffer latency) is what lets the
            // speaker-hint binder align frames to hints; without it ~3/4 of hints missed → misattribution.
            w.__tinaPerSpeakerAudioData(0, encodePcmWire(pcm), tsMs, startSample);
          };
          const createMixedWorkletNode = typeof w.TinaBrowserUtils?.createPcmCaptureNode === 'function'
            ? (audioCtx: any, onPcm: any) => w.TinaBrowserUtils.createPcmCaptureNode(audioCtx, onPcm, undefined, captureBufferSize)
            : undefined;
          Promise.resolve(w.TinaBrowserUtils.createMixedAudioCapture(
            w.__tinaMixDest.stream,
            meterAndForward,
            {
              replay: false,
              includeSilence: isTeams,
              bufferSize: captureBufferSize,
              ...(createMixedWorkletNode ? { createCaptureNode: createMixedWorkletNode } : {}),
              log: (m: string) => w.logBot?.('[mixed] ' + m),
            },
          ))
            .then((cap: any) => {
              // If stop() or restartMixedCapture() fired while AudioWorklet addModule was pending,
              // tear down the newly-created capture immediately so its AudioContext cannot leak.
              if (w.__tinaMixGen !== mixGen) {
                try { if (cap && typeof cap.stop === 'function') cap.stop(); } catch { /* */ }
                return null;
              }
              w.__tinaMixedCapture = cap;
              // THE CLOCK STARTS WHEN CAPTURE STARTS, NOT WHEN AUDIO ARRIVES.
              //
              // The silence guard must not depend on the very thing it exists to detect the absence
              // of. Started here, elapsed time is measured against capture being ALIVE, so a picked
              // track that delivers NOTHING still arms the capture-all fallback: a mix that carries
              // no frames at all and a mix that carries silent frames reach the same verdict.
              //
              // Anchoring the clock in the PCM callback instead would make absence-of-frames
              // invisible — no callback, no start time, and every rescan reading "nothing captured
              // yet, so not evidence of silence" while the meeting produces no transcript at all.
              // Silence-with-frames is unaffected either way: it sets energeticMs > 0 and exits early.
              if (w.__tinaMixCaptureStartedMs === undefined || w.__tinaMixCaptureStartedMs === null) {
                w.__tinaMixCaptureStartedMs = Date.now();
              }
              return cap?.start?.();
            })
            .then(async () => {
              if (w.__tinaMixGen !== mixGen) return;
              await w.__tinaRemoteAudioReady?.();
              w.logBot?.('[mixed] capture started over ' + w.__tinaMixSeen.size + ' stream(s)');
            })
            .catch((e: any) => {
              if (w.__tinaMixGen === mixGen) {
                try {
                  if (w.__tinaMixedCapture && typeof w.__tinaMixedCapture.stop === 'function') {
                    w.__tinaMixedCapture.stop();
                  }
                } catch { /* */ }
                w.__tinaMixedCapture = null;
              }
              w.logBot?.('[mixed] capture start failed: ' + String(e));
            });
        }
      };
      setupMix();
      w.__tinaMixRescan = (globalThis as any).setInterval(setupMix, 2000); // pick up late-arriving tracks

      // ── the transport sensor (mixed lane, EVERY platform) ────────────────────────────────────
      // RTP labels the server-side mix with the sources it mixed; the sensor turns that into turn
      // EDGES instead of the two inferences the lane makes today. It lives here rather than in a
      // platform branch because it has no platform vocabulary in it — a client that mixes
      // server-side reports contributing sources whatever its DOM looks like — and it reuses the
      // remote-audio hook's peer-connection registry, so it patches nothing and races nothing.
      // A page with no peer connections (the negative path, and the common one) yields zero
      // transitions and zero errors. The gmeet lane never reaches this branch: it captures each
      // participant separately and has no mix to disambiguate.
      if (w.TinaBrowserUtils?.createCsrcPoll && !w.__tinaCsrcPoll) {
        try {
          w.__tinaCsrcPoll = w.TinaBrowserUtils.createCsrcPoll({
            // DIAGNOSTIC ONLY: this crosses to the captured-signal tape + the counters. It is NOT
            // wired to __tinaSpeakerHint — an observation that quietly became a hint would change
            // speaker attribution while claiming to merely watch it.
            onTransition: (t: { csrc: number; active: boolean; tMs: number; audioLevel?: number; rtpTimestamp?: number }) =>
              w.__tinaCsrc?.(t.csrc, t.active, t.tMs, t.audioLevel, t.rtpTimestamp),
            onObservation: (o: Record<string, unknown>) => {
              w.logBot?.('[Csrc] observation ' + JSON.stringify(o));
              w.__tinaObservation?.('csrc', o, Date.now());
            },
            log: (m: string) => w.logBot?.('[Csrc] ' + m),
          });
        } catch (e: any) {
          w.__tinaCsrcPoll = null;
          w.logBot?.('[Csrc] init failed — continuing without transport observation: ' + String(e));
        }
      } else if (!w.TinaBrowserUtils?.createCsrcPoll) {
        w.logBot?.('[Csrc] not in the browser bundle — continuing without transport observation');
      }

      if (isTeams) {
        // Teams contributes the WHO signal the mixed audio can't carry: the voice-level
        // "blue-square" outline watcher (@tina/teams-capture — the SAME module the desktop
        // extension runs) emits debounced speaking start/stop per participant; each crosses
        // to the Node side as a speaker hint (epoch tMs) and the pipeline stamps the
        // platform's 'dom-outline' kind at its wiring seam.
        if (w.TinaBrowserUtils?.createTeamsSpeakers && !w.__tinaTeamsSpeakers) {
          w.__tinaTeamsSpeakers = w.TinaBrowserUtils.createTeamsSpeakers({
            selfName: botName,
            log: (m: string) => w.logBot?.('[TeamsSpeakers] ' + m),
            onSpeaking: (name: string, _id: string, isEnd: boolean, tMs: number) =>
              w.__tinaSpeakerHint?.(name, tMs, isEnd),
            // Typed producer DIAGNOSTICS — signal-absent / indicator-fired /
            // indicator-silent / name-unresolved. They are logged, never turned
            // into a hint: a diagnostic that becomes a name is a fabricated name.
            onObservation: (o: Record<string, unknown>) => {
              w.logBot?.('[TeamsSpeakers] observation ' + JSON.stringify(o));
              w.__tinaObservation?.('teams-speakers', o, Date.now());
            },
          });
          // Coverage + liveness of the WHO signal, alongside the hint counters.
          // The failure this exists for was silent: 3 of 4 tiles unobservable and
          // zero speaking transitions, with nothing in the logs saying so.
          w.__tinaTeamsHealthTimer = (globalThis as any).setInterval(() => {
            try {
              const h = w.__tinaTeamsSpeakers?.health?.();
              if (h) {
                w.logBot?.(
                  `[TeamsSpeakers] health found=${h.found} observable=${h.observable} `
                  + `named=${h.named} name-unresolved=${h.nameUnresolved} transitions=${h.transitions}`,
                );
              }
            } catch { /* observability must never break capture */ }
            try {
              const c = w.__tinaTeamsCaptions?.health?.();
              if (c) {
                w.logBot?.(
                  `[TeamsCaptions] health present=${c.present} wrapper=${c.wrapperSelector ?? 'none'} `
                  + `authors=${c.authors} texts=${c.texts} emitted=${c.emitted} unresolved=${c.unresolved} self=${c.self}`,
                );
              }
            } catch { /* observability must never break capture */ }
          }, 30_000);
        }
        // Teams live captions — a SECOND, independent attribution source, read only when the
        // meeting already has captions on. We never switch them on: clicking meeting UI mid-join
        // is how joins break, and this iteration buys observation, not behaviour. Everything about
        // it is best-effort — an init throw is caught, logged ONCE, and the bot carries on exactly
        // as it does today. The one thing the first live meeting must answer is whether the 0.10
        // selectors still match, which is why captions-found / captions-absent are logged.
        if (w.TinaBrowserUtils?.createTeamsCaptions && !w.__tinaTeamsCaptions) {
          try {
            w.__tinaTeamsCaptions = w.TinaBrowserUtils.createTeamsCaptions({
              selfName: botName,
              log: (m: string) => w.logBot?.('[TeamsCaptions] ' + m),
              // DIAGNOSTIC ONLY: this crosses to the captured-signal tape + the log. It is NOT
              // wired to __tinaSpeakerHint — a caption that quietly became a hint would change
              // speaker attribution while claiming to observe it.
              onCaption: (c: { speaker: string; text: string; tMs: number; stable: boolean }) =>
                w.__tinaTeamsCaption?.(c.speaker, c.text, c.tMs, c.stable),
              onObservation: (o: Record<string, unknown>) => {
                w.logBot?.('[TeamsCaptions] observation ' + JSON.stringify(o));
                w.__tinaObservation?.('teams-captions', o, Date.now());
              },
            });
          } catch (e: any) {
            w.__tinaTeamsCaptions = null;
            w.logBot?.('[TeamsCaptions] init failed — continuing without captions: ' + String(e));
          }
        } else if (!w.TinaBrowserUtils?.createTeamsCaptions) {
          w.logBot?.('[TeamsCaptions] not in the browser bundle — continuing without captions');
        }
        if (w.TinaBrowserUtils?.createTeamsChat && !w.__tinaTeamsChat) {
          try {
            w.__tinaTeamsChat = w.TinaBrowserUtils.createTeamsChat({
              log: (m: string) => w.logBot?.('[TeamsChat] ' + m),
              onMessage: (m: { sender: string; text: string }) => w.__tinaChatMessage?.(m.sender, m.text),
            });
          } catch (e: any) {
            w.__tinaTeamsChat = null;
            w.logBot?.('[TeamsChat] init failed — continuing without chat: ' + String(e));
          }
        }
      }
      if (isJitsi) {
        // Jitsi contributes the WHO + chat signals the mixed audio can't carry:
        // dominant-speaker changes name the pyannote clusters ('dom-active' hints),
        // and chat messages cross to the Node side as transcript `chat` segments.
        if (w.TinaBrowserUtils?.createJitsiSpeakers && !w.__tinaJitsiSpeakers) {
          w.__tinaJitsiSpeakers = w.TinaBrowserUtils.createJitsiSpeakers({
            selfName: botName,
            log: (m: string) => w.logBot?.('[JitsiSpeakers] ' + m),
            onSpeaking: (name: string, _id: string, isEnd: boolean, tMs: number) =>
              w.__tinaSpeakerHint?.(name, tMs, isEnd),
          });
        }
        if (w.TinaBrowserUtils?.createJitsiChat && !w.__tinaJitsiChat) {
          w.__tinaJitsiChat = w.TinaBrowserUtils.createJitsiChat({
            log: (m: string) => w.logBot?.('[JitsiChat] ' + m),
            onMessage: (m: { sender: string; text: string }) => w.__tinaChatMessage?.(m.sender, m.text),
          });
        }
      }
      // (Zoom's watcher lives in the per-track branch above — it feeds the resolver, not the mix.)
      return;
    }
    // gmeet lane: per-channel capture + glow attribution (the SAME module the extension runs).
    if (w.TinaBrowserUtils?.createGmeetCapture && !w.__tinaGmeetCapture) {
      w.__tinaGmeetSpeakers = w.__tinaGmeetSpeakers
        ?? w.TinaBrowserUtils.createGmeetSpeakers?.({
          selfName: botName,
          log: (m: string) => w.logBot?.('[PerSpeaker] ' + m),
          onAvatars: (avatars: Record<string, string>) => {
            try { w.__tinaParticipantAvatars?.(avatars); } catch { /* best-effort */ }
          },
        });
      const attrStats = { glow: 0, linger: 0, sole: 0, unresolved: 0 };
      let lastUnresolvedDiagMs = 0;
      const reportGmeetDiag = (kind: string, channel?: number) => {
        try {
          const st = w.__tinaGmeetSpeakers?.getState?.();
          const tilesSummary = (st?.tiles ?? []).slice(0, 12).map((t: any) => ({
            id: String(t.id ?? '').slice(0, 16),
            name: t.name ?? null,
            self: !!t.self,
            speaking: !!t.speaking,
            presenting: !!t.presenting,
            effects: !!t.effects,
          }));
          const payload = {
            type: kind,
            ...(channel !== undefined ? { channel } : {}),
            tiles: tilesSummary,
            speakingNow: st?.speakingNow ?? [],
            knownClassHits: st?.selectorStats?.knownClassHits ?? {},
            stats: { ...attrStats },
          };
          w.logBot?.(`[PerSpeaker] gmeet-speakers ${kind} ${JSON.stringify(payload)}`);
          w.__tinaObservation?.('gmeet-speakers', payload, Date.now());
        } catch { /* diagnostics must never break capture */ }
      };
      if (!w.__tinaGmeetHealthTimer) {
        w.__tinaGmeetHealthTimer = (globalThis as any).setInterval(() => reportGmeetDiag('health'), 30_000);
      }
      w.__tinaGmeetCapture = w.TinaBrowserUtils.createGmeetCapture({
        includeSilence:true,
        bufferSize: captureBufferSize,
        log: (m: string) => w.logBot?.('[PerSpeaker] ' + m),
        onProbe: (probe: Record<string, unknown>) => w.__tinaObservation?.('gmeet-audio-probe', probe, Date.now()),
        onAudio:(index:number,pcm:Float32Array,timeline?:{captureMs:number;startSample:number})=>{
          let energy=0;for(const value of pcm)energy+=value*value;
          const audible=Math.sqrt(energy/pcm.length)>=.0001;
          const captureMs = timeline?.captureMs ?? Date.now();
          let glow: string | undefined;
          let participantId: string | null = null;
          if (audible) {
            // Compare glow linger on the DOM poll's wall clock (Date.now()), never on AudioContext
            // `captureMs` which drifts relative to wall time on PulseAudio/Docker (+0.96% observed).
            const resolved = w.__tinaGmeetSpeakers?.resolvedSpeaker?.(Date.now());
            if (resolved?.name) {
              glow = resolved.name;
              participantId = resolved.participantId ?? null;
              if (resolved.via === 'glow') attrStats.glow++;
              else if (resolved.via === 'linger') attrStats.linger++;
              else attrStats.sole++;
            } else if (!w.__tinaGmeetSpeakers?.resolvedSpeaker) {
              // Backward compatibility if an older TinaBrowserUtils bundle is loaded.
              const lit:string[] = w.__tinaGmeetSpeakers?.litNames?.() ?? [];
              glow = lit.length === 1 ? lit[0] : undefined;
              if (glow) {
                participantId = w.__tinaGmeetSpeakers?.participantForName?.(glow) ?? null;
                attrStats.glow++;
              }
            }
            if (!glow) {
              attrStats.unresolved++;
              const nowMs = Date.now();
              if (nowMs - lastUnresolvedDiagMs >= 30_000) {
                lastUnresolvedDiagMs = nowMs;
                reportGmeetDiag('audible-unresolved', index);
              }
            }
          }
          const wire = encodePcmWire(pcm);
          if (glow) {
            w.__tinaNamedAudioData(index, glow, wire, captureMs, participantId, timeline?.startSample);
          }
          else w.__tinaPerSpeakerAudioData(index, wire, captureMs, timeline?.startSample);
        },
      });
      await w.__tinaGmeetCapture.start();
      await w.__tinaRemoteAudioReady?.();
    }
  }, { isMixed: mixed, isPerTrack: perTrack, isJitsi: jitsi, isTeams: inv.platform === 'teams', isZoom: inv.platform === 'zoom', botName: inv.botName,
      captureBufferSize: (inv.platform === 'google_meet' || inv.platform === 'teams') && inv.voiceAgentEnabled ? 1024 : 4096,
      // How long the Teams lane waits for the server mix before capturing every track instead.
      // Live Teams web clients may emit UUID track ids without the legacy `mainAudio` prefix, so keep
      // the grace window short enough not to drop the opening 15s of speech.
      mainAudioGraceMs: Number(process.env.TINA_TEAMS_MAIN_AUDIO_GRACE_MS || 3000),
      // How long a PICKED mix may stay wholly silent before the lane abandons it for every track.
      mainAudioSilenceMs: Number(process.env.TINA_TEAMS_MAIN_AUDIO_SILENCE_MS || 20000),
      mainAudioEnergyRms: Number(process.env.TINA_TEAMS_MAIN_AUDIO_ENERGY_RMS || 0.006) }).catch((e) => {
    console.error(`[bot] capture bridge: page-side start failed: ${String(e)}`); // L4: surfaces only on the VM
  });

  // Captions are OFF by default now: the bot does not touch the meeting's UI to get a name source
  // it was measured not to need (see TEAMS_ENABLE_CAPTIONS). Opt back in with
  // TINA_TEAMS_ENABLE_CAPTIONS=1; the reader still consumes captions a meeting already has on.
  if (inv.platform === 'teams' && TEAMS_ENABLE_CAPTIONS) {
    void runTeamsCaptionEnable(page, undefined, undefined, undefined, onObservation)
      .catch(() => { /* the helper already swallows + observes */ });
  }

  // Stop fn: tear the page-side capture down on teardown (best-effort; the page may be closing).
  return async () => {
    if (countersTimer) clearInterval(countersTimer);
    activity?.unavailable();
    await evaluateMainWorld(page, () => {
      const w = (globalThis as any) as Record<string, any>;
      try { w.__tinaFlushLogBot?.(); } catch { /* flush trailing buffered console lines */ }
      try { w.__tinaGmeetCapture?.stop?.(); } catch { /* best-effort */ }
      try { if (w.__tinaTeamsHealthTimer) { (globalThis as any).clearInterval(w.__tinaTeamsHealthTimer); w.__tinaTeamsHealthTimer = null; } } catch { /* */ }
      try { w.__tinaTeamsSpeakers?.destroy?.(); w.__tinaTeamsSpeakers = null; } catch { /* best-effort */ }
      // destroy() flushes a caption still mid-refinement as stable:false — the meeting's last
      // words survive here or nowhere, which is why the flush lives in the stop path.
      try { w.__tinaTeamsCaptions?.destroy?.(); w.__tinaTeamsCaptions = null; } catch { /* best-effort */ }
      try { w.__tinaTeamsChat?.destroy?.(); w.__tinaTeamsChat = null; } catch { /* best-effort */ }
      // destroy() flushes a deactivation for every source still active, so the meeting's last turn
      // closes in the tape instead of dangling open — the caption reader's flush, for the same
      // reason: the tail survives here or nowhere.
      try { w.__tinaCsrcPoll?.destroy?.(); w.__tinaCsrcPoll = null; } catch { /* best-effort */ }
      try { w.__tinaJitsiSpeakers?.destroy?.(); w.__tinaJitsiSpeakers = null; } catch { /* best-effort */ }
      try { w.__tinaJitsiChat?.destroy?.(); w.__tinaJitsiChat = null; } catch { /* best-effort */ }
      try { w.__tinaZoomSpeakers?.destroy?.(); w.__tinaZoomSpeakers = null; } catch { /* best-effort */ }
      try { if (w.__tinaMixRescan) { (globalThis as any).clearInterval(w.__tinaMixRescan); w.__tinaMixRescan = null; } } catch { /* */ }
      try {
        if (w.__tinaTrackCaps) {
          for (const e of w.__tinaTrackCaps.values()) {
            try {
              if (e) e.disposed = true;
              if (e?.node) { if (e.node.port) e.node.port.onmessage = null; e.node.disconnect(); }
              if (e?.proc) { e.proc.disconnect(); e.proc.onaudioprocess = null; }
              e?.src?.disconnect();
            } catch { /* */ }
          }
          w.__tinaTrackCaps = null;
        }
      } catch { /* best-effort */ }
      try { w.__tinaTrackCtx?.close?.(); w.__tinaTrackCtx = null; } catch { /* best-effort */ }
      try {
        w.__tinaMixGen = (w.__tinaMixGen || 0) + 1;
        if (w.__tinaMixedCapture && typeof w.__tinaMixedCapture.stop === 'function') w.__tinaMixedCapture.stop();
        w.__tinaMixedCapture = null;
      } catch { /* best-effort */ }
      try {
        if (w.__tinaMixSources) {
          for (const srcNode of w.__tinaMixSources.values()) { try { srcNode?.disconnect?.(); } catch { /* */ } }
          w.__tinaMixSources.clear();
        }
      } catch { /* best-effort */ }
      try { w.__tinaMixCtx?.close?.(); } catch { /* best-effort */ }
      try { if (w.__tinaGmeetHealthTimer) { (globalThis as any).clearInterval(w.__tinaGmeetHealthTimer); w.__tinaGmeetHealthTimer = null; } } catch { /* */ }
      try { w.__tinaGmeetSpeakers?.destroy?.(); w.__tinaGmeetSpeakers = null; } catch { /* best-effort */ }
    }).catch(() => { /* page already gone */ });
  };
}

/**
 * The one cheap repair the deaf-capture guard may attempt (#1192): drop the mixed-lane capture so
 * the rescan already running every 2s re-creates it over the SAME mix. Nothing is torn down that
 * the rescan does not rebuild — the AudioContext, the destination and the connected sources all
 * stay — and a successful restart calls `__tinaRemoteAudioReady` again, which re-arms the silence
 * window from the moment the bot could hear again.
 *
 * Best-effort and side-effect-free where it does not apply: the gmeet lane has no rescan, and a
 * closing page just rejects the evaluate. Returns whether a restart was actually requested.
 */
export async function restartMixedCapture(page: Page): Promise<boolean> {
  return await evaluateMainWorld<boolean>(page, () => {
    const w = (globalThis as any) as Record<string, any>;
    if (!w.__tinaMixRescan) return false;   // not the mixed lane (or the bridge is already torn down)
    w.__tinaMixGen = (w.__tinaMixGen || 0) + 1;
    try {
      if (w.__tinaMixedCapture && typeof w.__tinaMixedCapture.stop === 'function') w.__tinaMixedCapture.stop();
    } catch { /* best-effort: the guard re-runs if this did not take */ }
    w.__tinaMixedCapture = null;            // the rescan re-creates it (and re-signals ready)
    w.logBot?.('[mixed] capture restart requested (deaf-capture guard)');
    return true;
  }).catch(() => false);
}

/**
 * Start the page-side recording tap → recording.v1 chunks → the BotRecordingSink.  // L4 (O6/VM).
 *
 * The MediaRecorder loop lives in @tina/record-chunker (bundled into window.TinaBrowserUtils, like
 * the capture bricks). It records the meeting's combined audio mix, base64-encodes each timeslice,
 * and hands it to `onChunk`. We bridge those chunks over the Playwright boundary to `recording.chunk`
 * using the SAME key the orchestrator closes with (`platform/native`); the sink uploads each chunk to
 * meeting-api the moment it arrives (#491/#412 — every finished part is durable before the meeting
 * ends), and the master is assembled server-side on read. The trailing empty is_final chunk (on
 * stop) is the COMPLETED signal. Started post-admission (on the live meeting page, where the
 * participant <audio> elements exist), exactly like the capture bridge.
 */
export async function startRecording(page: Page, inv: Invocation, recording: BotRecordingSink): Promise<() => Promise<void>> {
  const key = `${inv.platform}/${inv.nativeMeetingId ?? inv.connectionId ?? 'session'}`;
  // Recording part interval (ms): the MediaRecorder timeslice = the durable-upload granularity.
  // Env-overridable (TINA_RECORDING_TIMESLICE_MS) so a live multi-part run can shrink it to land
  // ≥2 parts in a short meeting (#509 A5); default 15000 (production parity). Each timeslice is a
  // chunk uploaded the moment it is produced (recording.ts sink), so a SIGKILL leaves every
  // finished part durable (#412). Invalid / non-positive values fall back to the default.
  const timesliceMs = ((): number => {
    const raw = process.env.TINA_RECORDING_TIMESLICE_MS;
    const n = raw ? parseInt(raw, 10) : NaN;
    return Number.isFinite(n) && n > 0 ? n : 15000;
  })();
  await page.exposeFunction('__tinaRecordingStarted', (epochMs: number) => recording.started?.(epochMs))
    .catch((e: Error) => { if (!String(e.message).includes('already registered')) throw e; });
  // Node-side: decode one base64 recording.v1 chunk → the per-chunk upload sink. mimeType→format.
  await page.exposeFunction('__tinaRecordingChunk', (base64: string, chunkSeq: number, isFinal: boolean, mimeType: string): void => {
    const bytes = base64 ? new Uint8Array(Buffer.from(base64, 'base64')) : new Uint8Array(0);
    const format: RecordingMasterFormat = /wav/i.test(mimeType) ? 'wav' : 'webm';
    recording.chunk(key, chunkSeq, isFinal, format, bytes);
  }).catch((e: Error) => { if (!String(e.message).includes('already registered')) throw e; });

  // Page-side: start the generic recording tap (finds + combines the page audio elements).
  await evaluateMainWorld(page, async (timesliceMs) => {
    const w = (globalThis as any) as Record<string, any>;
    if (w.TinaBrowserUtils?.createRecordingTap && !w.__tinaRecordingTap) {
      w.__tinaRecordingTap = w.TinaBrowserUtils.createRecordingTap({
        timesliceMs,
        onStarted: () => { void w.__tinaRecordingStarted?.(Date.now()); },
        onChunk: async (c: { base64: string; chunkSeq: number; isFinal: boolean; mimeType: string }) => {
          try { await w.__tinaRecordingChunk(c.base64, c.chunkSeq, c.isFinal, c.mimeType); return true; }
          catch { return false; }
        },
      });
      await w.__tinaRecordingTap.start();
    }
  }, timesliceMs).catch((e) => { console.error(`[bot] recording bridge: page-side start failed: ${String(e)}`); });

  // Stop fn: stop the recorder so it flushes the final (isFinal) chunk → master assembly.
  return async () => {
    await evaluateMainWorld(page, async () => {
      const w = (globalThis as any) as Record<string, any>;
      try { await w.__tinaRecordingTap?.stop?.(); } catch { /* best-effort */ }
    }).catch(() => { /* page already gone */ });
  };
}

/**
 * The SPEAK path — inject TTS audio into the bot's mic.  // L4 (O6/VM): live-validated.
 *
 * Production (services/tina-bot/core/src/index.ts:595, 1039–1059 + services/tts-playback.ts)
 * does this at the OS level, not via a page fake-mic: a PulseAudio chain `tts_sink → virtual_mic`
 * is what Chromium captures as its microphone. The bot (a) unmutes the meeting-UI mic button
 * (page.evaluate clicks the platform's mic control), (b) writes synthesized PCM to the tts_sink
 * device (paplay) which feeds virtual_mic, then (c) re-mutes after a short tail.
 *
 * This bot package does not own the PulseAudio/TTS process plumbing (that is the container
 * entrypoint + a TTS service, outside the bot's import surface), so here we wire only the
 * BROWSER half it CAN drive — the meeting-UI mic toggle — and leave a clearly-marked seam for
 * the OS-level audio injection the VM image provides. Speaking is gated on inv.voiceAgentEnabled.
 */
export interface SpeakController {
  prepare?(text: string, voice?: string, timeoutMs?: number): PreparedSpeech;
  /** Begin speaking `text` (TTS synthesized + injected via the VM's PulseAudio chain). */
  speak(text: string, voice?: string, onStarted?: (timing?: Readonly<SpeechTiming>) => void, timeoutMs?: number, keepOpen?: KeepOpenOption): Promise<PlaybackOutcome | void>;
  /** Stop any in-flight speech (barge-in). */
  stop(): Promise<void>;
}

export function createSpeakController(
  page: Page,
  inv: Invocation,
  createTts: (log: (message: string) => void) => TtsPlayback = (log) => createTtsPlayback(log, { meetingId: inv.meeting_id }),
): SpeakController {
  const enabled = !!inv.voiceAgentEnabled;
  const platform = inv.platform;
  const tts = createTts((m) => console.log(`[bot] ${m}`));   // OS-level TTS→tts_sink half

  let micQueue: Promise<void> = Promise.resolve();
  let speechGeneration = 0;
  let micUncertain = false;
  let micTouched = false;
  let micOpen = false;
  let micPendingOpenCount = 0;
  const setMic = async (on: boolean): Promise<boolean> => {
    const generation = speechGeneration;
    if (on) micPendingOpenCount += 1;
    const operation = micQueue.then(async () => {
      try {
        if (on && (micUncertain || generation !== speechGeneration)) return false;
        if (on && micOpen) return true;
        const nextState = await page.evaluate(setMeetingMicrophone, { desiredOn: on, platform }).catch(() => undefined);
        const verified = typeof nextState === 'boolean' && nextState === on;
        if (!verified) console.error(`[bot] speak: microphone state could not be changed (${platform})`);
        if (on && verified) micOpen = true;
        if (!on) {
          micOpen = false;
          micUncertain = !verified;
        }
        return verified;
      } finally {
        if (on) micPendingOpenCount = Math.max(0, micPendingOpenCount - 1);
      }
    });
    // Keep the actual UI queue serialized: a timed-out evaluate can still click later.
    micQueue = operation.then(() => {}, () => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([operation, new Promise<boolean>(resolve => {
        timer = setTimeout(() => {
          micUncertain = true;
          try { tts.stop(); } catch { /* Keep the UI deadline bounded even if the local player failed. */ }
          console.error('[bot] speak: microphone control timed out'); resolve(false);
        }, 5000);
      })]);
    } finally { clearTimeout(timer); }
  };

  const withMicTiming = (
    timing: Readonly<SpeechTiming> | undefined,
    micTiming: { micUnmuteStartedAtMs: number; micUnmutedAtMs: number },
  ): Readonly<SpeechTiming> => ({
    requestedAtMs: timing?.requestedAtMs ?? micTiming.micUnmuteStartedAtMs,
    ...timing,
    ...micTiming,
  });

  const play = async (
    run: (micTiming: { micUnmuteStartedAtMs: number; micUnmutedAtMs: number }) => Promise<PlaybackOutcome | void>,
    ready?: Promise<boolean>,
    keepOpen: KeepOpenOption = false,
    assignedGeneration?: number,
  ): Promise<PlaybackOutcome> => {
      if (!enabled) { console.error('[bot] speak ignored: voiceAgentEnabled is false'); return 'failed'; }
      const generation = assignedGeneration ?? ++speechGeneration;
      const shouldKeepOpen = typeof keepOpen === 'function' ? keepOpen : () => !!keepOpen;
      if (ready) {
        const buffered = await ready;
        if (generation !== speechGeneration) return 'stopped';
        if (!buffered) {
          let muted = true;
          if (micOpen || micPendingOpenCount > 0 || micUncertain) {
            muted = await setMic(false);
          }
          const now = Date.now();
          const outcome = await run({ micUnmuteStartedAtMs: now, micUnmutedAtMs: now }) ?? 'failed';
          return muted ? outcome : 'failed';
        }
      }
      micTouched = true; // Even a failed/timed-out unmute must retain the strict Stop mute check.
      let verified = micOpen && !micUncertain;
      const micUnmuteStartedAtMs = Date.now();
      let micUnmutedAtMs = micUnmuteStartedAtMs;
      if (!verified) {
        verified = await setMic(true);                   // (a) unmute the meeting-UI mic button
        micUnmutedAtMs = Date.now();
        console.log(`[bot] speak: mic_unmute ok=${verified} durationMs=${micUnmutedAtMs - micUnmuteStartedAtMs}`);
        if (generation !== speechGeneration) return 'stopped';
      } else {
        console.log('[bot] speak: mic_unmute skipped durationMs=0');
      }
      // (b) synthesize via the TTS service + stream PCM to tts_sink → virtual_mic (the bot's mic).
      let outcome: PlaybackOutcome = 'failed';
      try {
        if (!verified) return 'failed';
        outcome = await run({ micUnmuteStartedAtMs, micUnmutedAtMs }) ?? 'failed';
        return outcome;
      } catch (e) {
        console.error(`[bot] speak: tts failed: ${String(e)}`);
        return 'failed';
      } finally {
        if (generation === speechGeneration) {
          if (!(shouldKeepOpen() && outcome === 'completed')) {
            const muted = await setMic(false);
            if (!muted) return 'failed';
          }
        }
        // When preempted by a newer generation, leave physical `micOpen` intact so the
        // preempting generation inherits it (and closes it cleanly if its ready/playback fails).
      }
  };
  return {
    ...(enabled && tts.prepare ? { prepare(text: string, voice?: string, timeoutMs?: number): PreparedSpeech {
      const pending = tts.prepare!(text, voice, timeoutMs);
      return { ready: pending.ready, cancel: () => pending.cancel(),
        get timing() { return pending.timing; },
        get failedBeforePlayback() { return pending.failedBeforePlayback; },
        play: (onStarted, keepOpen) => play(
          micTiming => pending.play(t => onStarted?.(withMicTiming(t, micTiming)), keepOpen),
          pending.ready,
          keepOpen,
        ).finally(() => pending.cancel()) };
    } } : {}),
    async speak(text: string, voice?: string, onStarted?: (timing?: Readonly<SpeechTiming>) => void, timeoutMs?: number, keepOpen?: KeepOpenOption): Promise<PlaybackOutcome> {
      console.log(`[bot] speak request: ${text.length} characters`);
      if (tts.prepare && enabled) {
        const generation = ++speechGeneration;
        await tts.stop();
        if (generation !== speechGeneration) return 'stopped';
        const pending = tts.prepare(text, voice, timeoutMs);
        return play(
          micTiming => pending.play(t => onStarted?.(withMicTiming(t, micTiming)), keepOpen),
          pending.ready,
          keepOpen,
          generation,
        ).finally(() => pending.cancel());
      }
      return play(
        micTiming => tts.speak(text, voice, t => onStarted?.(withMicTiming(t, micTiming)), timeoutMs, keepOpen),
        undefined,
        keepOpen,
      );
    },
    async stop(): Promise<void> {
      if (!enabled) return;
      speechGeneration++;
      await tts.stop();                                       // barge-in: kill playback + re-mute tts_sink
      if (!micTouched) return; // A pre-admission failure has no meeting microphone to manipulate.
      if (!await setMic(false)) throw new Error('Meeting microphone mute could not be verified');
      console.log('[bot] speak_stop');
    },
  };
}
