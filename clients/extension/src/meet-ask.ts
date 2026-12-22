// Lucian UX/UI Prompt #452 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#452
import { botFetch, type BotConnection } from './bot-transcript';

interface Source {
  id: string;
  kind: 'transcript' | 'document';
  quote: string;
  segment_id?: string;
  speaker_name?: string;
  start_ms?: number;
  path?: string;
  meeting_title?: string;
  meeting_id?: number;
}

interface Answer {
  id: string;
  question: string;
  claims: { text: string; source_ids: string[] }[];
  sources: Source[];
  stale: boolean;
  saved_path: string | null;
  coverage?: { selected: number; available: number; bounded: boolean };
  catch_up_window?: CatchUpWindow;
  meeting_ids?: number[];
  reply_to?: string;
  assistant?: boolean;
}

interface CatchUpWindow {
  start_ms: number;
  end_ms: number;
  confirmed_through_ms: number | null;
  boundary_omitted: boolean;
}

interface Knowledge {
  answers: Answer[];
  documents: { path: string; title: string }[];
  segment_count: number;
}

class AskError extends Error {
  constructor(message: string, readonly status: number, readonly suppressReload = false) { super(message); }
}

async function knowledgeRequest<T>(config: BotConnection, meetingId: number, signal: AbortSignal,
  action: '' | '/ask' | `/answers/${string}/apply` = '',
  body?: { question: string; documents?: string[]; notes_preview?: true; reply_to?: string; assistant?: true; catch_up?: true }): Promise<T> {
  const path = `/agent/workspace/meeting-knowledge/${meetingId}${action}`;
  const response = await botFetch(config, path, {
    method: action ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.any([signal, AbortSignal.timeout(action === '/ask' ? 180000 : 20000)]),
  });
  const value = await response.json().catch(() => null);
  if (!response.ok) {
    let message = typeof value?.detail === 'string' ? value.detail.slice(0, 300) : 'Ask TINA gặp lỗi. Hãy thử lại.';
    let suppressReload = false;
    if (response.status === 401 || response.status === 403)
      message = 'Kiểm tra phiên TINA và quyền truy cập cuộc họp.';
    else if (response.status === 404)
      message = 'Ask TINA chưa khả dụng. Kiểm tra quyền cuộc họp hoặc cập nhật cổng TINA.';
    else if (body?.assistant && response.status === 422)
      message = 'Hãy cập nhật Agent API TINA để dùng Chat Assistant trong cuộc họp.';
    else if (body?.reply_to && response.status === 422)
      message = 'Hãy cập nhật Agent API TINA để dùng Hỏi tiếp.';
    else if (body?.notes_preview && response.status === 422)
      message = 'Hãy cập nhật Agent API TINA để tạo bản tóm tắt Notes.';
    else if (body?.notes_preview && value?.detail === 'No confirmed transcript yet')
      message = 'Chưa có transcript đã xác nhận. Hãy chờ TINA Bot lưu lời nói.';
    else if (body?.notes_preview && value?.detail === 'Transcript changed. Generate notes again.')
      message = 'Transcript đã thay đổi trong lúc tạo. Hãy tạo lại bản tóm tắt.';
    else if (value?.detail?.code === 'catch_up_no_transcript') {
      message = 'Chưa có transcript đã xác nhận trong 60 giây qua.';
      suppressReload = true;
    } else if (value?.detail?.code === 'catch_up_clock_unavailable') {
      message = 'Không xác định được mốc thời gian để bắt kịp.';
      suppressReload = true;
    } else if (value?.detail?.code === 'reply_to_stale')
      message = 'Nguồn của câu trả lời trước đã thay đổi. Hãy bỏ ngữ cảnh và hỏi lại.';
    else if (value?.detail?.code === 'reply_to_unavailable')
      message = 'Câu trả lời đã chọn không còn dùng được để hỏi tiếp. Hãy chọn câu khác hoặc bỏ ngữ cảnh.';
    else if (response.status === 409 && action === '/ask' && value?.detail === 'No confirmed transcript or selected documents yet')
      message = 'Chưa có transcript đã xác nhận. Hãy đợi TINA ghi nhận lời nói hoặc chọn tài liệu liên quan.';
    throw new AskError(message, response.status, suppressReload);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Gateway không trả về dữ liệu Ask TINA.');
  if (body?.reply_to && value.reply_to !== body.reply_to)
    throw new Error('Agent API chưa xác nhận ngữ cảnh hỏi tiếp. Hãy cập nhật Agent API TINA.');
  if (body?.assistant && value.assistant !== true)
    throw new Error('Agent API chưa xác nhận Chat Assistant cho cuộc họp này.');
  return value as T;
}

export function requestNotesPreview(config: BotConnection, meetingId: number, signal: AbortSignal): Promise<unknown> {
  return knowledgeRequest(config, meetingId, signal, '/ask', { question: 'Tóm tắt cuộc họp', notes_preview: true });
}

const wallTime = (ms: number) => new Date(ms).toLocaleTimeString('vi-VN');

function confirmedThrough(ms: number | null | undefined): string {
  return ms != null && Number.isFinite(ms) ? ` Transcript đã xác nhận đến ${wallTime(ms)}.` : '';
}

function line<K extends keyof HTMLElementTagNameMap>(tag: K, copy: string, className?: string) {
  const element = document.createElement(tag);
  element.textContent = copy;
  if (className) element.className = className;
  return element;
}

function sourceLabel(source: Source): string {
  if (source.kind === 'document') return source.path || 'Tài liệu';
  const ms = source.start_ms;
  const seconds = Math.max(0, Math.floor((ms ?? 0) / 1000));
  const time = ms == null || !Number.isFinite(ms) ? '' : ms >= 1e12
    ? new Date(ms).toLocaleTimeString('vi-VN')
    : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  return [source.meeting_title, source.speaker_name || 'Transcript', time].filter(Boolean).join(' · ');
}

export interface MeetAskOptions {
  onJumpToSegment?: (segmentId: string, button: HTMLButtonElement, onError: (message: string) => void) => Promise<void> | void;
}

type AskBody = { question: string; documents?: string[]; reply_to?: string; assistant?: true; catch_up?: true };

type SvgShape = { tag: 'path'; d: string } | { tag: 'rect'; x: string; y: string; width: string; height: string; rx: string };

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_COPY: readonly SvgShape[] = [
  { tag: 'rect', x: '8.5', y: '8.5', width: '11', height: '11', rx: '2.5' },
  { tag: 'path', d: 'M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2' },
];
const ICON_CHECK: readonly SvgShape[] = [
  { tag: 'path', d: 'M5.5 12.5l4.2 4.2L18.5 8' },
];
const ICON_CHEVRON: readonly SvgShape[] = [
  { tag: 'path', d: 'm6 9 6 6 6-6' },
];
const ICON_BOOKMARK: readonly SvgShape[] = [
  { tag: 'path', d: 'M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5v16l-6-3.8-6 3.8z' },
];

function appendSvgShapes(svg: SVGSVGElement, shapes: readonly SvgShape[]): void {
  const nodes = shapes.map(shape => {
    const el = document.createElementNS(SVG_NS, shape.tag);
    if (shape.tag === 'path') {
      el.setAttribute('d', shape.d);
    } else {
      el.setAttribute('x', shape.x);
      el.setAttribute('y', shape.y);
      el.setAttribute('width', shape.width);
      el.setAttribute('height', shape.height);
      el.setAttribute('rx', shape.rx);
    }
    return el;
  });
  svg.replaceChildren(...nodes);
}

function svgIcon(shapes: readonly SvgShape[]): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  appendSvgShapes(svg, shapes);
  return svg;
}

async function copyPlainText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  try {
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', '');
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    document.body.append(helper);
    helper.select();
    const ok = document.execCommand('copy');
    helper.remove();
    return ok;
  } catch {
    return false;
  }
}

export function createMeetAsk(options: MeetAskOptions = {}) {
  const form = document.getElementById('askForm') as HTMLFormElement;
  const question = document.getElementById('askQuestion') as HTMLTextAreaElement;
  const composer = question.parentElement!;
  const send = document.getElementById('askSend') as HTMLButtonElement;
  const reload = document.getElementById('askReload') as HTMLButtonElement;
  const status = document.getElementById('askStatus')!;
  const feed = document.getElementById('askFeed')!;
  const answers = document.getElementById('askAnswers')!;
  const welcome = document.getElementById('askWelcome')!;
  const prompts = document.querySelectorAll<HTMLButtonElement>('#askPrompts button');
  const documents = document.getElementById('askDocuments') as HTMLDetailsElement;
  const choices = document.getElementById('askDocumentChoices')!;
  const newQuestion = document.getElementById('askNewQuestion') as HTMLButtonElement;
  const ambientGlow = document.getElementById('askAmbientGlow');
  let context: { config: BotConnection; meetingId: number; lifetime: AbortController } | null = null;
  let replyTo: Pick<Answer, 'id'> | null = null;
  let ready = false;
  let busy = false;
  let activeAskAbort: AbortController | null = null;
  let elapsedTimer: ReturnType<typeof setInterval> | undefined;
  let lastSegmentCount = 0;
  let lastSourceRefreshAt = 0;
  let refreshingSources = false;
  let drawerSeq = 0;
  const SOURCE_REFRESH_COOLDOWN_MS = 4000;

  function resizeQuestion() {
    const fallbackMax = typeof window !== 'undefined' && window.innerHeight <= 360 ? 56 : 96;
    let maxH = fallbackMax;
    if (typeof getComputedStyle === 'function') {
      const parsed = Number.parseFloat(getComputedStyle(question).maxHeight);
      if (Number.isFinite(parsed) && parsed > 0) maxH = parsed;
    }
    question.style.height = 'auto';
    if (!question.value) {
      question.style.height = '';
      return;
    }
    question.style.height = `${Math.min(Math.max(question.scrollHeight, 24), maxH)}px`;
  }

  function stopElapsedTimer() {
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = undefined;
    }
  }

  function canFollow(answer: Answer | undefined) {
    return !!answer && !answer.stale && answer.claims.length > 0 && /^[0-9a-f]{32}$/.test(answer.id)
      && !answer.meeting_ids?.length && answer.sources.length > 0
      && answer.sources.every(source => (source.kind === 'transcript' || (answer.assistant && source.kind === 'document'))
        && (source.meeting_id == null || source.meeting_id === context?.meetingId));
  }

  function showStatus(copy: string, error = false, announceOnly = false) {
    status.textContent = copy;
    status.hidden = !copy;
    status.dataset.error = String(error);
    status.classList.toggle('visually-hidden', announceOnly);
  }

  function syncForm() {
    const canStop = !!activeAskAbort && busy;
    const wasDisabled = send.disabled;
    question.disabled = !ready;
    if (canStop) {
      send.type = 'button';
      send.dataset.mode = 'stop';
      send.disabled = false;
      send.setAttribute('aria-label', 'Dừng câu hỏi');
      send.title = 'Dừng câu hỏi';
    } else {
      send.type = 'submit';
      send.dataset.mode = 'send';
      send.disabled = !ready || busy || !question.value.trim();
      send.setAttribute('aria-label', 'Gửi câu hỏi');
      send.title = 'Gửi câu hỏi';
    }
    if (!canStop && wasDisabled && !send.disabled && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      send.animate([
        { transform: 'scale(1)' }, { transform: 'scale(.86)', offset: .35 },
        { transform: 'scale(1.06)', offset: .7 }, { transform: 'scale(1)' },
      ], { duration: 460, easing: 'ease-out' });
    }
    newQuestion.disabled = !replyTo || busy;
    documents.hidden = choices.childElementCount === 0;
    reload.disabled = busy;
    welcome.hidden = !ready || busy || answers.childElementCount > 0 || !reload.hidden;
    for (const prompt of prompts) {
      const waitTranscript = prompt.dataset.catchUp === 'true' && lastSegmentCount === 0;
      prompt.disabled = busy || waitTranscript;
      if (waitTranscript) prompt.title = 'Chờ transcript đã xác nhận.';
      else prompt.removeAttribute('title');
    }
    form.setAttribute('aria-busy', String(busy));
    if (ambientGlow) {
      ambientGlow.dataset.mode = answers.childElementCount > 0 ? 'quiet' : 'idle';
      if (busy) ambientGlow.dataset.active = 'true';
      else delete ambientGlow.dataset.active;
    }
    const checked = choices.querySelectorAll('input:checked').length;
    for (const option of choices.querySelectorAll('input')) option.disabled = checked >= 8 && !option.checked;
  }

  function clearResults() {
    ready = false;
    replyTo = null;
    lastSegmentCount = 0;
    lastSourceRefreshAt = 0;
    refreshingSources = false;
    answers.replaceChildren();
    choices.replaceChildren();
    documents.hidden = true;
    documents.open = false;
  }

  function renderFailedCard(target: HTMLElement, message: string, retry?: () => void) {
    target.closest('.ask-answer')?.classList.add('ask-failed');
    const failure = line('p', message, 'ask-status');
    failure.dataset.error = 'true';
    const nodes: HTMLElement[] = [failure];
    if (retry) {
      const retryBtn = line('button', 'Thử lại', 'button ask-retry-btn');
      retryBtn.type = 'button';
      retryBtn.onclick = retry;
      nodes.push(retryBtn);
    }
    target.replaceChildren(...nodes);
  }

  async function run(
    message: string,
    task: (room: NonNullable<typeof context>, signal: AbortSignal) => Promise<void>,
    opts?: { pending?: HTMLElement; cancellable?: boolean; onRetry?: () => void },
  ) {
    const room = context;
    if (!room || busy) return;
    busy = true;
    const reqAbort = opts?.cancellable ? new AbortController() : null;
    activeAskAbort = reqAbort;
    const combinedSignal = reqAbort
      ? AbortSignal.any([room.lifetime.signal, reqAbort.signal])
      : room.lifetime.signal;
    form.classList.toggle('is-gen', !!opts?.pending);
    reload.hidden = true;
    syncForm();
    showStatus(message, false, !!opts?.pending);
    try {
      await task(room, combinedSignal);
    } catch (error) {
      if (room.lifetime.signal.aborted) return;
      const userStopped = !!reqAbort?.signal.aborted;
      if (!userStopped && error instanceof AskError && [401, 403, 404].includes(error.status)) clearResults();
      const failureText = userStopped
        ? 'Đã dừng.'
        : error instanceof TypeError || error instanceof DOMException
          ? 'Không nhận được phản hồi từ TINA. Tải lại để kiểm tra lịch sử trước khi gửi lại.'
          : error instanceof Error ? error.message : 'Ask TINA gặp lỗi.';
      if (opts?.pending?.isConnected) {
        renderFailedCard(opts.pending, failureText, opts.onRetry);
        showStatus(failureText, !userStopped, true);
      } else showStatus(failureText, !userStopped);
      const suppressReload = userStopped || (error instanceof AskError && error.suppressReload);
      if (!suppressReload) reload.hidden = false;
    } finally {
      stopElapsedTimer();
      if (activeAskAbort === reqAbort) activeAskAbort = null;
      if (context === room) {
        busy = false;
        form.classList.remove('is-gen');
        syncForm();
      }
    }
  }

  function createTurn(text: string) {
    const card = line('article', '', 'ask-answer');
    const reply = line('div', '', 'ask-reply');
    card.append(line('h2', text, 'ask-question'), reply);
    return { card, reply };
  }

  function answerCard(answer: Answer) {
    const { card, reply } = createTurn(answer.question);
    if (answer.stale) reply.append(line('p', 'Nguồn đã thay đổi. Hãy hỏi lại trước khi dùng câu trả lời.', 'note-stale'));
    if (!answer.claims.length) reply.append(line('p', 'Chưa có đủ nguồn để trả lời câu hỏi này.'));

    const sourceMap = new Map(answer.sources.map(source => [source.id, source]));
    const orderedSources: Source[] = [];
    const sourceIndex = new Map<string, number>();
    const registerSource = (id: string): number | null => {
      const existing = sourceIndex.get(id);
      if (existing != null) return existing;
      const src = sourceMap.get(id);
      if (!src) return null;
      const idx = orderedSources.length + 1;
      orderedSources.push(src);
      sourceIndex.set(id, idx);
      return idx;
    };

    // Build collapsible SourcesBar drawer lazily toggled by chip or inline [n] citations.
    let drawer: (HTMLElement & { inert?: boolean }) | null = null;
    let sourcesToggle: HTMLButtonElement | null = null;
    const sourceNodes = new Map<number, HTMLElement>();
    const setSourcesOpen = (open: boolean) => {
      if (!drawer || !sourcesToggle) return;
      drawer.classList.toggle('is-open', open);
      drawer.inert = !open;
      drawer.setAttribute('aria-hidden', String(!open));
      sourcesToggle.setAttribute('aria-expanded', String(open));
    };
    const scrollToSourceItem = (item: HTMLElement, wasOpen: boolean) => {
      const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
      const runScroll = () => {
        if (!item.isConnected) return;
        item.classList.remove('is-flash');
        void item.offsetWidth;
        item.classList.add('is-flash');
        item.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
        setTimeout(() => {
          if (item.isConnected) item.classList.remove('is-flash');
        }, 1100);
      };
      if (wasOpen || reduced || !drawer) {
        runScroll();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        drawer?.removeEventListener('transitionend', onEnd);
        runScroll();
      };
      const onEnd = (ev: Event) => {
        if (ev.target === drawer && (ev as TransitionEvent).propertyName === 'grid-template-rows') finish();
      };
      drawer.addEventListener('transitionend', onEnd);
      setTimeout(finish, 300);
    };

    for (const claim of answer.claims) {
      const group = line('div', '', 'ask-claim');
      const p = line('p', claim.text);
      for (const id of new Set(claim.source_ids)) {
        const idx = registerSource(id);
        if (idx == null) continue;
        const chip = line('button', String(idx), 'ask-cite-chip');
        chip.type = 'button';
        chip.setAttribute('aria-label', `Mở nguồn ${idx}`);
        chip.onclick = () => {
          const wasOpen = !!drawer?.classList.contains('is-open');
          setSourcesOpen(true);
          const item = sourceNodes.get(idx);
          if (item) scrollToSourceItem(item, wasOpen);
        };
        p.append(chip);
      }
      group.append(p);
      reply.append(group);
    }

    if (answer.coverage?.bounded) reply.append(line('p', `Đã đối chiếu ${answer.coverage.selected}/${answer.coverage.available} đoạn nguồn.`, 'ask-status'));
    if (answer.catch_up_window) {
      const window = answer.catch_up_window;
      reply.append(line('p', `${wallTime(window.start_ms)}–${wallTime(window.end_ms)}.` +
        confirmedThrough(window.confirmed_through_ms) +
        (window.boundary_omitted ? ' Đoạn vắt qua mép thời gian được bỏ qua.' : ''), 'ask-status'));
    }

    const actionsRow = line('div', '', 'ask-actions');

    if (orderedSources.length > 0) {
      const drawerId = `ask-sources-${++drawerSeq}`;
      sourcesToggle = line('button', `${orderedSources.length} nguồn`, 'ask-sources-toggle');
      sourcesToggle.type = 'button';
      sourcesToggle.setAttribute('aria-expanded', 'false');
      sourcesToggle.setAttribute('aria-controls', drawerId);
      sourcesToggle.append(svgIcon(ICON_CHEVRON));
      sourcesToggle.onclick = () => setSourcesOpen(sourcesToggle!.getAttribute('aria-expanded') !== 'true');
      actionsRow.append(sourcesToggle);

      drawer = line('div', '', 'ask-sources-drawer') as HTMLElement & { inert?: boolean };
      drawer.id = drawerId;
      drawer.inert = true;
      drawer.setAttribute('aria-hidden', 'true');
      const inner = line('div', '', 'ask-sources-inner');
      const list = line('div', '', 'ask-sources-list');
      orderedSources.forEach((source, pos) => {
        const idx = pos + 1;
        const item = line('div', '', 'ask-source-item');
        const head = line('div', '', 'ask-source-head');
        head.append(line('span', String(idx), 'ask-source-idx'), line('span', sourceLabel(source), 'ask-source-meta'));
        const canJump = !!options.onJumpToSegment
          && source.kind === 'transcript'
          && typeof source.segment_id === 'string'
          && source.segment_id.trim().length > 0
          && (source.meeting_id == null || source.meeting_id === context?.meetingId);
        if (canJump) {
          const jump = line('button', 'Xem ↗', 'ask-source-jump');
          jump.type = 'button';
          jump.title = 'Nhảy tới dòng Transcript';
          jump.onclick = () => void options.onJumpToSegment?.(
            source.segment_id!,
            jump,
            message => showStatus(message, true),
          );
          head.append(jump);
        }
        item.append(head, line('blockquote', source.quote));
        list.append(item);
        sourceNodes.set(idx, item);
      });
      inner.append(list);
      drawer.append(inner);
    }

    const plainText = answer.claims.map(claim => claim.text).filter(Boolean).join('\n\n');
    if (plainText) {
      const copyBtn = line('button', '', 'ask-action-btn');
      copyBtn.type = 'button';
      copyBtn.setAttribute('aria-label', 'Sao chép câu trả lời');
      copyBtn.title = 'Sao chép';
      const copyIcon = svgIcon(ICON_COPY);
      const copyLabel = line('span', 'Copy');
      copyBtn.append(copyIcon, copyLabel);
      let copyReset: ReturnType<typeof setTimeout> | undefined;
      copyBtn.onclick = async () => {
        const ok = await copyPlainText(plainText);
        if (!ok) {
          showStatus('Không sao chép được. Hãy bôi đen và copy thủ công.', true, true);
          return;
        }
        copyBtn.classList.add('is-copied');
        appendSvgShapes(copyIcon, ICON_CHECK);
        copyLabel.textContent = 'Đã copy';
        showStatus('Đã sao chép câu trả lời.', false, true);
        if (copyReset) clearTimeout(copyReset);
        copyReset = setTimeout(() => {
          if (!copyBtn.isConnected) return;
          copyBtn.classList.remove('is-copied');
          appendSvgShapes(copyIcon, ICON_COPY);
          copyLabel.textContent = 'Copy';
        }, 1600);
      };
      actionsRow.append(copyBtn);
    }

    let savePanel: HTMLElement | null = null;
    if (answer.saved_path) {
      actionsRow.append(line('span', 'Đã lưu Wiki', 'ask-saved-badge'));
    } else if (!answer.stale && answer.claims.length && /^[0-9a-f]{32}$/.test(answer.id)) {
      const saveBtn = line('button', '', 'ask-action-btn is-save');
      saveBtn.type = 'button';
      saveBtn.append(svgIcon(ICON_BOOKMARK), line('span', 'Lưu Wiki'));
      savePanel = line('div', '', 'ask-save-confirm');
      savePanel.hidden = true;
      const confirmActions = line('div', '', 'ask-confirm');
      const confirm = line('button', 'Xác nhận lưu', 'button primary');
      confirm.type = 'button';
      const cancel = line('button', 'Hủy', 'button');
      cancel.type = 'button';
      cancel.onclick = () => { savePanel!.hidden = true; saveBtn.focus(); };
      confirm.onclick = () => void run('Đang lưu vào Wiki…', async (room, signal) => {
        const result = await knowledgeRequest<{ path: string }>(room.config, room.meetingId,
          signal, `/answers/${answer.id}/apply`);
        if (signal.aborted) return;
        if (!result.path) throw new Error('TINA chưa xác nhận đã lưu trang Wiki.');
        card.replaceWith(answerCard({ ...answer, saved_path: result.path }));
        showStatus('Đã lưu vào Wiki.', false, true);
      });
      confirmActions.append(confirm, cancel);
      savePanel.append(line('p', 'Tạo trang Wiki mới từ câu trả lời và các nguồn trên.'), confirmActions);
      saveBtn.onclick = () => { savePanel!.hidden = !savePanel!.hidden; };
      actionsRow.append(saveBtn);
    }

    if (actionsRow.childElementCount > 0) reply.append(actionsRow);
    if (savePanel) reply.append(savePanel);
    if (drawer) reply.append(drawer);
    return card;
  }

  function renderDocumentChoices(docs: Knowledge['documents']) {
    const checked = new Set(Array.from(choices.querySelectorAll<HTMLInputElement>('input:checked'), option => option.value));
    choices.replaceChildren(...docs.map(doc => {
      const label = line('label', '');
      const option = line('input', '');
      option.type = 'checkbox';
      option.value = doc.path;
      option.checked = checked.has(doc.path);
      label.append(option, ' ' + doc.title);
      return label;
    }));
  }

  function load() {
    void run('Đang tải nguồn cuộc họp…', async (room, signal) => {
      const data = await knowledgeRequest<Knowledge>(room.config, room.meetingId, signal);
      if (signal.aborted) return;
      if (!Array.isArray(data.answers) || !Array.isArray(data.documents)) throw new Error('Dữ liệu Ask TINA không hợp lệ.');
      lastSegmentCount = typeof data.segment_count === 'number' ? data.segment_count : 0;
      const followLatest = !ready || feed.scrollHeight - feed.clientHeight - feed.scrollTop < 24;
      if (!ready && canFollow(data.answers[0])) replyTo = data.answers[0];
      answers.replaceChildren(...data.answers.slice().reverse().map(answerCard));
      if (data.answers.length) welcome.hidden = true;
      if (followLatest) feed.scrollTop = feed.scrollHeight;
      renderDocumentChoices(data.documents);
      ready = true;
      showStatus(lastSegmentCount ? '' : 'Đang chờ transcript đã xác nhận.');
    });
  }

  // Non-destructive metadata refresh when the first confirmed segments arrive:
  // never wipes `answers` (preserves stopped/failed cards with inline Retry).
  async function refreshSources() {
    const room = context;
    if (!room || !ready || busy || refreshingSources || lastSegmentCount > 0) return;
    const now = Date.now();
    if (now - lastSourceRefreshAt < SOURCE_REFRESH_COOLDOWN_MS) return;
    lastSourceRefreshAt = now;
    refreshingSources = true;
    try {
      const data = await knowledgeRequest<Knowledge>(room.config, room.meetingId, room.lifetime.signal);
      if (room.lifetime.signal.aborted || context !== room) return;
      if (!Array.isArray(data.documents)) return;
      const nextCount = typeof data.segment_count === 'number' ? data.segment_count : 0;
      lastSegmentCount = nextCount;
      renderDocumentChoices(data.documents);
      if (!busy && nextCount > 0 && status.textContent === 'Đang chờ transcript đã xác nhận.') {
        showStatus('');
      }
      syncForm();
    } catch {
      // Quiet retry on next confirmed transcript poll tick after cooldown.
    } finally {
      if (context === room) refreshingSources = false;
    }
  }

  reload.onclick = load;
  newQuestion.onclick = () => {
    replyTo = null;
    syncForm();
    question.focus();
  };
  choices.addEventListener('change', () => {
    replyTo = null;
    syncForm();
  });
  question.addEventListener('input', () => {
    resizeQuestion();
    syncForm();
  });
  for (const prompt of prompts) prompt.onclick = () => {
    if (prompt.dataset.catchUp === 'true') {
      dispatchAsk('Bắt kịp 60 giây', { question: 'Bắt kịp 60 giây', catch_up: true }, false);
      return;
    }
    question.value = prompt.textContent || '';
    resizeQuestion();
    question.focus();
    syncForm();
  };
  question.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!send.disabled && send.dataset.mode !== 'stop') form.requestSubmit();
  });
  send.addEventListener('click', () => {
    if (send.dataset.mode === 'stop' && activeAskAbort) {
      activeAskAbort.abort();
    }
  });

  function dispatchAsk(displayText: string, body: AskBody, animateFly: boolean) {
    if (!context || !ready || busy || !displayText.trim() || displayText.length > 2000) return;
    const pendingText = 'TINA đang trả lời…';
    const { card, reply } = createTurn(displayText);
    const pending = line('p', pendingText, 'ask-pending');
    const elapsed = line('span', '0s', 'ask-elapsed');
    pending.prepend(line('span', '', 'ask-spinner'));
    pending.append(elapsed);
    reply.append(pending);
    answers.querySelector('.ask-failed')?.remove();
    answers.append(card);
    welcome.hidden = true;
    if (animateFly && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const fly = line('div', question.value, 'u452-fly');
      fly.setAttribute('aria-hidden', 'true');
      fly.style.height = `${question.clientHeight}px`;
      composer.append(fly);
      fly.scrollTop = question.scrollTop;
      const motion = fly.animate([
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: 'translateY(-22px) scale(.97)' },
      ], { duration: 420, easing: 'cubic-bezier(.3,.6,.3,1)', fill: 'forwards' });
      motion.onfinish = () => fly.remove();
    }
    if (animateFly) {
      question.value = '';
      resizeQuestion();
      question.focus({ preventScroll: true });
    }
    feed.scrollTop = feed.scrollHeight;
    const startedAt = Date.now();
    stopElapsedTimer();
    elapsedTimer = setInterval(() => {
      elapsed.textContent = `${Math.max(0, Math.floor((Date.now() - startedAt) / 1000))}s`;
    }, 1000);

    void run(pendingText, async (room, signal) => {
      let answer: Answer;
      try {
        answer = await knowledgeRequest<Answer>(room.config, room.meetingId, signal, '/ask', body);
      } catch (error) {
        if (animateFly && !room.lifetime.signal.aborted && !question.value) {
          question.value = displayText;
          resizeQuestion();
        }
        throw error;
      }
      if (signal.aborted) return;
      const followLatest = feed.scrollHeight - feed.clientHeight - feed.scrollTop < 24;
      card.replaceWith(answerCard(answer));
      replyTo = canFollow(answer) ? answer : null;
      showStatus('TINA đã trả lời.', false, true);
      if (followLatest) feed.scrollTop = feed.scrollHeight;
    }, {
      pending: reply,
      cancellable: true,
      onRetry: () => {
        if (busy || !context || !ready) return;
        dispatchAsk(displayText, body, false);
      },
    });
  }

  function submitQuestion() {
    const text = question.value.trim();
    if (!context || !ready || busy || !text || text.length > 2000) return;
    const parent = replyTo;
    const body: AskBody = parent
      ? { question: text, reply_to: parent.id, assistant: true }
      : { question: text, assistant: true, documents: Array.from(choices.querySelectorAll<HTMLInputElement>('input:checked'), option => option.value) };
    dispatchAsk(text, body, true);
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    submitQuestion();
  });

  function reset() {
    stopElapsedTimer();
    activeAskAbort?.abort();
    activeAskAbort = null;
    context?.lifetime.abort();
    context = null;
    busy = false;
    form.classList.remove('is-gen');
    composer.querySelector('.u452-fly')?.remove();
    question.value = '';
    resizeQuestion();
    clearResults();
    reload.hidden = true;
    showStatus('Gửi TINA Bot để bắt đầu hỏi về cuộc họp.');
    syncForm();
  }

  return {
    reset,
    open(config: BotConnection, meetingId: number) {
      if (context?.meetingId !== meetingId) {
        reset();
        context = { config, meetingId, lifetime: new AbortController() };
      }
      load();
    },
    onConfirmedTranscript() {
      void refreshSources();
    },
  };
}
