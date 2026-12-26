/**
 * Regression guard for the Teams "Continue without audio or video" confirm
 * modal handling (source issue #467, @lucasantoro97).
 *
 * In the anonymous "light meeting" flow, Teams pops "Are you sure you don't
 * want audio or video?" AFTER the Join-now click. Undismissed it blocks the
 * join, and the pre-join "Join now" button it pins in the DOM is counted as a
 * waiting-room indicator by admission.ts — so the bot looped
 * "Still in Teams waiting room…" forever. modals.ts is the single dismiss
 * point, called post-Join-now (join.ts) and inside the admission wait loops.
 *
 * Fabricated-DOM test in the same style as googlemeet/admission.test.ts — no
 * browser, no live meeting.
 *
 * Run: npx tsx src/msteams/modals.test.ts
 */

import { dismissTeamsAvConfirmModal, isTeamsAvConfirmModalVisible } from './modals';
import { ensureTeamsMicMuted, waitForTeamsPreJoinReadiness } from './join';
import { resolvePlatform } from '../index';
import { teamsContinueWithoutMediaSelectors } from './selectors';

// modals.ts locates the modal via the JOINED selector list — mirror that key.
const MODAL_SELECTOR = teamsContinueWithoutMediaSelectors.join(', ');

/**
 * Minimal Playwright-Page stand-in. `visible` = the selectors that resolve
 * isVisible()===true; clicks on visible selectors are counted in `clicks`.
 */
function mockPage(visible: string[]): any {
  const clicks: string[] = [];
  return {
    clicks,
    locator: (sel: string) => ({
      first: () => ({
        isVisible: async () => visible.includes(sel),
        click: async () => { clicks.push(sel); },
      }),
    }),
    waitForTimeout: async () => {},
  };
}

let passed = 0, failed = 0;
function check(name: string, actual: boolean, expected: boolean) {
  if (actual === expected) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${expected}, got ${actual})`); failed++; }
}

(async () => {
  console.log('\n=== Teams AV-confirm modal handling (#467) ===');

  // 1. Modal on screen → detected.
  check(
    'modal visible → isTeamsAvConfirmModalVisible = true',
    await isTeamsAvConfirmModalVisible(mockPage([MODAL_SELECTOR])),
    true,
  );

  // 2. No modal → not detected.
  check(
    'no modal → isTeamsAvConfirmModalVisible = false',
    await isTeamsAvConfirmModalVisible(mockPage([])),
    false,
  );

  // 3. Modal on screen → dismissed (click issued, returns true).
  const pageWithModal = mockPage([MODAL_SELECTOR]);
  const dismissed = await dismissTeamsAvConfirmModal(pageWithModal);
  check('modal visible → dismissTeamsAvConfirmModal returns true', dismissed, true);
  check(
    'modal visible → dismiss click was issued on the modal button',
    pageWithModal.clicks.includes(MODAL_SELECTOR),
    true,
  );

  // 4. No modal → nothing clicked, returns false (safe to call in every loop
  //    iteration of the admission wait).
  const pageWithoutModal = mockPage([]);
  check('no modal → dismissTeamsAvConfirmModal returns false', await dismissTeamsAvConfirmModal(pageWithoutModal), false);
  check('no modal → no click issued', pageWithoutModal.clicks.length === 0, true);

  // 5. resolvePlatform recognizes teams.cloud.microsoft and gov.teams.microsoft.us
  check('resolvePlatform recognizes teams.cloud.microsoft', resolvePlatform('https://teams.cloud.microsoft/l/meetup-join/19:meeting_abc@thread.v2') === 'teams', true);
  check('resolvePlatform recognizes gov.teams.microsoft.us', resolvePlatform('https://gov.teams.microsoft.us/l/meetup-join/19:meeting_abc@thread.v2') === 'teams', true);

  // 6. ensureTeamsMicMuted is idempotent (never toggles an already-muted mic ON)
  {
    let on = false;
    let clicks = 0;
    const prevDoc = (globalThis as any).document;
    try {
      const btn = {
        disabled: false,
        getAttribute: (k: string) => (k === 'aria-label' ? (on ? 'Mute mic' : 'Unmute mic') : null),
        click() { clicks++; on = !on; },
      };
      (globalThis as any).document = { querySelectorAll: (s: string) => (s === '#microphone-button' ? [btn] : []) };
      const evalPage: any = { evaluate: async (fn: any) => fn() };
      check('already-muted Teams mic is untouched', (await ensureTeamsMicMuted(evalPage, 'pre-join')) === 'already-muted', true);
      check('already-muted click count = 0', clicks === 0 && !on, true);

      on = true;
      check('hot Teams mic is muted idempotently', (await ensureTeamsMicMuted(evalPage, 'post-admission')) === 'muted', true);
      check('hot Teams mic clicked once and verified muted', clicks === 1 && !on, true);
    } finally {
      (globalThis as any).document = prevDoc;
    }
  }

  // 7. waitForTeamsPreJoinReadiness must handle "Continue without audio or video" modal
  //    BEFORE returning ready when "Join now" is also visible behind the modal.
  {
    const JOIN_NOW_SEL = 'button:has-text("Join now"), [aria-label*="Join now"]';
    const visible = new Set<string>([JOIN_NOW_SEL, MODAL_SELECTOR]);
    const clicks: string[] = [];
    let warmups = 0;
    const occludedPage: any = {
      url: () => 'https://teams.microsoft.com/meet/397421056486982',
      evaluate: async () => {
        warmups += 1;
        return { audioOk: false, detail: 'audio_err=NotAllowedError' };
      },
      locator: (sel: string) => ({
        first: () => ({
          isVisible: async () => visible.has(sel),
          click: async () => {
            clicks.push(sel);
            if (sel === MODAL_SELECTOR) visible.delete(MODAL_SELECTOR);
          },
        }),
      }),
      waitForTimeout: async () => {},
    };
    const ready = await waitForTeamsPreJoinReadiness(occludedPage, 5000, 'teams.microsoft.com', true);
    check('occluded pre-join returns ready only after dismissing modal', ready, true);
    check('occluded pre-join ran audio warm-up before clicking modal', warmups === 1, true);
    check('occluded pre-join clicked Continue without audio or video modal', clicks.includes(MODAL_SELECTOR), true);
    check('occluded pre-join modal was removed before returning ready', !visible.has(MODAL_SELECTOR), true);
  }

  console.log(`\n=== summary: ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
})();
