import { ACCOUNT_KEY } from './extension-session';
import { detectMeeting } from './meeting';
import { readMeetAvatars } from './meet-avatars';
import { LANGUAGE_STORAGE_KEY, parseTranscriptLanguage, type TranscriptLanguage } from './translation';
import {
  SILENCE_HIDE_MS, SUBTITLE_BAR_ENABLED_KEY, cycleSubtitleMode, formatFloatingLines,
  isMeetPresenting, matchSubtitleShortcut, subtitleModeLabel, type FloatingSubtitle,
} from './subtitle-bar';

const COACHMARK_KEY = 'meetPanelCoachmarkDismissed';
const LAUNCHER_POSITION_KEY = 'meetLauncherPosition';
const MEET_LAUNCHER_SLOT = 'browser-extension-end-buttons';
const LAUNCHER_SIZE = 44;
type LauncherPosition = { x: number; y: number };
type MiniCaption = { stt: string };
const defaultLauncherPosition: LauncherPosition = { x: 0, y: .4 };

// A re-injected extension build takes ownership from the previous content script.
try { (window as any).__tinaMeetOverlayTeardown?.(); } catch { /* previous build already gone */ }

let currentMeetId: string | null = null;
const meetAvatarCache = new Map<string, string>();
let buttonHost: HTMLDivElement | null = null;
let subtitleHost: HTMLDivElement | null = null;
let panelFrame: HTMLIFrameElement | null = null;
let panelOpen = false;
let latestCaption: MiniCaption | null = null;
let latestSubtitle: FloatingSubtitle | null = null;
let subtitleBarEnabled = true;
let subtitleMode: TranscriptLanguage = 'bilingual';
let subtitleSilenceHidden = true;
let subtitleModeToast = '';
let meetPresenting = false;
let lastPresentingCheck = 0;
let subtitleSilenceTimer: ReturnType<typeof setTimeout> | undefined;
let subtitleToastTimer: ReturnType<typeof setTimeout> | undefined;
let subtitleGhostRaf = 0;
let lastPointerX = -1;
let lastPointerY = -1;
let thoughtResizeObserver: ResizeObserver | null = null;
let observer: MutationObserver | null = null;
let routeTimer: ReturnType<typeof setInterval> | undefined;
let disposed = false;
type PanelBounds = { left: number; top: number; width: number; height: number };
type PanelGesture = { kind: 'move' | 'resize'; screenX: number; screenY: number; start: PanelBounds };
let panelBounds: PanelBounds | null = null;
let panelGesture: PanelGesture | null = null;
let launcherPosition: LauncherPosition | null = null;

const unit = (value: number): number => Math.max(0, Math.min(1, value));

function launcherTravel(): { x: number; y: number } {
  return {
    x: Math.max(0, innerWidth - LAUNCHER_SIZE),
    y: Math.max(0, innerHeight - LAUNCHER_SIZE),
  };
}

function launcherParent(): HTMLElement {
  const slot = launcherPosition === null ? document.getElementById(MEET_LAUNCHER_SLOT) : null;
  return slot?.getClientRects().length ? slot : document.documentElement;
}

function positionLauncher(): void {
  if (!buttonHost) return;
  const parent = launcherParent();
  const docked = parent !== document.documentElement;
  buttonHost.toggleAttribute('data-docked', docked);
  if (buttonHost.parentElement !== parent) parent.append(buttonHost);
  let left: number;
  let top: number;
  if (docked) {
    buttonHost.style.removeProperty('left');
    buttonHost.style.removeProperty('top');
    ({ left, top } = buttonHost.getBoundingClientRect());
  } else {
    const travel = launcherTravel();
    const position = launcherPosition ?? defaultLauncherPosition;
    left = launcherPosition ? travel.x * position.x : Math.min(16, travel.x);
    top = travel.y * position.y;
    buttonHost.style.setProperty('left', `${left}px`, 'important');
    buttonHost.style.setProperty('top', `${top}px`, 'important');
  }
  const guideWidth = Math.min(300, innerWidth - 24);
  const guideLeft = Math.max(12, Math.min(innerWidth - guideWidth - 12, left));
  buttonHost.style.setProperty('--guide-left', `${guideLeft - left}px`);
  buttonHost.style.setProperty('--guide-pointer', `${left - guideLeft + 16}px`);
  buttonHost.toggleAttribute('data-guide-below', top < 158);
  const maxThoughtWidth = Math.min(380, innerWidth - 32);
  const cloud = buttonHost.shadowRoot?.querySelector<HTMLElement>('.thought-cloud');
  const measured = cloud?.getBoundingClientRect().width || 0;
  const thoughtWidth = Math.min(maxThoughtWidth, Math.max(84, measured || Math.min(260, maxThoughtWidth)));
  const thoughtLeft = Math.max(16, Math.min(innerWidth - thoughtWidth - 16, left + LAUNCHER_SIZE / 2 - thoughtWidth / 2));
  const thoughtPointer = Math.max(22, Math.min(thoughtWidth - 22, left - thoughtLeft + LAUNCHER_SIZE / 2));
  buttonHost.style.setProperty('--thought-left', `${thoughtLeft - left}px`);
  buttonHost.style.setProperty('--thought-pointer', `${thoughtPointer}px`);
  const measuredHeight = cloud?.getBoundingClientRect().height || 64;
  buttonHost.toggleAttribute('data-thought-below', top < measuredHeight + 48);
}

function moveLauncher(left: number, top: number): void {
  const travel = launcherTravel();
  const position = launcherPosition ?? defaultLauncherPosition;
  launcherPosition = {
    x: travel.x ? unit(left / travel.x) : position.x,
    y: travel.y ? unit(top / travel.y) : position.y,
  };
  positionLauncher();
}

function saveLauncherPosition(): void {
  try {
    void chrome.storage.local.set({ [LAUNCHER_POSITION_KEY]: launcherPosition }).catch(handleExtensionContextError);
  } catch (error) { handleExtensionContextError(error); }
}

function connectLauncherControls(button: HTMLButtonElement, host: HTMLDivElement): void {
  let drag: { id: number; x: number; y: number; left: number; top: number; start: LauncherPosition | null } | null = null;
  let moved = false;
  button.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    const { left, top } = host.getBoundingClientRect();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left, top, start: launcherPosition };
    moved = false;
    button.setPointerCapture(event.pointerId);
  });
  button.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!moved && Math.hypot(dx, dy) < 5) return;
    if (!moved) {
      moved = true;
      host.setAttribute('data-dragging', '');
      dismissCoachmark();
    }
    const parent = host.parentElement;
    moveLauncher(drag.left + dx, drag.top + dy);
    if (parent !== host.parentElement) button.setPointerCapture(event.pointerId);
  });
  const finish = (event: PointerEvent) => {
    if (!drag || drag.id !== event.pointerId) return;
    if (moved) {
      if (event.type === 'pointerup') saveLauncherPosition();
      else {
        launcherPosition = drag.start;
        positionLauncher();
      }
    }
    drag = null;
    host.removeAttribute('data-dragging');
  };
  button.addEventListener('pointerup', finish);
  button.addEventListener('pointercancel', finish);
  button.addEventListener('lostpointercapture', finish);
  button.addEventListener('click', event => {
    if (moved && event.detail !== 0) return;
    if (panelOpen) closePanel();
    else openPanel();
  });
  button.addEventListener('keydown', event => {
    if (event.key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      launcherPosition = null;
      positionLauncher();
      button.focus({ preventScroll: true });
      saveLauncherPosition();
      return;
    }
    const step = event.shiftKey ? 32 : 8;
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
    if (!dx && !dy) return;
    event.preventDefault();
    event.stopPropagation();
    const { left, top } = host.getBoundingClientRect();
    dismissCoachmark();
    moveLauncher(left + dx, top + dy);
    button.focus({ preventScroll: true });
    saveLauncherPosition();
  });
}

function dismissCoachmark(): void {
  if (!buttonHost) return;
  buttonHost.shadowRoot?.querySelector('.coachmark')?.setAttribute('hidden', '');
  try {
    void chrome.storage.local.set({ [COACHMARK_KEY]: true }).catch(handleExtensionContextError);
  } catch (error) { handleExtensionContextError(error); }
}

function applyLauncherTheme(theme: unknown): void {
  const resolved = theme === 'dark' ? 'dark' : 'light';
  if (buttonHost) buttonHost.dataset.theme = resolved;
  if (subtitleHost) subtitleHost.dataset.theme = resolved;
}

function updateSubtitleGhosting(): void {
  subtitleGhostRaf = 0;
  const bar = subtitleHost?.shadowRoot?.querySelector<HTMLElement>('.subtitle-bar');
  const actions = subtitleHost?.shadowRoot?.querySelector<HTMLElement>('.bar-actions');
  if (!bar || bar.hidden) return;
  const overActions = !!actions && (() => {
    const r = actions.getBoundingClientRect();
    return lastPointerX >= r.left && lastPointerX <= r.right && lastPointerY >= r.top && lastPointerY <= r.bottom;
  })();
  if (overActions) {
    bar.removeAttribute('data-ghost');
    return;
  }
  const rect = bar.getBoundingClientRect();
  const inside = lastPointerX >= rect.left && lastPointerX <= rect.right
    && lastPointerY >= rect.top && lastPointerY <= rect.bottom;
  if (inside) bar.setAttribute('data-ghost', 'true');
  else bar.removeAttribute('data-ghost');
}

function onSubtitlePointerMove(event: PointerEvent): void {
  lastPointerX = event.clientX;
  lastPointerY = event.clientY;
  if (!subtitleHost || disposed || subtitleGhostRaf) return;
  subtitleGhostRaf = requestAnimationFrame(updateSubtitleGhosting);
}

function refreshPresentingState(force = false): boolean {
  const now = Date.now();
  if (!force && now - lastPresentingCheck < 800) return meetPresenting;
  lastPresentingCheck = now;
  const next = isMeetPresenting(document);
  if (next !== meetPresenting) {
    meetPresenting = next;
    renderSubtitleBar();
  }
  return meetPresenting;
}

function showSubtitleToast(label: string): void {
  subtitleModeToast = label;
  if (subtitleToastTimer) clearTimeout(subtitleToastTimer);
  subtitleToastTimer = setTimeout(() => {
    subtitleModeToast = '';
    renderSubtitleBar();
  }, 1500);
  renderSubtitleBar();
}

function cycleFloatingSubtitleMode(): void {
  subtitleMode = cycleSubtitleMode(subtitleMode);
  try {
    void chrome.storage.local.set({ [LANGUAGE_STORAGE_KEY]: subtitleMode }).catch(handleExtensionContextError);
  } catch (error) { handleExtensionContextError(error); }
  showSubtitleToast(`Phụ đề: ${subtitleModeLabel(subtitleMode)}`);
}

function setFloatingSubtitleBarEnabled(next: boolean, announce = false): void {
  subtitleBarEnabled = next;
  try {
    void chrome.storage.local.set({ [SUBTITLE_BAR_ENABLED_KEY]: next }).catch(handleExtensionContextError);
  } catch (error) { handleExtensionContextError(error); }
  if (next && latestSubtitle) {
    subtitleSilenceHidden = false;
    resetSubtitleSilenceTimer();
  }
  if (announce && next) showSubtitleToast('Đã bật phụ đề nổi');
  else renderSubtitleBar();
  renderThoughtBubble();
}

function resetSubtitleSilenceTimer(): void {
  if (subtitleSilenceTimer) clearTimeout(subtitleSilenceTimer);
  subtitleSilenceTimer = setTimeout(() => {
    subtitleSilenceHidden = true;
    renderSubtitleBar();
  }, SILENCE_HIDE_MS);
}

function onSubtitleKeydown(event: KeyboardEvent): void {
  if (!currentMeetId || disposed) return;
  const action = matchSubtitleShortcut(event);
  if (!action) return;
  event.preventDefault();
  event.stopPropagation();
  if (action === 'cycle-mode') cycleFloatingSubtitleMode();
  else setFloatingSubtitleBarEnabled(!subtitleBarEnabled, true);
}

function mountSubtitleBar(): void {
  if (!currentMeetId || disposed || subtitleHost?.isConnected) return;
  const host = document.createElement('div');
  host.dataset.tinaSubtitleBar = 'true';
  host.dataset.theme = buttonHost?.dataset.theme || 'dark';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host { all: initial; position: fixed; left: 50%; bottom: 86px; transform: translateX(-50%); z-index: 2147483645; pointer-events: none; width: min(780px, calc(100vw - 36px)); font-family: system-ui, -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif; --sb-bg: rgb(14 26 26 / .86); --sb-border: rgb(185 236 218 / .18); --sb-ink: #F5FBF8; --sb-sub: rgb(214 236 226 / .74); --sb-accent: #91D7BE; --sb-pill-bg: rgb(255 255 255 / .09); --sb-pill-hover: rgb(255 255 255 / .18); }
      :host([data-theme="light"]) { --sb-bg: rgb(250 252 250 / .90); --sb-border: rgb(23 107 91 / .18); --sb-ink: #132F2B; --sb-sub: #46615A; --sb-accent: #176B5B; --sb-pill-bg: rgb(23 107 91 / .08); --sb-pill-hover: rgb(23 107 91 / .16); }
      * { box-sizing: border-box; }
      .subtitle-bar { pointer-events: none; display: grid; gap: 6px; padding: 11px 16px 12px; border-radius: 16px; border: 1px solid var(--sb-border); background: var(--sb-bg); color: var(--sb-ink); backdrop-filter: blur(22px) saturate(160%); -webkit-backdrop-filter: blur(22px) saturate(160%); box-shadow: 0 12px 34px rgb(0 0 0 / .30); transition: opacity 180ms ease, transform 180ms ease; }
      .subtitle-bar[hidden] { display: none; }
      .subtitle-bar[data-ghost="true"] { opacity: .16; }
      .bar-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 22px; }
      .speaker-row { display: inline-flex; align-items: center; gap: 7px; min-width: 0; font-size: 11.5px; font-weight: 650; color: var(--sb-accent); letter-spacing: .01em; }
      .live-badge { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 999px; background: var(--sb-pill-bg); color: var(--sb-accent); }
      .live-badge[hidden] { display: none; }
      .bar-actions { pointer-events: auto; display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0; }
      .pill { border: 1px solid var(--sb-border); background: var(--sb-pill-bg); color: var(--sb-ink); border-radius: 999px; padding: 2px 9px; font: 600 11px/1.6 system-ui, sans-serif; cursor: pointer; transition: background 140ms ease, border-color 140ms ease; }
      .pill:hover { background: var(--sb-pill-hover); }
      .pill[data-flash="true"] { border-color: var(--sb-accent); background: var(--sb-pill-hover); color: var(--sb-accent); }
      .pill:focus-visible { outline: 2px solid var(--sb-accent); outline-offset: 2px; }
      .secondary { margin: 0; font-size: 13px; line-height: 1.4; color: var(--sb-sub); overflow-wrap: anywhere; }
      .secondary[hidden] { display: none; }
      .primary { margin: 0; font-size: 17px; font-weight: 550; line-height: 1.42; color: var(--sb-ink); overflow-wrap: anywhere; }
      .primary[data-draft="true"] { opacity: .82; font-style: italic; }
      .toast-only { margin: 0; font-size: 13px; font-weight: 600; color: var(--sb-accent); text-align: center; }
      .toast-only[hidden] { display: none; }
    </style>
    <aside class="subtitle-bar" role="status" aria-live="polite" aria-label="Phụ đề nổi trực tiếp TINA" hidden>
      <div class="bar-head">
        <span class="speaker-row">
          <span class="speaker-name"></span>
          <span class="live-badge" hidden>Live</span>
        </span>
        <div class="bar-actions">
          <button type="button" class="pill mode-btn" title="Đổi chế độ phụ đề (Ctrl+Alt+S)"></button>
          <button type="button" class="pill hide-btn" title="Ẩn phụ đề nổi (Ctrl+Alt+H)">Ẩn</button>
        </div>
      </div>
      <p class="secondary" hidden></p>
      <p class="primary"></p>
      <p class="toast-only" hidden></p>
    </aside>`;
  shadow.querySelector('.mode-btn')!.addEventListener('click', () => cycleFloatingSubtitleMode());
  shadow.querySelector('.hide-btn')!.addEventListener('click', () => setFloatingSubtitleBarEnabled(false));
  document.documentElement.append(host);
  subtitleHost = host;
  renderSubtitleBar();
}

function renderSubtitleBar(): void {
  const shadow = subtitleHost?.shadowRoot;
  const bar = shadow?.querySelector<HTMLElement>('.subtitle-bar');
  if (!bar || !shadow) return;
  const modeBtn = shadow.querySelector<HTMLButtonElement>('.mode-btn')!;
  modeBtn.textContent = subtitleModeLabel(subtitleMode);
  if (subtitleModeToast) modeBtn.dataset.flash = 'true';
  else delete modeBtn.dataset.flash;

  if (disposed || !currentMeetId || meetPresenting) {
    bar.hidden = true;
    bar.removeAttribute('data-ghost');
    return;
  }
  const rendered = subtitleBarEnabled && !subtitleSilenceHidden
    ? formatFloatingLines(latestSubtitle, subtitleMode)
    : null;
  const showToast = !rendered && !!subtitleModeToast;
  if (!rendered && !showToast) {
    bar.hidden = true;
    bar.removeAttribute('data-ghost');
    return;
  }

  const head = shadow.querySelector<HTMLElement>('.bar-head')!;
  const speakerEl = shadow.querySelector<HTMLElement>('.speaker-name')!;
  const badgeEl = shadow.querySelector<HTMLElement>('.live-badge')!;
  const secondaryEl = shadow.querySelector<HTMLElement>('.secondary')!;
  const primaryEl = shadow.querySelector<HTMLElement>('.primary')!;
  const toastEl = shadow.querySelector<HTMLElement>('.toast-only')!;

  if (showToast) {
    head.hidden = true;
    secondaryEl.hidden = true;
    primaryEl.hidden = true;
    toastEl.hidden = false;
    toastEl.textContent = subtitleModeToast;
    bar.hidden = false;
    return;
  }

  head.hidden = false;
  toastEl.hidden = true;
  primaryEl.hidden = false;
  speakerEl.textContent = rendered!.speaker || 'TINA Live';
  badgeEl.hidden = !rendered!.isDraft;
  badgeEl.textContent = rendered!.isFallbackOriginal ? 'Đang dịch…' : 'Live';
  secondaryEl.hidden = !rendered!.secondary;
  secondaryEl.textContent = rendered!.secondary;
  primaryEl.textContent = rendered!.primary;
  if (rendered!.isDraft) primaryEl.dataset.draft = 'true';
  else delete primaryEl.dataset.draft;
  bar.hidden = false;
}

function renderThoughtBubble(): void {
  const shadow = buttonHost?.shadowRoot;
  const bubble = shadow?.querySelector<HTMLElement>('.thought');
  if (!bubble) return;
  const sttEl = bubble.querySelector<HTMLElement>('.thought-stt');
  const hasContent = !panelOpen && !disposed && !subtitleBarEnabled && !!latestCaption?.stt;
  bubble.hidden = !hasContent;
  if (!hasContent || !latestCaption || !sttEl) return;
  shadow?.querySelector('.coachmark')?.setAttribute('hidden', '');
  sttEl.textContent = latestCaption.stt;
  sttEl.scrollTop = sttEl.scrollHeight;
  positionLauncher();
  requestAnimationFrame(() => positionLauncher());
}

function hidePanelFrame(): void {
  if (!panelFrame) return;
  panelFrame.style.setProperty('position', 'fixed', 'important');
  panelFrame.style.setProperty('left', '-9999px', 'important');
  panelFrame.style.setProperty('top', '-9999px', 'important');
  panelFrame.style.setProperty('right', 'auto', 'important');
  panelFrame.style.setProperty('width', '1px', 'important');
  panelFrame.style.setProperty('height', '1px', 'important');
  panelFrame.style.setProperty('opacity', '0', 'important');
  panelFrame.style.setProperty('border', '0', 'important');
  panelFrame.style.setProperty('box-shadow', 'none', 'important');
  panelFrame.style.setProperty('pointer-events', 'none', 'important');
  panelFrame.style.removeProperty('transform');
  panelFrame.style.removeProperty('transition');
}

function ensurePanelFrame(): HTMLIFrameElement | null {
  if (!currentMeetId || disposed) return null;
  if (panelFrame?.isConnected) return panelFrame;
  panelFrame = null;
  let panelUrl: string;
  try { panelUrl = chrome.runtime.getURL('meet-panel.html'); }
  catch { retireInvalidatedContext(); return null; }
  if (disposed) return null;
  const frame = document.createElement('iframe');
  frame.dataset.tinaMeetPanel = 'true';
  frame.title = 'TINA meeting transcript';
  frame.referrerPolicy = 'no-referrer';
  frame.allow = 'clipboard-write';
  const url = new URL(panelUrl);
  url.searchParams.set('meet', currentMeetId);
  url.searchParams.set('parentOrigin', location.origin);
  frame.src = url.href;
  panelFrame = frame;
  if (!panelOpen) hidePanelFrame();
  document.documentElement.append(frame);
  return frame;
}

function destroyPanelFrame(): void {
  panelOpen = false;
  panelFrame?.remove();
  panelFrame = null;
  panelGesture = null;
  latestCaption = null;
  latestSubtitle = null;
  subtitleSilenceHidden = true;
  if (subtitleSilenceTimer) { clearTimeout(subtitleSilenceTimer); subtitleSilenceTimer = undefined; }
  window.removeEventListener('resize', sizePanelFrame);
  buttonHost?.shadowRoot?.querySelector('.tina-button')?.setAttribute('aria-expanded', 'false');
  renderThoughtBubble();
  renderSubtitleBar();
}

function closePanel(): void {
  panelOpen = false;
  panelGesture = null;
  window.removeEventListener('resize', sizePanelFrame);
  hidePanelFrame();
  buttonHost?.shadowRoot?.querySelector('.tina-button')?.setAttribute('aria-expanded', 'false');
  renderThoughtBubble();
}

function clampPanelBounds(bounds: PanelBounds): PanelBounds {
  const compact = innerWidth <= 520;
  const gap = compact ? 8 : 14;
  const top = compact ? gap : 60;
  const bottom = compact ? 92 : 90;
  const maxWidth = Math.max(240, Math.min(640, innerWidth - gap * 2));
  const minWidth = Math.min(compact ? 280 : 300, maxWidth);
  const maxHeight = Math.max(280, innerHeight - top - bottom);
  const minHeight = Math.min(280, maxHeight);
  const width = Math.max(minWidth, Math.min(maxWidth, bounds.width));
  const height = Math.max(minHeight, Math.min(maxHeight, bounds.height));
  return {
    left: Math.max(gap, Math.min(innerWidth - gap - width, bounds.left)),
    top: Math.max(top, Math.min(innerHeight - bottom - height, bounds.top)),
    width,
    height,
  };
}

function applyPanelBounds(bounds: PanelBounds): void {
  if (!panelFrame) return;
  panelBounds = clampPanelBounds(bounds);
  panelFrame.style.setProperty('left', `${panelBounds.left}px`, 'important');
  panelFrame.style.setProperty('top', `${panelBounds.top}px`, 'important');
  panelFrame.style.setProperty('right', 'auto', 'important');
  panelFrame.style.setProperty('width', `${panelBounds.width}px`, 'important');
  panelFrame.style.setProperty('height', `${panelBounds.height}px`, 'important');
}

function retireInvalidatedContext(): void {
  if (disposed) return;
  disposed = true;
  if (routeTimer) clearInterval(routeTimer);
  routeTimer = undefined;
  observer?.disconnect();
  observer = null;
  meetAvatarCache.clear();
  destroyPanelFrame();
  subtitleHost?.remove();
  subtitleHost = null;
  if (subtitleToastTimer) { clearTimeout(subtitleToastTimer); subtitleToastTimer = undefined; }
  if (subtitleGhostRaf) { cancelAnimationFrame(subtitleGhostRaf); subtitleGhostRaf = 0; }
  window.removeEventListener('message', onPanelMessage);
  window.removeEventListener('keydown', onSubtitleKeydown, true);
  window.removeEventListener('pointermove', onSubtitlePointerMove);
  const shadow = buttonHost?.shadowRoot;
  const button = shadow?.querySelector<HTMLButtonElement>('.tina-button');
  if (button) {
    button.disabled = true;
    button.title = 'Tải lại tab Meet để kết nối TINA';
    button.setAttribute('aria-label', 'Tải lại tab Meet để kết nối TINA');
  }
  const guide = shadow?.querySelector<HTMLElement>('.coachmark');
  const title = guide?.querySelector<HTMLElement>('.coachmark-title');
  if (guide && title) {
    title.textContent = 'Extension đã được cập nhật. Tải lại tab Meet để tiếp tục.';
    guide.removeAttribute('hidden');
    guide.querySelector('.dismiss')?.remove();
    guide.querySelector('.got-it')?.remove();
    const footer = guide.querySelector('.coachmark-foot');
    if (footer) footer.textContent = 'Tải lại tab Meet';
  }
}

function handleExtensionContextError(error: unknown): void {
  if (String(error).includes('Extension context invalidated')) retireInvalidatedContext();
}

function sizePanelFrame(): void {
  if (!panelFrame) return;
  const compact = innerWidth <= 520;
  const gap = compact ? 8 : 14;
  const top = compact ? gap : 60;
  const bottom = compact ? 92 : 90;
  const availableHeight = Math.max(280, innerHeight - top - bottom);
  panelFrame.style.setProperty('position', 'fixed', 'important');
  panelFrame.style.setProperty('z-index', '2147483646', 'important');
  panelFrame.style.setProperty('box-sizing', 'border-box', 'important');
  panelFrame.style.setProperty('border', '1px solid var(--line, #D3DED5)', 'important');
  panelFrame.style.setProperty('border-radius', '14px', 'important');
  panelFrame.style.setProperty('background', 'var(--canvas, #F7F8F3)', 'important');
  panelFrame.style.setProperty('box-shadow', '0 16px 54px rgb(0 0 0 / .34)', 'important');
  panelFrame.style.setProperty('pointer-events', 'auto', 'important');
  panelBounds ??= {
    left: innerWidth - gap - Math.min(compact ? Math.max(280, innerWidth - gap * 2) : 410, innerWidth - gap * 2),
    top,
    width: compact ? Math.max(280, innerWidth - gap * 2) : Math.min(410, innerWidth - gap * 2),
    height: compact ? availableHeight : Math.min(640, availableHeight),
  };
  applyPanelBounds(panelBounds);
}

function openPanel(): void {
  if (!currentMeetId || panelOpen || disposed) return;
  dismissCoachmark();
  panelOpen = true;
  renderThoughtBubble();
  const frame = ensurePanelFrame();
  if (!frame) {
    panelOpen = false;
    renderThoughtBubble();
    return;
  }
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  sizePanelFrame();
  if (!reducedMotion) {
    frame.style.setProperty('opacity', '0', 'important');
    frame.style.setProperty('transform', 'translateY(8px)', 'important');
    frame.style.setProperty('transition', 'opacity 160ms ease, transform 160ms ease', 'important');
  } else {
    frame.style.setProperty('opacity', '1', 'important');
    frame.style.removeProperty('transform');
    frame.style.removeProperty('transition');
  }
  window.addEventListener('resize', sizePanelFrame);
  buttonHost?.shadowRoot?.querySelector('.tina-button')?.setAttribute('aria-expanded', 'true');
  if (!reducedMotion) requestAnimationFrame(() => {
    if (!frame.isConnected || panelFrame !== frame || !panelOpen) return;
    frame.style.setProperty('opacity', '1', 'important');
    frame.style.setProperty('transform', 'translateY(0)', 'important');
  });
}

function mountButton(): void {
  if (!currentMeetId || disposed) return;
  if (!buttonHost) {
    const host = document.createElement('div');
    host.dataset.tinaMeetControl = 'true';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host { all: initial; position: fixed; z-index: 2147483647; display: inline-flex; align-items: center; margin: 0; font-family: system-ui, -apple-system, sans-serif; --tina-canvas:#F7F8F3; --tina-surface:#FFFFFF; --tina-ink:#173B36; --tina-muted:#526860; --tina-brand:#176B5B; --tina-brand-hover:#115447; --tina-on-brand:#FFFFFF; --tina-line:#D3DED5; --tina-focus:#176B5B; --tina-thought-bg:rgb(255 255 255 / .86); --tina-thought-border:rgb(23 107 91 / .14); --tina-thought-ink:#153631; --tina-thought-dot:rgb(255 255 255 / .88); }
        :host([data-docked]) { position: relative; margin-inline-end: 8px; vertical-align: middle; }
        :host([data-dragging]) .tina-button { cursor: grabbing; }
        :host([data-theme="dark"]) { --tina-canvas:#0E2423; --tina-surface:#173330; --tina-ink:#ECF5EE; --tina-muted:#B6CCC0; --tina-brand:#91D7BE; --tina-brand-hover:#B5E8D1; --tina-on-brand:#0E2423; --tina-line:#3D5F55; --tina-focus:#91D7BE; --tina-thought-bg:rgb(16 36 35 / .76); --tina-thought-border:rgb(185 236 218 / .16); --tina-thought-ink:rgb(246 252 249 / .96); --tina-thought-dot:rgb(18 42 40 / .80); }
        * { box-sizing: border-box; }
        .tina-button { display: grid; place-items: center; width: 44px; height: 44px; padding: 0; border: 0; border-radius: 50%; background: var(--tina-brand); color: var(--tina-on-brand); cursor: grab; touch-action: none; user-select: none; box-shadow: 0 2px 10px rgb(0 0 0 / .28); }
        .tina-button:hover { background: var(--tina-brand-hover); }
        .tina-button:focus-visible, .coachmark button:focus-visible { outline: 3px solid var(--tina-focus); outline-offset: 3px; }
        .mark { display: grid; place-items: center; width: 26px; height: 26px; border: 2px solid currentColor; border-radius: 8px 8px 8px 2px; font: 700 15px/1 system-ui, sans-serif; }
        .thought { position: absolute; left: var(--thought-left, 0px); bottom: calc(100% + 24px); width: max-content; min-width: 84px; max-width: min(380px, calc(100vw - 32px)); pointer-events: none; z-index: 2; transition: left 200ms cubic-bezier(.22, 1, .36, 1), opacity 220ms ease; }
        .thought[hidden] { display: none; }
        .thought-cloud { pointer-events: auto; cursor: pointer; padding: 11px 18px; border: 1px solid var(--tina-thought-border); border-radius: 24px 24px 24px 18px; background: var(--tina-thought-bg); color: var(--tina-thought-ink); box-shadow: 0 10px 28px rgb(0 0 0 / .20), inset 0 1px 0 rgb(255 255 255 / .10); backdrop-filter: blur(22px) saturate(145%); -webkit-backdrop-filter: blur(22px) saturate(145%); transition: transform 220ms cubic-bezier(.22, 1, .36, 1), box-shadow 220ms ease; }
        .thought-cloud:hover { transform: translateY(-1.5px); box-shadow: 0 14px 34px rgb(0 0 0 / .24), inset 0 1px 0 rgb(255 255 255 / .14); }
        .thought-stt { margin: 0; font-size: 14px; font-weight: 430; line-height: 1.55; letter-spacing: .005em; overflow-wrap: break-word; word-break: normal; white-space: pre-wrap; max-height: min(200px, 36vh); overflow-y: auto; scrollbar-width: none; }
        .thought-stt::-webkit-scrollbar { display: none; }
        .thought-dot { position: absolute; left: var(--thought-pointer, 22px); border-radius: 50%; border: 1px solid var(--tina-thought-border); background: var(--tina-thought-dot); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px); box-shadow: 0 3px 10px rgb(0 0 0 / .16); transition: left 200ms cubic-bezier(.22, 1, .36, 1); }
        .thought-dot-lg { width: 11px; height: 11px; bottom: -8px; transform: translateX(-40%); }
        .thought-dot-md { width: 7.5px; height: 7.5px; bottom: -16px; transform: translateX(-68%); }
        .thought-dot-sm { width: 4.5px; height: 4.5px; bottom: -22px; transform: translateX(-35%); }
        :host([data-thought-below]) .thought { top: calc(100% + 24px); bottom: auto; }
        :host([data-thought-below]) .thought-dot-lg { top: -8px; bottom: auto; }
        :host([data-thought-below]) .thought-dot-md { top: -16px; bottom: auto; }
        :host([data-thought-below]) .thought-dot-sm { top: -22px; bottom: auto; }
        .coachmark { position: absolute; left: var(--guide-left, 0px); bottom: calc(100% + 14px); width: min(300px, calc(100vw - 24px)); padding: 15px; border: 1px solid var(--tina-line); border-radius: 12px; background: var(--tina-ink); color: var(--tina-canvas); box-shadow: 0 14px 36px rgb(0 0 0 / .32); }
        :host([data-guide-below]) .coachmark { top: calc(100% + 14px); bottom: auto; }
        :host([data-guide-below]) .coachmark:after { top: -7px; bottom: auto; transform: rotate(225deg); }
        .coachmark[hidden] { display: none; }
        .coachmark-title { display: block; padding-right: 22px; font-size: 15px; font-weight: 650; line-height: 1.35; }
        .coachmark-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-top: 14px; color: var(--tina-muted); font-size: 12px; }
        .coachmark .got-it { min-height: 34px; padding: 0 12px; border: 0; border-radius: 8px; background: var(--tina-canvas); color: var(--tina-ink); cursor: pointer; font: inherit; font-weight: 600; }
        .coachmark .dismiss { position: absolute; top: 8px; right: 8px; width: 28px; height: 28px; border: 0; background: transparent; color: var(--tina-muted); cursor: pointer; font-size: 19px; }
        .coachmark:after { position: absolute; left: var(--guide-pointer, 16px); bottom: -7px; width: 12px; height: 12px; border-right: 1px solid var(--tina-line); border-bottom: 1px solid var(--tina-line); background: var(--tina-ink); content: ''; transform: rotate(45deg); }
      </style>
      <aside class="thought" role="status" aria-live="polite" aria-label="Bản chép lời trực tiếp" hidden>
        <div class="thought-cloud" title="Bấm để mở bảng TINA đầy đủ">
          <p class="thought-stt"></p>
        </div>
        <span class="thought-dot thought-dot-lg" aria-hidden="true"></span>
        <span class="thought-dot thought-dot-md" aria-hidden="true"></span>
        <span class="thought-dot thought-dot-sm" aria-hidden="true"></span>
      </aside>
      <button class="tina-button" type="button" aria-label="Mở bảng transcript TINA" aria-expanded="false" aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Home" title="TINA · Kéo để di chuyển · Home để về vị trí mặc định">
        <span class="mark" aria-hidden="true">T</span>
      </button>
      <section class="coachmark" role="dialog" aria-label="Hướng dẫn TINA" hidden>
        <button class="dismiss" type="button" aria-label="Đóng hướng dẫn">×</button>
        <strong class="coachmark-title">Bấm để xem transcript. Kéo nút TINA để đổi vị trí.</strong>
        <div class="coachmark-foot"><span>1 of 1</span><button class="got-it" type="button">Đã hiểu</button></div>
      </section>`;
    connectLauncherControls(shadow.querySelector<HTMLButtonElement>('.tina-button')!, host);
    const cloudEl = shadow.querySelector<HTMLElement>('.thought-cloud')!;
    cloudEl.addEventListener('click', () => {
      if (window.getSelection()?.toString().trim()) return;
      openPanel();
    });
    thoughtResizeObserver?.disconnect();
    thoughtResizeObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => positionLauncher())
      : null;
    thoughtResizeObserver?.observe(cloudEl);
    shadow.querySelector('.got-it')!.addEventListener('click', dismissCoachmark);
    shadow.querySelector('.dismiss')!.addEventListener('click', dismissCoachmark);
    buttonHost = host;
    try {
      void chrome.storage.local.get([COACHMARK_KEY, LAUNCHER_POSITION_KEY, ACCOUNT_KEY, 'theme', LANGUAGE_STORAGE_KEY, SUBTITLE_BAR_ENABLED_KEY]).then(stored => {
        if (disposed || buttonHost !== host) return;
        applyLauncherTheme(stored.theme);
        subtitleMode = parseTranscriptLanguage(stored[LANGUAGE_STORAGE_KEY], subtitleMode);
        if (typeof stored[SUBTITLE_BAR_ENABLED_KEY] === 'boolean') {
          subtitleBarEnabled = stored[SUBTITLE_BAR_ENABLED_KEY];
        }
        const position = stored[LAUNCHER_POSITION_KEY];
        if (typeof position?.x === 'number' && Number.isFinite(position.x)
            && typeof position?.y === 'number' && Number.isFinite(position.y)) {
          launcherPosition ??= { x: unit(position.x), y: unit(position.y) };
          positionLauncher();
        }
        if (stored[COACHMARK_KEY] !== true && !latestCaption?.stt) shadow.querySelector('.coachmark')?.removeAttribute('hidden');
        if (stored[ACCOUNT_KEY] && currentMeetId && !panelFrame) ensurePanelFrame();
        renderSubtitleBar();
        renderThoughtBubble();
      }).catch(handleExtensionContextError);
    } catch (error) { handleExtensionContextError(error); }
  }

  positionLauncher();
  mountSubtitleBar();
  renderThoughtBubble();
}

function updateRoute(checkPresenting = false): void {
  const meeting = detectMeeting(location.href);
  const next = meeting?.platform === 'google_meet' ? meeting.nativeMeetingId : null;
  if (next !== currentMeetId) {
    destroyPanelFrame();
    meetAvatarCache.clear();
    panelBounds = null;
    meetPresenting = false;
    lastPresentingCheck = 0;
    buttonHost?.remove(); buttonHost = null;
    subtitleHost?.remove(); subtitleHost = null;
    currentMeetId = next;
  }
  if (!currentMeetId || disposed) return;
  if (!buttonHost?.isConnected) mountButton();
  else if (launcherPosition === null && buttonHost.parentElement !== launcherParent()) positionLauncher();
  if (!subtitleHost?.isConnected) mountSubtitleBar();
  if (checkPresenting) refreshPresentingState(true);
}

function onStorageChanged(changes: Record<string, chrome.storage.StorageChange>, area: string): void {
  if (area !== 'local' || disposed) return;
  if (changes.theme) applyLauncherTheme(changes.theme.newValue);
  if (changes[LANGUAGE_STORAGE_KEY]) {
    subtitleMode = parseTranscriptLanguage(changes[LANGUAGE_STORAGE_KEY].newValue, subtitleMode);
    renderSubtitleBar();
  }
  if (changes[SUBTITLE_BAR_ENABLED_KEY] && typeof changes[SUBTITLE_BAR_ENABLED_KEY].newValue === 'boolean') {
    subtitleBarEnabled = changes[SUBTITLE_BAR_ENABLED_KEY].newValue;
    if (subtitleBarEnabled && latestSubtitle) {
      subtitleSilenceHidden = false;
      resetSubtitleSilenceTimer();
    }
    renderSubtitleBar();
    renderThoughtBubble();
  }
  if (changes[ACCOUNT_KEY]?.newValue && currentMeetId && !panelFrame) ensurePanelFrame();
}

function teardown(): void {
  disposed = true;
  if (routeTimer) clearInterval(routeTimer);
  if (subtitleSilenceTimer) { clearTimeout(subtitleSilenceTimer); subtitleSilenceTimer = undefined; }
  if (subtitleToastTimer) { clearTimeout(subtitleToastTimer); subtitleToastTimer = undefined; }
  if (subtitleGhostRaf) { cancelAnimationFrame(subtitleGhostRaf); subtitleGhostRaf = 0; }
  observer?.disconnect();
  thoughtResizeObserver?.disconnect();
  thoughtResizeObserver = null;
  meetAvatarCache.clear();
  destroyPanelFrame();
  buttonHost?.remove();
  subtitleHost?.remove();
  subtitleHost = null;
  window.removeEventListener('message', onPanelMessage);
  window.removeEventListener('resize', positionLauncher);
  window.removeEventListener('keydown', onSubtitleKeydown, true);
  window.removeEventListener('pointermove', onSubtitlePointerMove);
  try { chrome.storage.onChanged.removeListener(onStorageChanged); } catch { /* context already gone */ }
}

function onPanelMessage(event: MessageEvent): void {
  if (!panelFrame || event.source !== panelFrame.contentWindow) return;
  let extensionOrigin: string;
  try { extensionOrigin = new URL(chrome.runtime.getURL('/')).origin; }
  catch { retireInvalidatedContext(); return; }
  if (event.origin !== extensionOrigin) return;
  const message = event.data;
  if (message?.source !== 'tina-meet-panel') return;
  if (message.type === 'live-caption' && currentMeetId && message.meet === currentMeetId) {
    const raw = message.caption;
    if (raw && typeof raw === 'object' && typeof raw.stt === 'string' && raw.stt.trim()) {
      latestCaption = { stt: raw.stt.trim().slice(0, 1000) };
    } else {
      latestCaption = null;
    }
    const rawSub = message.subtitle;
    if (rawSub && typeof rawSub === 'object' && typeof rawSub.stt === 'string' && rawSub.stt.trim()) {
      latestSubtitle = {
        stt: rawSub.stt.trim().slice(0, 1000),
        speaker: typeof rawSub.speaker === 'string' ? rawSub.speaker.trim().slice(0, 80) : '',
        translation: typeof rawSub.translation === 'string' && rawSub.translation.trim()
          ? rawSub.translation.trim().slice(0, 1000)
          : null,
        isDraft: rawSub.isDraft === true,
      };
      subtitleSilenceHidden = false;
      resetSubtitleSilenceTimer();
    } else if (latestCaption) {
      latestSubtitle = { stt: latestCaption.stt, speaker: '', translation: null, isDraft: false };
      subtitleSilenceHidden = false;
      resetSubtitleSilenceTimer();
    } else {
      latestSubtitle = null;
      subtitleSilenceHidden = true;
      if (subtitleSilenceTimer) { clearTimeout(subtitleSilenceTimer); subtitleSilenceTimer = undefined; }
    }
    refreshPresentingState(false);
    renderThoughtBubble();
    renderSubtitleBar();
    return;
  }
  if (message.type === 'read-avatars' && currentMeetId && message.meet === currentMeetId
      && detectMeeting(location.href)?.nativeMeetingId === currentMeetId) {
    panelFrame.contentWindow?.postMessage({
      source: 'tina-meet-content', type: 'avatars', meet: currentMeetId,
      entries: readMeetAvatars(document, meetAvatarCache),
    }, extensionOrigin);
    return;
  }
  if (message.type === 'close') { closePanel(); return; }
  if (message.type === 'interaction-end') { panelGesture = null; return; }
  const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  if (message.type === 'interaction-start' && ['move', 'resize'].includes(message.kind)
      && finite(message.screenX) && finite(message.screenY)) {
    const rect = panelFrame.getBoundingClientRect();
    const start = panelBounds ?? { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    panelGesture = { kind: message.kind, screenX: message.screenX, screenY: message.screenY, start };
    return;
  }
  if (message.type === 'interaction-move' && panelGesture && finite(message.screenX) && finite(message.screenY)) {
    const dx = message.screenX - panelGesture.screenX;
    const dy = message.screenY - panelGesture.screenY;
    const { kind, start } = panelGesture;
    applyPanelBounds(kind === 'move'
      ? { ...start, left: start.left + dx, top: start.top + dy }
      : { ...start, width: start.width + dx, height: start.height + dy });
    return;
  }
  if (message.type === 'nudge' && panelBounds && ['move', 'resize'].includes(message.kind)) {
    const dx = finite(message.dx) ? message.dx : 0;
    const dy = finite(message.dy) ? message.dy : 0;
    const dw = finite(message.dw) ? message.dw : 0;
    const dh = finite(message.dh) ? message.dh : 0;
    applyPanelBounds(message.kind === 'move'
      ? { ...panelBounds, left: panelBounds.left + dx, top: panelBounds.top + dy }
      : { ...panelBounds, width: panelBounds.width + dw, height: panelBounds.height + dh });
  }
}

(window as any).__tinaMeetOverlayTeardown = teardown;
window.addEventListener('message', onPanelMessage);
window.addEventListener('resize', positionLauncher);
window.addEventListener('keydown', onSubtitleKeydown, true);
window.addEventListener('pointermove', onSubtitlePointerMove, { passive: true });
try { chrome.storage.onChanged.addListener(onStorageChanged); } catch (error) { handleExtensionContextError(error); }
updateRoute(true);
observer = new MutationObserver(() => updateRoute(false));
observer.observe(document.documentElement, { childList: true, subtree: true });
routeTimer = setInterval(() => updateRoute(true), 1000);
