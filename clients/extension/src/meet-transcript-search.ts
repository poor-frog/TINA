// Lucian UX/UI Prompt #429 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#429

export interface TranscriptSearchRow {
  id: string;
  text: string;
  speaker: string;
  timestamp: string;
}

const fold = (text: string) => text.normalize('NFD').toLowerCase().replace(/\p{M}/gu, '').replace(/đ/g, 'd');

export function findTranscriptMatches(rows: Iterable<TranscriptSearchRow>, value: string): TranscriptSearchRow[] {
  const query = fold(value.trim());
  if (!query) return [];
  const matches = new Map<string, TranscriptSearchRow>();
  for (const row of rows) {
    if (matches.has(row.id) || (!fold(row.text).includes(query) && !fold(row.speaker).includes(query))) continue;
    matches.set(row.id, row);
    if (matches.size === 4) break;
  }
  return [...matches.values()];
}

const timeLabel = new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

function highlight(parent: HTMLElement, value: string, query: string, excerpt = false): void {
  const original = value.normalize('NFC');
  const match = fold(original).indexOf(query);
  if (match === -1) { parent.textContent = original; return; }
  let start = 0, end = 0, offset = 0;
  for (const letter of original) {
    if (offset <= match) start = end;
    offset += fold(letter).length;
    end += letter.length;
    if (offset >= match + query.length) break;
  }
  const contextStart = excerpt && start > 12 ? original.lastIndexOf(' ', start - 12) + 1 : 0;
  const mark = document.createElement('mark');
  mark.textContent = original.slice(start, end);
  parent.append((contextStart ? '…' : '') + original.slice(contextStart, start), mark, original.slice(end));
}

export function createTranscriptSearch(
  root: HTMLElement,
  rows: () => Iterable<TranscriptSearchRow>,
  focusSegment: (id: string) => boolean,
) {
  const input = root.querySelector<HTMLInputElement>('.u429-in')!;
  const dropdown = root.querySelector<HTMLElement>('.u429-dd')!;
  const listbox = root.querySelector<HTMLElement>('.u429-lb')!;
  const pill = root.querySelector<HTMLElement>('.u429-pill')!;
  const live = root.querySelector<HTMLElement>('.u429-live')!;
  const shortcut = root.querySelector<HTMLElement>('.u429-kb')!;
  shortcut.textContent = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘K' : 'Ctrl K';
  input.setAttribute('aria-keyshortcuts', 'Meta+K Control+K');
  let matches: TranscriptSearchRow[] = [];
  let active = -1;
  let rendered = '';

  function setOpen(open: boolean) {
    root.classList.toggle('is-open', open);
    input.setAttribute('aria-expanded', String(open));
    dropdown.inert = !open;
    if (!open) {
      input.removeAttribute('aria-activedescendant');
      live.textContent = '';
    }
  }

  function paint(scroll: boolean) {
    const option = active < 0 ? undefined : listbox.children[active] as HTMLElement | undefined;
    Array.from(listbox.children).forEach((row, index) => {
      if (row.getAttribute('role') === 'option') row.setAttribute('aria-selected', String(index === active));
    });
    pill.style.setProperty('--py', `${Math.max(0, active) * 40}px`);
    pill.style.setProperty('--po', option ? '1' : '0');
    if (!option) { input.removeAttribute('aria-activedescendant'); return; }
    input.setAttribute('aria-activedescendant', option.id);
    if (scroll) option.scrollIntoView({ block: 'nearest' });
  }

  function render(preserve = false) {
    const query = fold(input.value.trim());
    if (!query || input.disabled) { setOpen(false); return; }
    const selectedId = preserve ? matches[active]?.id : undefined;
    const next = findTranscriptMatches(rows(), query);
    const signature = JSON.stringify([query, next]);
    if (preserve && signature === rendered) return;
    rendered = signature;
    matches = next;
    active = matches.length ? Math.max(0, matches.findIndex(row => row.id === selectedId)) : -1;
    const options = matches.map((row, index) => {
      const option = document.createElement('div');
      option.className = 'u429-o';
      option.id = `${listbox.id}-${index}`;
      option.setAttribute('role', 'option');
      option.style.setProperty('--i', String(index));
      const icon = document.createElement('span');
      icon.className = 'u429-ic is-av';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = Array.from(row.speaker)[0]?.toUpperCase() || '?';
      const copy = document.createElement('span');
      copy.className = 'u429-copy';
      const snippet = document.createElement('span');
      snippet.className = 'u429-t';
      highlight(snippet, row.text, query, true);
      const speaker = document.createElement('span');
      speaker.className = 'u429-speaker';
      highlight(speaker, row.speaker || 'Người nói chưa xác định', query);
      copy.append(snippet, speaker);
      const time = document.createElement('span');
      time.className = 'u429-m';
      const timestamp = Date.parse(row.timestamp);
      time.textContent = Number.isFinite(timestamp) ? timeLabel.format(timestamp) : '';
      const enter = document.createElement('span');
      enter.className = 'u429-en';
      enter.setAttribute('aria-hidden', 'true');
      enter.textContent = '↵';
      option.append(icon, copy, time, enter);
      return option;
    });
    const empty = 'Không tìm thấy đoạn transcript.';
    if (!options.length) {
      const note = document.createElement('div');
      note.className = 'u429-no';
      note.setAttribute('role', 'presentation');
      note.textContent = empty;
      options.push(note);
    }
    listbox.replaceChildren(...options);
    setOpen(true);
    if (!preserve) dropdown.scrollTop = 0;
    paint(false);
    live.textContent = matches.length ? `Đang hiển thị ${matches.length} kết quả.` : empty;
  }

  function choose(index: number) {
    const row = matches[index];
    if (!row) return;
    setOpen(false);
    if (!focusSegment(row.id)) render();
  }

  input.addEventListener('input', event => { if (!(event as InputEvent).isComposing) render(); });
  input.addEventListener('compositionend', () => render());
  input.addEventListener('focus', () => render());
  input.addEventListener('click', () => { if (!root.classList.contains('is-open')) render(); });
  input.addEventListener('keydown', event => {
    if (event.isComposing) return;
    const open = root.classList.contains('is-open');
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && input.value.trim()) {
      event.preventDefault();
      if (!open) { render(); return; }
      if (matches.length) {
        active = (active + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
        paint(true);
      }
    } else if (event.key === 'Enter' && open && active >= 0) {
      event.preventDefault();
      choose(active);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
  });
  function optionIndex(event: Event): number {
    const option = (event.target as Element).closest('[role="option"]');
    return Array.from(listbox.children).findIndex(row => row === option);
  }
  dropdown.addEventListener('mousedown', event => event.preventDefault());
  listbox.addEventListener('pointermove', event => {
    const index = optionIndex(event);
    if (index >= 0 && index !== active) { active = index; paint(false); }
  });
  listbox.addEventListener('click', event => choose(optionIndex(event)));
  root.addEventListener('focusout', event => { if (!root.contains(event.relatedTarget as Node | null)) setOpen(false); });
  document.addEventListener('keydown', event => {
    if (event.isComposing || input.disabled || !root.getClientRects().length ||
        !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
    event.preventDefault();
    input.focus({ preventScroll: true });
    input.select();
  });

  function reset() {
    input.value = '';
    matches = [];
    active = -1;
    rendered = '';
    listbox.replaceChildren();
    input.disabled = true;
    root.hidden = true;
    setOpen(false);
  }

  return {
    close: () => setOpen(false),
    refresh(available: boolean) {
      if (!available) { if (!root.hidden) reset(); return; }
      root.hidden = false;
      input.disabled = false;
      if (root.classList.contains('is-open')) render(true);
    },
    reset,
  };
}
