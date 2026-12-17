import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { OPEN_ENTITY_EVENT } from '../../canvas/actions';
import { Markdown } from '../Markdown';

afterEach(cleanup);
it('renders source titles with escaped punctuation as one safe clickable link', () => {
  render(<Markdown>{'[Python \\[Path\\]\\(guide\\) \\`read_text\\`](https://docs.python.org/3/library/pathlib.html)'}</Markdown>);
  const link = screen.getByRole('link', { name: 'Python [Path](guide) `read_text`' });
  expect(link.getAttribute('href')).toBe('https://docs.python.org/3/library/pathlib.html');
  expect(link.getAttribute('rel')).toContain('noopener');
});

it('renders fenced code blocks with language header and working Copy code button', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });

  const { container } = render(<Markdown>{'```python\nprint("hello tina")\n```'}</Markdown>);
  expect(screen.getByText('python')).toBeTruthy();
  expect(container.querySelector('code')?.textContent?.trim()).toBe('print("hello tina")');

  fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
  expect(writeText).toHaveBeenCalledWith('print("hello tina")');
});

it('upgrades backend web bibliography into an interactive Editorial Source Ledger', () => {
  const md = [
    'I do not see any decisions in the notes for this meeting.',
    '',
    'Nguồn web đã mở/tra cứu:',
    '- [Google Workspace Updates: New ways to customize AI-generated meeting notes](https://workspaceupdates.googleblog.com/2026/04/new-ways-to-customize-ai-generated-meeting-notes.html)',
    '- [Gemini Notes in Google Meet: How They Work, Who Sees Them](https://www.reline.so/blog/gemini-notes-in-google-meet)',
    '- [Python \\[Path\\]\\(guide\\)](https://docs.python.org/3/library/pathlib.html)',
  ].join('\n');

  const { container } = render(<Markdown>{md}</Markdown>);
  const details = container.querySelector('details');
  expect(details).toBeTruthy();
  expect(details?.open).toBe(true);

  const summary = container.querySelector('summary');
  expect(summary).toBeTruthy();
  expect(within(summary!).getByText('Nguồn web đã tra cứu')).toBeTruthy();
  expect(within(summary!).getByText('3')).toBeTruthy();
  expect(screen.getByText('workspaceupdates.googleblog.com')).toBeTruthy();
  expect(screen.getByText('reline.so')).toBeTruthy();
  expect(screen.getByText('Python [Path](guide)')).toBeTruthy();

  const links = screen.getAllByRole('link');
  expect(links).toHaveLength(3);
  expect(links[0].getAttribute('href')).toBe(
    'https://workspaceupdates.googleblog.com/2026/04/new-ways-to-customize-ai-generated-meeting-notes.html',
  );
  expect(links[0].getAttribute('target')).toBe('_blank');
  expect(links[0].getAttribute('rel')).toContain('noopener');

  fireEvent.click(summary!);
  expect(details?.open).toBe(false);
  fireEvent.click(summary!);
  expect(details?.open).toBe(true);
});

it('supports English and bold/heading web source labels', () => {
  const md = [
    '### Web sources',
    '',
    '1. [Google Meet Help](https://support.google.com/meet/answer/14754931)',
  ].join('\n');

  const { container } = render(<Markdown>{md}</Markdown>);
  expect(container.querySelector('details')?.open).toBe(true);
  expect(screen.getByText('Web sources')).toBeTruthy();
  expect(screen.getByText('support.google.com')).toBeTruthy();
});

it('falls back to a standard list when items include extra commentary or non-HTTP links', () => {
  const md = [
    'Sources:',
    '- [Google Meet Help](https://support.google.com/meet/answer/14754931) — see section 2',
    '- [Local doc](kg/entities/meet.md)',
  ].join('\n');

  const { container } = render(<Markdown>{md}</Markdown>);
  expect(container.querySelector('details')).toBeNull();
  expect(container.querySelector('ul')).toBeTruthy();
  expect(screen.getByText(/see section 2/)).toBeTruthy();
});

it('renders internal links and entity paths as keyboard-accessible typed inline citation chips', () => {
  const opened: unknown[] = [];
  const onOpen = (event: Event) => opened.push((event as CustomEvent).detail);
  window.addEventListener(OPEN_ENTITY_EVENT, onOpen);
  try {
    render(
      <Markdown>
        {'See [Meeting note](kg/entities/meeting/weekly.md), [Call](/meetings/51), and `kg/entities/person/jane.md`.'}
      </Markdown>,
    );

    const meetingChip = screen.getByRole('link', { name: 'Meeting note' });
    expect(meetingChip.getAttribute('data-kind')).toBe('meeting');
    expect(meetingChip.getAttribute('tabindex')).toBe('0');
    expect(meetingChip.getAttribute('title')).toBe('kg/entities/meeting/weekly.md');

    fireEvent.keyDown(meetingChip, { key: 'Enter' });
    expect(opened).toContainEqual(expect.objectContaining({ path: 'kg/entities/meeting/weekly.md' }));

    const callLink = screen.getByRole('link', { name: 'Call' });
    expect(callLink.tagName).toBe('A');
    expect(callLink.getAttribute('href')).toBe('/meetings/51');
    expect(callLink.getAttribute('data-kind')).toBe('meeting');

    const personChip = screen.getByRole('link', { name: 'kg/entities/person/jane.md' });
    expect(personChip.getAttribute('data-kind')).toBe('person');
    fireEvent.click(personChip);
    expect(opened).toContainEqual(expect.objectContaining({ path: 'kg/entities/person/jane.md' }));
  } finally {
    window.removeEventListener(OPEN_ENTITY_EVENT, onOpen);
  }
});

it('renders bold/italic wrapping inline code, backtick-wrapped wikilinks, nested lists with bullets, and overflow-safe chips', () => {
  const md = [
    '- **Con người (`Person`):** [[Jane Liu]], [[Thanh Quang]].',
    '- **Cuộc họp (`Meeting`):**',
    '  - `[[2026 06 12 acme intro]]`',
    '  - `[[brief row 48]]`',
    '- **Công việc (`Task`):**',
    '  - `[[Giới thiệu bàn chải điện cho mọi người với tiêu đề rất dài]]`',
    '- Literal `**not bold**` and `snake_case_var` stay literal.',
  ].join('\n');

  const { container } = render(<Markdown>{md}</Markdown>);

  // 1. Bold wrapping inline code renders <strong> with nested <code> and ZERO raw ** asterisks
  const strongs = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
  expect(strongs).toEqual(['Con người (Person):', 'Cuộc họp (Meeting):', 'Công việc (Task):']);
  expect(container.textContent).not.toContain('**Con người');
  expect(container.textContent).not.toContain('):**');

  // Markers INSIDE inline code remain literal (never turned into <strong> or <em>)
  const rawCodes = Array.from(container.querySelectorAll('code')).map((el) => el.textContent);
  expect(rawCodes).toContain('Person');
  expect(rawCodes).toContain('**not bold**');
  expect(rawCodes).toContain('snake_case_var');

  // 2. Backtick-wrapped `[[wikilink]]` renders as clickable Wikilink pill (NOT raw <code>[[...]]</code>)
  expect(rawCodes.some((txt) => txt?.includes('[['))).toBe(false);
  expect(screen.getByText('2026 06 12 acme intro')).toBeTruthy();
  expect(screen.getByText('brief row 48')).toBeTruthy();

  // 3. Lists keep native bullet markers (no display:flex blockifying <li>) and preserve nested <ul>
  const rootUl = container.querySelector('ul') as HTMLUListElement;
  expect(rootUl).toBeTruthy();
  expect(rootUl.style.display).not.toBe('flex');
  expect(rootUl.style.listStyleType).toBe('disc');
  const nestedUls = rootUl.querySelectorAll('ul');
  expect(nestedUls).toHaveLength(2);
  expect((nestedUls[0] as HTMLUListElement).style.listStyleType).toBe('circle');

  // 4. Long Wikilink chip clamps to maxWidth 100% with ellipsis on inner label span
  const longLabel = screen.getByText('Giới thiệu bàn chải điện cho mọi người với tiêu đề rất dài');
  expect(longLabel.style.textOverflow).toBe('ellipsis');
  expect(longLabel.style.overflow).toBe('hidden');
  expect((longLabel.parentElement as HTMLElement).style.maxWidth).toBe('100%');
});
