import { muteGoogleLobbyMedia, type LobbyClickOptions } from "./join";
import { HumanizedTargetOccludedError } from "./humanized";
import { googleLobbyOverlayDismissSelectors } from "./selectors";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean): void {
  if (ok) {
    passed++;
    console.log(`PASS ${name}`);
  } else {
    failed++;
    console.error(`FAIL ${name}`);
  }
}

interface FakeElState {
  visible: boolean;
  muted?: boolean;
  disabled?: boolean;
}

function makeLobbyFixture(initial: {
  overlayVisible?: boolean;
  lateOverlayOnFirstMic?: boolean;
  persistentOcclusion?: boolean;
  mic?: FakeElState;
  cam?: FakeElState;
  turnOnMicVisible?: boolean;
}) {
  let overlayVisible = initial.overlayVisible ?? false;
  let lateOverlayPending = initial.lateOverlayOnFirstMic ?? false;
  const persistentOcclusion = initial.persistentOcclusion ?? false;
  const mic: FakeElState = { visible: true, muted: false, disabled: false, ...initial.mic };
  const cam: FakeElState = { visible: true, muted: false, disabled: false, ...initial.cam };
  const turnOnMicVisible = initial.turnOnMicVisible ?? false;

  const clicks: Array<{ label: string; opts?: LobbyClickOptions }> = [];

  const makeHandle = (state: { muted?: boolean; disabled?: boolean }) => ({
    async evaluate(fn: (el: any) => unknown) {
      const fakeEl = {
        disabled: Boolean(state.disabled),
        getAttribute(name: string) {
          if (name === "aria-disabled") return state.disabled ? "true" : null;
          if (name === "data-is-muted") return state.muted ? "true" : "false";
          return null;
        },
      };
      return fn(fakeEl);
    },
    async dispose() { /* no-op */ },
  });

  const page: any = {
    locator(selector: string) {
      return {
        first() {
          return {
            async isVisible() {
              if (selector === googleLobbyOverlayDismissSelectors[0]) return overlayVisible;
              if (selector === 'button[aria-label*="Turn off microphone"]') return mic.visible;
              if (selector === 'button[aria-label*="Turn off camera"]') return cam.visible;
              if (selector === 'button[aria-label*="Turn on microphone"]') return turnOnMicVisible;
              return false;
            },
            async elementHandle() {
              if (selector === googleLobbyOverlayDismissSelectors[0]) return makeHandle({});
              if (selector === 'button[aria-label*="Turn off microphone"]') return makeHandle(mic);
              if (selector === 'button[aria-label*="Turn off camera"]') return makeHandle(cam);
              return makeHandle({});
            },
          };
        },
      };
    },
    async waitForTimeout() { /* no-op */ },
  };

  const click = async (_handle: any, label: string, opts?: LobbyClickOptions) => {
    clicks.push({ label, opts });
    if (label === "lobby_overlay_dismiss") {
      overlayVisible = false;
      return;
    }
    if (label === "microphone") {
      if (lateOverlayPending) {
        lateOverlayPending = false;
        overlayVisible = true;
        throw new HumanizedTargetOccludedError(
          "humanized: click target verification FAILED — occluded",
          'DIV inside dialog[aria-label="Receive desktop notifications from Meet"]',
        );
      }
      if (overlayVisible || persistentOcclusion) {
        throw new HumanizedTargetOccludedError("humanized: click target verification FAILED — occluded", "DIV");
      }
      mic.muted = true;
      return;
    }
    if (label === "camera") {
      if (overlayVisible || persistentOcclusion) {
        throw new HumanizedTargetOccludedError("humanized: click target verification FAILED — occluded", "DIV");
      }
      cam.muted = true;
    }
  };

  return { page, click, clicks, mic, cam };
}

(async () => {
  // 1. Pre-existing notification dialog is dismissed BEFORE clicking mic & camera.
  {
    const f = makeLobbyFixture({ overlayVisible: true });
    const res = await muteGoogleLobbyMedia(f.page, f.click, { toggleTimeoutMs: 50 });
    check(
      "dismisses notification promo first then mutes mic and camera",
      res.overlaysDismissed === 1
        && res.micMuted
        && res.cameraOff
        && f.clicks.map((c) => c.label).join(",") === "lobby_overlay_dismiss,microphone,camera",
    );
    check(
      "all optional lobby clicks disable synthetic fallback",
      f.clicks.every((c) => c.opts?.allowSyntheticFallback === false),
    );
  }

  // 2. Late-arriving notification dialog triggers dismiss + single retry on mic.
  {
    const f = makeLobbyFixture({ overlayVisible: false, lateOverlayOnFirstMic: true });
    const res = await muteGoogleLobbyMedia(f.page, f.click, { toggleTimeoutMs: 50 });
    check(
      "retries mic click once after dismissing late-arriving notification dialog",
      res.overlaysDismissed === 1
        && res.micMuted
        && res.cameraOff
        && f.clicks.map((c) => c.label).join(",") === "microphone,lobby_overlay_dismiss,microphone,camera",
    );
  }

  // 3. Persistent occlusion degrades cleanly without throwing or enabling synthetic fallback.
  {
    const f = makeLobbyFixture({ overlayVisible: false, persistentOcclusion: true });
    const res = await muteGoogleLobbyMedia(f.page, f.click, { toggleTimeoutMs: 50 });
    check(
      "persistent occlusion skips gracefully without blocking join CTA",
      res.overlaysDismissed === 0 && !res.micMuted && !res.cameraOff,
    );
    check(
      "persistent occlusion never requests synthetic fallback",
      f.clicks.every((c) => c.opts?.allowSyntheticFallback === false),
    );
  }

  // 4. Already muted or disabled controls are skipped without clicking.
  {
    const f = makeLobbyFixture({
      mic: { visible: true, muted: true },
      cam: { visible: true, disabled: true },
    });
    const res = await muteGoogleLobbyMedia(f.page, f.click, { toggleTimeoutMs: 50 });
    check(
      "already muted or disabled mic/camera toggles are skipped without clicking",
      !res.micMuted && !res.cameraOff && f.clicks.length === 0,
    );
  }

  // 5. Never clicks "Turn on microphone" when mic is already off.
  {
    const f = makeLobbyFixture({
      mic: { visible: false },
      cam: { visible: false },
      turnOnMicVisible: true,
    });
    const res = await muteGoogleLobbyMedia(f.page, f.click, { toggleTimeoutMs: 50 });
    check(
      "never clicks Turn on microphone selector",
      !res.micMuted && !res.cameraOff && f.clicks.length === 0,
    );
  }

  console.log(`${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
