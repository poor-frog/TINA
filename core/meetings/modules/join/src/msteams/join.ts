import { Page } from "playwright";
import { log, callJoiningCallback } from "../_host";
import { BotConfig } from "../_host";
import {
  teamsContinueButtonSelectors,
  teamsContinueWithoutMediaSelectors,
  teamsJoinButtonSelectors,
  teamsCameraButtonSelectors,
  teamsVideoOptionsButtonSelectors,
  teamsNameInputSelectors,
  teamsComputerAudioRadioSelectors,
  teamsDontUseAudioRadioSelectors,
  teamsSpeakerEnableSelectors,
  teamsSpeakerDisableSelectors
} from "./selectors";
import { dismissTeamsAvConfirmModal, isTeamsAvConfirmModalVisible } from "./modals";
import {
  authRedirectError,
  classifyNonMeetingUrl,
  isMicrosoftLoginUrl,
  meetingOriginHost,
  redactUrl,
} from "./auth-redirect";

// NOTE vs the monolith: the WebRTC remote-audio hook and the voice-agent
// virtual-camera flow are RECORDING/HOST concerns and stay outside this brick.
// An embedder that records installs its own page.addInitScript BEFORE calling
// joinMicrosoftTeams — the join layer only enters and observes.

async function warmUpTeamsMediaDevices(page: Page): Promise<boolean> {
  try {
    const result = await page.evaluate(async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          return { audioOk: false, detail: "getUserMedia unavailable" };
        }
        let audioOk = false;
        let audioDetail = "";
        try {
          // Warm up audio independently: headless bots run without a real camera and always turn
          // camera off in Step 3, so video acquisition failure must never strip microphone access.
          const audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const audioTracks = audioStream.getTracks();
          audioOk = audioTracks.length > 0;
          audioTracks.forEach((track) => track.stop());
          audioDetail = `audio=${audioTracks.length}`;
        } catch (err: any) {
          audioDetail = `audio_err=${err?.message || err}`;
        }
        let videoDetail = "video=skipped";
        try {
          const videoStream = await navigator.mediaDevices.getUserMedia({ video: true });
          const videoTracks = videoStream.getTracks();
          videoTracks.forEach((track) => track.stop());
          videoDetail = `video=${videoTracks.length}`;
        } catch (err: any) {
          videoDetail = `video_err=${err?.message || err}`;
        }
        return {
          audioOk,
          detail: `media warm-up (${audioDetail}, ${videoDetail})`,
        };
      } catch (err: any) {
        return { audioOk: false, detail: `media warm-up failed: ${err?.message || err}` };
      }
    });
    log(`[Teams Join] ${result.detail}`);
    return !!result.audioOk;
  } catch (err: any) {
    log(`[Teams Join] Media warm-up evaluate failed: ${err?.message || err}`);
    return false;
  }
}

/**
 * Idempotently ensure the Teams microphone toggle is muted without using blind stateless
 * keyboard shortcuts (`Ctrl+Shift+M`), which would unmute a default-muted pre-join or no-op
 * in the lobby and leave the bot hot-mic after admission.
 */
export async function ensureTeamsMicMuted(
  page: Page,
  phase: "pre-join" | "post-admission",
): Promise<"already-muted" | "muted" | "not-found" | "unverified"> {
  try {
    const outcome = await page.evaluate(async () => {
      const rootDoc = (globalThis as any).document;
      if (!rootDoc || (typeof rootDoc.querySelectorAll !== "function" && typeof rootDoc.querySelector !== "function")) {
        return "not-found" as const;
      }
      const collectDocs = (): any[] => {
        const docs: any[] = [rootDoc];
        try {
          const frames = Array.from(rootDoc.querySelectorAll?.("iframe") ?? []);
          for (const frame of frames as any[]) {
            try {
              if (frame?.contentDocument && !docs.includes(frame.contentDocument)) {
                docs.push(frame.contentDocument);
              }
            } catch {
              // Cross-origin iframes throw SecurityError; skip cleanly.
            }
          }
        } catch { /* minimal mock document */ }
        return docs;
      };
      const wakeToolbar = (): void => {
        try {
          const MouseEventCtor = (globalThis as any).MouseEvent;
          if (typeof MouseEventCtor !== "function") return;
          for (const d of collectDocs()) {
            const target = d?.body ?? d?.documentElement;
            if (typeof target?.dispatchEvent === "function") {
              target.dispatchEvent(new MouseEventCtor("mousemove", { bubbles: true, clientX: 320, clientY: 320 }));
            }
          }
        } catch { /* best-effort toolbar wake */ }
      };
      const isHidden = (el: any): boolean => {
        if (!el) return true;
        if (el.hidden === true || el.getAttribute?.("aria-hidden") === "true") return true;
        if (el.style?.display === "none" || el.style?.visibility === "hidden") return true;
        if (typeof el.getBoundingClientRect === "function") {
          const r = el.getBoundingClientRect();
          if (r && r.width === 0 && r.height === 0) return true;
        }
        return false;
      };
      const isRemoteMuteLabel = (raw: string): boolean => {
        const cleaned = raw.replace(/\s*\([^)]*\)/g, "").replace(/\s+/g, " ").trim();
        if (!/^(?:mute|unmute|tắt tiếng|bật tiếng|bỏ tắt tiếng)\s+\S+/i.test(cleaned)) return false;
        return !/(?:^|\s)(?:mic|micro|microphone|my|micrô|của tôi)(?=$|[\s.,:;!?-])/i.test(cleaned);
      };
      const readOnState = (el: any): boolean | undefined => {
        if (!el) return undefined;
        const rawLabels = [el.getAttribute?.("aria-label") ?? "", el.getAttribute?.("title") ?? ""]
          .map((s: string) => s.trim())
          .filter(Boolean);
        const label = rawLabels.join(" ").toLowerCase();
        if (/problem|show more info|settings|device|audio options|more options|sự cố|cài đặt|thiết bị|tùy chọn/.test(label)) {
          return undefined;
        }
        if (/everyone|all participants|participant|attendee|speaker|audio\b|người dự|người tham gia|tất cả mọi người|\bloa\b|âm thanh/.test(label)) {
          return undefined;
        }
        if (rawLabels.some(isRemoteMuteLabel)) return undefined;
        const dataMuted = el.getAttribute?.("data-is-muted");
        if (dataMuted === "true" || dataMuted === "false") return dataMuted === "false";
        if (/\bunmute\b|turn on.*(?:microphone|\bmic\b|micrô)|enable (?:microphone|\bmic\b)|bỏ tắt tiếng|bật tiếng|bật mic|mở tiếng|mở mic/.test(label)) {
          return false;
        }
        if (!/\btoggle\b/.test(label) && /\bmute\b|turn off.*(?:microphone|\bmic\b|micrô)|disable (?:microphone|\bmic\b)|tắt tiếng|tắt mic/.test(label)) {
          return true;
        }
        const role = (el.getAttribute?.("role") ?? "").toLowerCase();
        const checked = el.getAttribute?.("aria-checked");
        if ((role === "switch" || role === "checkbox") && (checked === "true" || checked === "false")) {
          if (/microphone|\bmic\b|micrô/.test(label)) return checked === "true";
        }
        const isNativeCheckbox = (el.tagName ?? "").toLowerCase() === "input"
          && ((el.type ?? el.getAttribute?.("type") ?? "").toLowerCase() === "checkbox");
        if (isNativeCheckbox && typeof el.checked === "boolean") {
          const tid = (el.getAttribute?.("data-tid") ?? "").toLowerCase();
          if (/microphone|\bmic\b|micrô/.test(label) || tid.includes("mic")) return el.checked;
        }
        return undefined;
      };
      const queryMatches = (d: any, sel: string): any[] => {
        const list = Array.from(d?.querySelectorAll?.(sel) ?? []);
        if (list.length > 0) return list;
        const single = d?.querySelector?.(sel);
        return single ? [single] : [];
      };
      const findMicControl = (allowHidden = false): any => {
        const docs = collectDocs();
        const directSelectors = [
          "#microphone-button",
          '[data-tid="toggle-mute"]',
          '[data-tid="microphone-button"]',
          '[data-tid="prejoin-audio-mic-toggle"]',
          'button[id*="microphone-button"]',
          '[role="switch"][aria-label*="microphone" i]',
          '[role="switch"][aria-label*="mic" i]',
          '[role="checkbox"][aria-label*="microphone" i]',
          '[role="checkbox"][aria-label*="mic" i]',
          'input[type="checkbox"][data-tid*="mic" i]',
          'input[type="checkbox"][aria-label*="mic" i]',
        ];
        let firstHiddenDirect: any;
        for (const sel of directSelectors) {
          const matches: any[] = [];
          for (const d of docs) matches.push(...queryMatches(d, sel));
          const visible = matches.find((el: any) => !isHidden(el) && readOnState(el) !== undefined);
          if (visible) return visible;
          if (!firstHiddenDirect) {
            firstHiddenDirect = matches.find((el: any) => readOnState(el) !== undefined);
          }
        }
        const fallback: any[] = [];
        const seen = new Set<any>();
        for (const d of docs) {
          for (const el of queryMatches(d, '[role="button"],button,[role="switch"],[role="checkbox"],input[type="checkbox"]')) {
            if (seen.has(el)) continue;
            seen.add(el);
            const labels = [el.getAttribute?.("aria-label") ?? "", el.getAttribute?.("title") ?? ""]
              .map((s: string) => s.trim())
              .filter(Boolean);
            const tid = (el.getAttribute?.("data-tid") ?? "").toLowerCase();
            const combined = labels.join(" ");
            if (!labels.length && !tid.includes("mic")) continue;
            if (labels.length && !/microphone|\bmic\b|micrô|mute|unmute|tắt tiếng|bật tiếng|bỏ tắt tiếng/i.test(combined) && !tid.includes("mic")) {
              continue;
            }
            if (labels.some(isRemoteMuteLabel)) continue;
            if (readOnState(el) !== undefined) fallback.push(el);
          }
        }
        const visibleFallback = fallback.filter((el) => !isHidden(el));
        if (visibleFallback.length) {
          return visibleFallback.find((el: any) => el.closest?.('[role="toolbar"],[data-tid*="calling-toolbar"],[id*="toolbar"]'))
            ?? visibleFallback[0];
        }
        if (!allowHidden) return undefined;
        return firstHiddenDirect
          ?? fallback.find((el: any) => el.closest?.('[role="toolbar"],[data-tid*="calling-toolbar"],[id*="toolbar"]'))
          ?? fallback[0];
      };
      let control = findMicControl(false);
      for (let attempt = 0; !control && attempt < 10; attempt++) {
        if (attempt === 0 || attempt === 4) wakeToolbar();
        await new Promise((resolve) => setTimeout(resolve, 50));
        control = findMicControl(false);
      }
      if (!control) control = findMicControl(true);
      if (!control) return "not-found" as const;
      const state = readOnState(control);
      if (state === false) return "already-muted" as const;
      if (state !== true || control.disabled || control.getAttribute?.("aria-disabled") === "true") {
        return "unverified" as const;
      }
      control.click();
      for (let attempt = 0; attempt < 20; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (readOnState(findMicControl(false) ?? findMicControl(true)) === false) return "muted" as const;
      }
      return "unverified" as const;
    });
    if (outcome === "already-muted") {
      log(`✅ Teams mic already muted (${phase})`);
    } else if (outcome === "muted") {
      log(`✅ Teams mic muted idempotently (${phase})`);
    } else {
      log(`ℹ️ Teams mic mute status (${phase}): ${outcome}`);
    }
    return outcome;
  } catch (err: any) {
    log(`ℹ️ Could not verify/mute Teams mic (${phase}): ${err?.message || err}`);
    return "unverified";
  }
}

/**
 * Wait for the anonymous pre-join screen.
 *
 * The loop watches the URL as well as the DOM: Teams can bounce the meetup-join to the Microsoft
 * sign-in host at any point (it is a client-side navigation, so it happens mid-wait as readily as
 * before the first tick). A sign-in page is terminal on sight — waiting out the timeout there
 * buys nothing but a misleading "pre-join readiness" verdict on a page that has no pre-join.
 *
 * `requestedHost` is the host of the meeting link we were asked to open. A readiness timeout is
 * terminal when the page ended up on neither that host nor a Teams host — there is no pre-join to
 * be slow. Timing out ON one of those hosts stays advisory: a genuinely slow Teams pre-join is a
 * thing, and the later steps still get their chance at it.
 */
export async function waitForTeamsPreJoinReadiness(
  page: Page,
  timeoutMs: number,
  requestedHost: string | null,
  voiceAgentEnabled = false,
): Promise<boolean> {
  const start = Date.now();
  let mediaWarmupAttempted = false;
  let continueClickAttempts = 0;
  let continueWithoutMediaClickAttempts = 0;

  while (Date.now() - start < timeoutMs) {
    if (isMicrosoftLoginUrl(page.url())) throw authRedirectError(page.url());

    // Check the browser permission gate FIRST and warm up audio before considering
    // "Continue without audio or video", so voice-enabled bots retain mic access whenever
    // Chromium's audio device is usable.
    const permissionGateVisible = await page
      .locator('text=/Select Allow to let Microsoft Teams use your mic and camera/i')
      .first()
      .isVisible()
      .catch(() => false);
    if (permissionGateVisible && !mediaWarmupAttempted) {
      mediaWarmupAttempted = true;
      log("ℹ️ Teams permission gate detected on light-meetings page; running audio-first media warm-up...");
      await warmUpTeamsMediaDevices(page);
      await page.waitForTimeout(500);
      continue;
    }

    // v0.10.5 — "Continue without audio or video" confirmation modal.
    // MUST run BEFORE the joinNowVisible check: Teams renders this modal OVER the pre-join
    // screen while "Join now" remains in the DOM behind it, and Playwright's .isVisible()
    // ignores modal z-index occlusion. Returning ready while occluded stalls Steps 3-6 for 30s.
    const continueWithoutMediaSelector = teamsContinueWithoutMediaSelectors.join(", ");
    const continueWithoutMediaVisible = await page
      .locator(continueWithoutMediaSelector)
      .first()
      .isVisible()
      .catch(() => false);
    if (continueWithoutMediaVisible) {
      if (!mediaWarmupAttempted) {
        mediaWarmupAttempted = true;
        log('ℹ️ "Continue without audio or video" modal detected; trying audio-first warm-up before dismissing...');
        const audioOk = await warmUpTeamsMediaDevices(page);
        if (audioOk) {
          await page.waitForTimeout(500);
          continue;
        }
      }
      if (continueWithoutMediaClickAttempts < 3) {
        continueWithoutMediaClickAttempts += 1;
        log(
          `${voiceAgentEnabled ? "⚠️" : "ℹ️"} "Continue without audio or video" modal still blocking pre-join` +
          `${voiceAgentEnabled ? " (voice enabled — bot mic may be unavailable)" : ""}, clicking through ` +
          `(attempt ${continueWithoutMediaClickAttempts})...`,
        );
        try {
          await page.locator(continueWithoutMediaSelector).first().click({ timeout: 5000 });
          log('✅ Dismissed "Continue without audio or video" modal');
        } catch (err: any) {
          log(`ℹ️ Could not click "Continue without audio or video": ${err?.message || err}`);
        }
        await page.waitForTimeout(500);
        continue;
      }
    }

    const joinNowVisible = await page.locator('button:has-text("Join now"), [aria-label*="Join now"]').first().isVisible().catch(() => false);
    const cancelVisible = await page.locator('button:has-text("Cancel"), [aria-label*="Cancel"]').first().isVisible().catch(() => false);
    const nameInputVisible = await page.locator(teamsNameInputSelectors.join(", ")).first().isVisible().catch(() => false);
    const cameraControlVisible = await page
      .locator([
        'button[aria-label="Turn on video"]',
        'button[aria-label="Turn off video"]',
        'button[aria-label="Turn on camera"]',
        'button[aria-label="Turn off camera"]',
        'button[aria-label="Turn camera on"]',
        'button[aria-label="Turn camera off"]',
        ...teamsVideoOptionsButtonSelectors
      ].join(", "))
      .first()
      .isVisible()
      .catch(() => false);
    const computerAudioVisible = await page.locator(teamsComputerAudioRadioSelectors.join(", ")).first().isVisible().catch(() => false);

    if (joinNowVisible || (cancelVisible && (nameInputVisible || cameraControlVisible || computerAudioVisible))) {
      log("✅ Teams pre-join controls are ready");
      return true;
    }

    const continueVisible = await page.locator(teamsContinueButtonSelectors[0]).first().isVisible().catch(() => false);
    if (continueVisible && continueClickAttempts < 2) {
      continueClickAttempts += 1;
      log(`ℹ️ Continue button still visible, clicking again (attempt ${continueClickAttempts})...`);
      try {
        await page.locator(teamsContinueButtonSelectors[0]).first().click();
      } catch {}
      await page.waitForTimeout(500);
      continue;
    }

    await page.waitForTimeout(300);
  }

  const finalUrl = page.url();
  const offMeeting = classifyNonMeetingUrl(finalUrl, requestedHost);
  if (offMeeting) throw offMeeting;
  log(`⚠️ Timed out waiting for Teams pre-join readiness after ${timeoutMs}ms (url=${redactUrl(finalUrl)})`);
  return false;
}

export async function joinMicrosoftTeams(
  page: Page,
  meetingUrl: string,
  botName: string,
  botConfig: BotConfig
): Promise<void> {
  // Step 1: Navigate to Teams meeting.
  // Logged REDACTED (origin + path): a Teams short link carries the meeting passcode in its
  // `?p=` query, and bot logs are read by humans and shipped off-box. Same rule the redirect
  // errors already follow — the query is dropped whole rather than filtered key by key.
  log(`Step 1: Navigating to Teams meeting: ${redactUrl(meetingUrl)}`);
  await page.goto(meetingUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(500);

  // Fix 2: Propagate JOINING callback failure — bot must NOT proceed if server rejected
  await callJoiningCallback(botConfig);
  log("Joining callback sent successfully");

  // Step 1b: the navigation landed somewhere. If that somewhere is the Microsoft sign-in host,
  // stop here — every step below hunts for pre-join controls that a sign-in page does not have,
  // and each one of them "succeeds" quietly by continuing.
  if (isMicrosoftLoginUrl(page.url())) throw authRedirectError(page.url());
  const requestedHost = meetingOriginHost(meetingUrl);

  log("Step 2: Looking for 'Continue on this browser' button...");
  try {
    const continueButton = page.locator(teamsContinueButtonSelectors[0]).first();
    await continueButton.waitFor({ timeout: 10000 });
    await continueButton.click();
    log("✅ Clicked 'Continue on this browser' button");
    // Brief wait before pre-join readiness loop takes over
    await page.waitForTimeout(500);
  } catch (error) {
    log("ℹ️ Continue button not found, continuing...");
  }

  log("Step 2.5: Waiting for Teams pre-join controls...");
  await waitForTeamsPreJoinReadiness(page, 45000, requestedHost, !!botConfig.voiceAgentEnabled);

  // NOTE: Steps 3-5 configure the pre-join screen BEFORE clicking "Join now".
  // The pre-join screen shows camera toggle, name input, and audio settings.
  // We must configure all of these before clicking "Join now" in Step 6.

  log("Step 3: Camera handling...");
  // Turn camera off to be unobtrusive
  try {
    const cameraButton = page.locator(teamsCameraButtonSelectors[0]);
    await cameraButton.waitFor({ timeout: 5000 });
    await cameraButton.click();
    log("✅ Camera turned off");
  } catch (error) {
    log("ℹ️ Camera button not found or already off");
  }

  log("Step 4: Trying to set display name...");
  try {
    const nameInput = page.locator(teamsNameInputSelectors.join(', ')).first();
    await nameInput.waitFor({ timeout: 5000 });
    await nameInput.fill(botName);
    log(`✅ Display name set to "${botName}"`);
  } catch (error) {
    log("ℹ️ Display name input not found, continuing...");
  }

  log("Step 5: Ensuring Computer audio is selected...");
  try {
    const computerAudioRadio = page.locator(teamsComputerAudioRadioSelectors.join(', ')).first();
    const dontUseAudioRadio = page.locator(teamsDontUseAudioRadioSelectors.join(', ')).first();
    const computerAudioVisible = await computerAudioRadio.isVisible().catch(() => false);

    if (computerAudioVisible) {
      const dontUseAudioChecked =
        (await dontUseAudioRadio.isVisible().catch(() => false)) &&
        (await dontUseAudioRadio.getAttribute('aria-checked')) === 'true';

      if (dontUseAudioChecked) {
        log("⚠️ 'Don't use audio' detected. Switching to Computer audio...");
        await computerAudioRadio.click({ timeout: 5000 });
        await page.waitForTimeout(200);
      } else {
        await computerAudioRadio.click({ timeout: 5000 });
        await page.waitForTimeout(200);
      }
      log("✅ Computer audio selected.");
    } else {
      log("ℹ️ Audio radios not visible. Attempting to force-enable speaker...");
    }

    const speakerOnButton = page.locator(teamsSpeakerEnableSelectors.join(', ')).first();
    const speakerOffButton = page.locator(teamsSpeakerDisableSelectors.join(', ')).first();

    const speakerOnVisible = await speakerOnButton.isVisible().catch(() => false);
    const speakerOffVisible = await speakerOffButton.isVisible().catch(() => false);

    if (speakerOnVisible) {
      await speakerOnButton.click({ timeout: 5000 });
      await page.waitForTimeout(100);
      log("✅ Speaker enabled via toggle.");
    } else if (speakerOffVisible) {
      log("ℹ️ Speaker already enabled.");
    } else {
      log("ℹ️ Speaker controls not visible; continuing with defaults.");
    }

    await page.evaluate(() => {
      const audioEls = Array.from(document.querySelectorAll('audio'));
      audioEls.forEach((el: any) => {
        try {
          el.muted = false;
          el.autoplay = true;
          el.dataset.tinaTouched = 'true';
          if (typeof el.play === 'function') {
            el.play().catch(() => {});
          }
        } catch {}
      });
    });
  } catch (error: any) {
    log(`ℹ️ Could not enforce Computer audio: ${error.message}. Continuing...`);
  }

  log("Step 5b: Ensuring pre-join mic is muted...");
  await ensureTeamsMicMuted(page, "pre-join");

  log("Step 6: Clicking 'Join now' to enter the meeting...");
  try {
    // Use the more specific "Join now" selector first to avoid ambiguity
    const joinNowButton = page.locator('button:has-text("Join now")').first();
    const joinNowVisible = await joinNowButton.isVisible().catch(() => false);

    if (joinNowVisible) {
      await joinNowButton.click();
      log("✅ Clicked 'Join now' button");
    } else {
      // Fall back to generic join selectors
      const fallbackJoinButton = page.locator(teamsJoinButtonSelectors.join(', ')).first();
      await fallbackJoinButton.waitFor({ timeout: 10000 });
      await fallbackJoinButton.click();
      log("✅ Clicked join button (fallback selector)");
    }
    // Brief wait for Teams to start processing the join request
    await page.waitForTimeout(1000);
  } catch (error) {
    log("⚠️ Join button not found — bot may not be able to enter the meeting");
  }

  // Step 6c: Handle the post-"Join now" AV-confirmation modal (source issue #467).
  //
  // Teams' anonymous "light meeting" flow pops "Are you sure you don't want
  // audio or video?" AFTER the Join-now click (camera + mic are off). It blocks
  // the join until dismissed, and leaves the pre-join "Join now" button in the
  // DOM — which admission.ts then mistakes for a lobby and loops on forever.
  // Poll briefly: dismiss the modal, re-click "Join now", and stop once we've
  // reached the lobby or been admitted. See modals.ts for the full rationale.
  log("Step 6c: Handling post-join AV-confirmation modal (if shown)...");
  let admittedImmediately = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    const dismissed = await dismissTeamsAvConfirmModal(page);
    if (dismissed) {
      const joinAgain = page.locator('button:has-text("Join now")').first();
      if (await joinAgain.isVisible().catch(() => false)) {
        await joinAgain.click().catch(() => {});
        log("✅ Re-clicked 'Join now' after dismissing AV-confirmation modal");
      }
    }

    // Stop as soon as we've left pre-join: lobby reached or already admitted.
    const inLobby = await page
      .locator('text=/Someone will let you in shortly|Waiting for someone to let you in|Waiting to be admitted/i')
      .first()
      .isVisible()
      .catch(() => false);
    const admitted = await page
      .locator('button[id="hangup-button"], button[aria-label="Leave"], button[data-tid="hangup-main-btn"]')
      .first()
      .isVisible()
      .catch(() => false);
    const modalStillThere = await isTeamsAvConfirmModalVisible(page);
    if (inLobby || admitted || (!dismissed && !modalStillThere)) {
      if (inLobby) log("✅ Reached Teams lobby after Join now");
      if (admitted) {
        admittedImmediately = true;
        log("✅ Admitted to Teams meeting after Join now");
      }
      break;
    }
    await page.waitForTimeout(1000);
  }

  // Only inspect/mute the in-meeting toolbar when already admitted here; if in the lobby,
  // joinMeeting() runs ensureTeamsMicMuted(page, "post-admission") once admission completes.
  if (admittedImmediately) {
    log("Step 6b: Verifying mic is muted after immediate admission...");
    await ensureTeamsMicMuted(page, "post-admission");
  }

  log("Step 7: Checking current state...");
}
