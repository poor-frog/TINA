// Lucian UX/UI Prompt #439 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#439
import { listBotMeetings, type BotMeeting } from './bot-transcript';
import {
  ACCOUNT_KEY, DEFAULT_GATEWAY, DEFAULT_TERMINAL, isLoopbackEndpoint, resolveEndpoint,
  safeProfileImage, sessionCommand, sessionEndpoints, storedAccount,
  type ExtensionAccount,
} from './extension-session';

const welcome = document.querySelector<HTMLElement>('#welcome')!;
const workspace = document.querySelector<HTMLElement>('#workspace')!;
const signIn = document.querySelector<HTMLButtonElement>('#signIn')!;
const status = document.querySelector<HTMLElement>('#status')!;
const views = ['home', 'meetings', 'settings'] as const;
type View = typeof views[number];
const meetingsStage = document.querySelector<HTMLElement>('#meetingsStage')!;
const meetingSkeleton = document.querySelector<HTMLElement>('#meetingSkeleton')!;
const meetingList = document.querySelector('#meetingList')!;
const meetingRow = document.querySelector<HTMLTemplateElement>('#meetingRow')!;
const meetingLive = document.querySelector<HTMLElement>('#meetingLive')!;
const meetingNotice = document.querySelector<HTMLElement>('#meetingNotice')!;
const meetingStatus = document.querySelector('#meetingStatus')!;
const retryMeetings = document.querySelector<HTMLButtonElement>('#retryMeetings')!;
const viewAll = document.querySelector<HTMLButtonElement>('#viewAll')!;
const openMeetings = document.querySelector<HTMLButtonElement>('#openMeetings')!;
const openSettings = document.querySelector<HTMLButtonElement>('#openSettings')!;
const themeSwitch = document.querySelector<HTMLButtonElement>('#popupTheme')!;
const signOut = document.querySelector<HTMLButtonElement>('#signOut')!;
const accountAvatar = document.querySelector<HTMLImageElement>('#accountAvatar')!;
const errorNotice = document.querySelector<HTMLElement>('#workspaceError')!;
const formatDate = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' });

let terminal = DEFAULT_TERMINAL;
let gateway = DEFAULT_GATEWAY;
let account: ExtensionAccount | undefined;
let view: View = 'home';
let request: AbortController | undefined;
let skeletonHideTimer: ReturnType<typeof setTimeout> | undefined;

function clearSkeletonHideTimer() {
  if (skeletonHideTimer !== undefined) {
    clearTimeout(skeletonHideTimer);
    skeletonHideTimer = undefined;
  }
}

function renderAccount(value: unknown) {
  const next = storedAccount(value);
  const sameSession = !!next && account?.key === next.key && account.id === next.id;
  account = next;
  welcome.hidden = !!account;
  workspace.hidden = !account;
  const email = account?.email ?? '';
  const name = typeof account?.name === 'string' ? account.name.trim() : '';
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map(word => Array.from(word)[0]).join('');
  document.querySelector('#accountName')!.textContent = name || 'MeetTina account';
  document.querySelector('#accountEmail')!.textContent = email;
  document.querySelector('#accountInitials')!.textContent = (initials || Array.from(email)[0] || '').toUpperCase();
  const image = safeProfileImage(account?.image);
  if (accountAvatar.getAttribute('src') !== (image ?? null)) {
    accountAvatar.hidden = true;
    if (image) accountAvatar.src = image;
    else accountAvatar.removeAttribute('src');
  }
  document.querySelector<HTMLInputElement>('#terminalUrl')!.value = account?.terminal ?? '';
  document.querySelector<HTMLInputElement>('#botGatewayUrl')!.value = account?.gateway ?? '';
  const connections = document.querySelector<HTMLElement>('.workspace-connections');
  if (connections) {
    connections.hidden = true;
  }
  if (sameSession) return;
  meetingList.replaceChildren();
  showView('home');
  if (account) setStatus('');
}

accountAvatar.addEventListener('load', () => { accountAvatar.hidden = !accountAvatar.naturalWidth; });
accountAvatar.addEventListener('error', () => { accountAvatar.hidden = true; });

function showView(next: View, focus?: HTMLElement) {
  request?.abort();
  clearSkeletonHideTimer();
  meetingsStage.classList.remove('is-loading');
  meetingsStage.setAttribute('aria-busy', 'false');
  meetingSkeleton.hidden = true;
  view = next;
  for (const name of views) document.getElementById(name)!.hidden = name !== view;
  workspace.scrollTop = 0;
  errorNotice.hidden = true;
  errorNotice.textContent = '';
  focus?.focus();
}

function meetingState(status: string): [string, string?] {
  switch (status.toLowerCase()) {
    case 'completed':
    case 'ended':
    case 'past': return ['Completed', 'completed'];
    case 'active':
    case 'recording': return ['In progress', 'progress'];
    case 'requested':
    case 'joining': return ['Joining', 'progress'];
    case 'awaiting_admission': return ['Waiting to join', 'progress'];
    case 'needs_help': return ['Needs attention', 'progress'];
    case 'processing': return ['Processing', 'progress'];
    case 'stopping': return ['Stopping', 'progress'];
    case 'stopped': return ['Stopped'];
    case 'failed': return ['Failed', 'failed'];
    default: return ['Unknown'];
  }
}

function appendMeeting(meeting: BotMeeting, index: number) {
  const row = meetingRow.content.cloneNode(true) as DocumentFragment;
  const item = row.querySelector<HTMLLIElement>('li')!;
  item.className = 'u439-reveal-item';
  item.style.setProperty('--d', `${Math.min(index, 6) * 0.055}s`);
  row.querySelector('strong')!.textContent = meeting.title.trim() || meeting.nativeMeetingId;
  const time = row.querySelector('time')!;
  const start = new Date(meeting.startMs);
  if (Number.isFinite(start.getTime())) {
    time.textContent = formatDate.format(start);
    time.dateTime = start.toISOString();
  } else time.hidden = true;
  const chip = row.querySelector<HTMLElement>('.status-chip')!;
  const [label, tone] = meetingState(meeting.status);
  chip.textContent = label;
  if (tone) chip.dataset.tone = tone;
  row.querySelector('button')!.addEventListener('click', () => void openTerminal(`meetings/${meeting.id}`));
  meetingList.append(row);
}

async function loadMeetings() {
  if (!account) return;
  request?.abort();
  clearSkeletonHideTimer();
  const controller = new AbortController();
  request = controller;
  meetingList.replaceChildren();
  meetingNotice.hidden = true;
  retryMeetings.hidden = true;
  meetingStatus.textContent = '';
  meetingSkeleton.hidden = false;
  meetingsStage.classList.add('is-loading');
  meetingsStage.setAttribute('aria-busy', 'true');
  meetingLive.textContent = 'Loading meetings…';
  try {
    const meetings = await listBotMeetings({ account, botGatewayUrl: account.gateway }, controller.signal);
    if (controller.signal.aborted) return;
    const start = ({ startMs }: BotMeeting) => {
      const date = new Date(startMs).getTime();
      return Number.isNaN(date) ? -Infinity : date;
    };
    const sorted = meetings.sort((a, b) => start(b) - start(a));
    sorted.forEach((meeting, index) => appendMeeting(meeting, index));
    meetingsStage.classList.remove('is-loading');
    meetingsStage.setAttribute('aria-busy', 'false');
    if (sorted.length > 0) {
      skeletonHideTimer = setTimeout(() => {
        skeletonHideTimer = undefined;
        meetingSkeleton.hidden = true;
      }, 650);
    } else {
      meetingSkeleton.hidden = true;
    }
    meetingLive.textContent = sorted.length ? `Loaded ${sorted.length} recent meetings.` : 'No recent meetings.';
    meetingStatus.textContent = sorted.length ? '' : 'No recent meetings';
    meetingNotice.hidden = sorted.length > 0;
  } catch {
    if (controller.signal.aborted) return;
    meetingsStage.classList.remove('is-loading');
    meetingsStage.setAttribute('aria-busy', 'false');
    meetingSkeleton.hidden = true;
    meetingLive.textContent = 'Could not load meetings.';
    meetingStatus.textContent = 'Could not load meetings.';
    meetingNotice.hidden = false;
    retryMeetings.hidden = false;
  }
}

async function openTerminal(path = '') {
  const active = account;
  if (!active) return;
  try {
    const base = sessionEndpoints(active.terminal, active.gateway).terminal;
    await chrome.tabs.create({ url: new URL(path, `${base}/`).href });
    window.close();
  } catch {
    showWorkspaceError('Could not open TINA Terminal.');
  }
}

function showWorkspaceError(message: string) {
  errorNotice.hidden = false;
  errorNotice.textContent = message;
}

function setStatus(message: string, error = false) {
  status.textContent = message;
  status.hidden = !message;
  status.dataset.error = String(error);
}

signIn.addEventListener('click', async () => {
  if (signIn.disabled || signIn.hasAttribute('aria-busy') || account) return;
  signIn.setAttribute('aria-disabled', 'true');
  signIn.setAttribute('aria-busy', 'true');
  setStatus('Opening sign-in…');
  try {
    await sessionCommand({ action: 'login', terminal, gateway });
    if (!account) setStatus('Continue in the MeetTina sign-in window.');
  } catch (error) {
    setStatus(error instanceof Error ? error.message : 'Could not open TINA sign-in.', true);
  } finally {
    signIn.removeAttribute('aria-disabled');
    signIn.removeAttribute('aria-busy');
  }
});

openMeetings.addEventListener('click', () => {
  showView('meetings', document.getElementById('meetingsTitle')!);
  void loadMeetings();
});
openSettings.addEventListener('click', () => showView('settings', document.getElementById('settingsTitle')!));
for (const back of workspace.querySelectorAll('.back')) {
  back.addEventListener('click', () => showView('home', view === 'settings' ? openSettings : openMeetings));
}
retryMeetings.addEventListener('click', () => {
  document.getElementById('meetingsTitle')!.focus();
  void loadMeetings();
});
viewAll.addEventListener('click', () => void openTerminal());
document.querySelector('#openTerminal')!.addEventListener('click', () => void openTerminal());
signOut.addEventListener('click', async () => {
  const active = account;
  if (!active) return;
  signOut.disabled = true;
  try {
    await sessionCommand({ action: 'logout', key: active.key });
    if (account?.key === active.key) renderAccount(undefined);
  } catch {
    if (account?.key === active.key) showWorkspaceError('Could not sign out. Please try again.');
    else if (!account) setStatus('Signed out of the extension. TINA could not confirm sign-out on the server.', true);
  } finally {
    signOut.disabled = false;
    if (!account) signIn.focus();
  }
});

function applyTheme(saved: unknown): void {
  const dark = saved === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  themeSwitch.setAttribute('aria-checked', String(dark));
  themeSwitch.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
  document.querySelectorAll<HTMLImageElement>('[data-theme-logo]').forEach(logo => {
    logo.src = dark ? 'assets/tina-light.svg' : 'assets/tina-dark.svg';
  });
}

themeSwitch.addEventListener('click', async () => {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  themeSwitch.disabled = true;
  try {
    await chrome.storage.local.set({ theme });
    applyTheme(theme);
  } catch {
    showWorkspaceError('Could not save the theme. Please try again.');
  } finally { themeSwitch.disabled = false; }
});

void chrome.storage.local.get([ACCOUNT_KEY, 'terminalUrl', 'botGatewayUrl', 'theme']).then(values => {
  applyTheme(values.theme);
  terminal = resolveEndpoint(values.terminalUrl, DEFAULT_TERMINAL);
  gateway = resolveEndpoint(values.botGatewayUrl, DEFAULT_GATEWAY);
  const signInNote = document.querySelector<HTMLElement>('#signInNote');
  if (signInNote && isLoopbackEndpoint(terminal)) {
    signInNote.textContent = `Local server: ${terminal}`;
  }
  renderAccount(values[ACCOUNT_KEY]);
  signIn.disabled = false;
}).catch(() => setStatus('Could not load TINA settings. Reopen the extension to try again.', true));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[ACCOUNT_KEY]) renderAccount(changes[ACCOUNT_KEY].newValue);
  if (changes.theme) applyTheme(changes.theme.newValue);
});
window.addEventListener('pagehide', () => { clearSkeletonHideTimer(); request?.abort(); }, { once: true });
