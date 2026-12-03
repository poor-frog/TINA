/** briefNote.ts — locate a meeting's brief note in the user's OWN workspace (frame-6 flow).
 *
 *  The own-workspace brief lives as this meeting's note under `kg/entities/meeting/` (owner-ruled:
 *  no shared workspace needed for a brief). New briefs use a stable ID path; legacy files are found
 *  to render the brief live while the chat writes it. Matching, strongest first:
 *    0. the stable native/row-ID filename supplied by the prep action;
 *    1. filename carries the meeting's native id (the chat prompt asks the agent to include it);
 *    2. filename↔title token overlap (prefix-tolerant: "tech" matches "technologies").
 *  Ties go to the lexically LATEST filename — date-prefixed series notes resolve to the newest
 *  occurrence. Returns null rather than guessing on weak overlap (fail quiet here: the page then
 *  shows the honest "No brief yet" state). */

const MEETING_DIR = "kg/entities/meeting/";
type BriefMeeting = { title?: string | null; nativeId?: string | null; meetingId?: string | null };

export function briefNotePath(meeting: BriefMeeting): string {
  const native = meeting.nativeId?.trim();
  return `${MEETING_DIR}brief-${native ? encodeURIComponent(native) : 'row-' + encodeURIComponent(meeting.meetingId || '')}.md`;
}

const tokenize = (s: string): string[] =>
  s
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !/^\d+$/.test(t));

const tokensMatch = (a: string, b: string): boolean =>
  a === b || (a.length >= 4 && b.startsWith(a)) || (b.length >= 4 && a.startsWith(b));

export function findBriefNote(
  files: string[],
  meeting: BriefMeeting,
): string | null {
  const notes = files
    .filter((f) => f.startsWith(MEETING_DIR) && f.endsWith(".md") && !f.endsWith("/index.md"))
    .sort()
    .reverse(); // lexically latest first — date-prefixed names put the newest occurrence on top
  if (notes.length === 0) return null;
  const canonical = [
    ...(meeting.meetingId ? [briefNotePath({ meetingId: meeting.meetingId })] : []),
    ...((meeting.meetingId || meeting.nativeId) ? [briefNotePath(meeting)] : []),
  ].find(path => notes.includes(path));
  if (canonical) return canonical;

  const native = (meeting.nativeId ?? "").trim();
  if (native) {
    const byId = notes.find((f) => f.slice(MEETING_DIR.length).includes(native));
    if (byId) return byId;
  }

  const titleTokens = tokenize(meeting.title ?? "");
  if (titleTokens.length === 0) return null;
  const need = Math.min(2, titleTokens.length);
  let best: { file: string; score: number } | null = null;
  for (const f of notes) {
    const nameTokens = tokenize(f.slice(MEETING_DIR.length));
    const score = titleTokens.filter((t) => nameTokens.some((n) => tokensMatch(t, n))).length;
    if (score >= need && (!best || score > best.score)) best = { file: f, score };
  }
  return best?.file ?? null;
}

/** True when a workspace already stores per-meeting briefs under `kg/entities/meeting/brief-*.md`. */
export function hasPerMeetingBriefs(files: string[]): boolean {
  return files.some((f) => f.startsWith(`${MEETING_DIR}brief-`) && f.endsWith(".md"));
}

/** Strip a leading YAML frontmatter block (`---\n...\n---`) so Markdown/MDX renderers display only the brief body. */
export function stripYamlFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return raw;
  const end = normalized.indexOf("\n---", 4);
  if (end === -1) return raw;
  const after = normalized.slice(end + 4).replace(/^\n+/, "");
  return after || raw;
}

/** A note whose frontmatter carries `example: true` is seeded demo data, never a brief. */
export function isExampleNote(text: string): boolean {
  if (!text.startsWith("---")) return false;
  const end = text.indexOf("\n---", 3);
  const fm = end === -1 ? text.slice(0, 800) : text.slice(0, end);
  return /^example:\s*true\b/m.test(fm);
}

const SEED_README_MARK = "This is your **Personal workspace**";
const SEED_README_TAIL = "as the workspace grows._";
const SEED_ONLY_HEADINGS = new Set([
  "# your workspace",
  "## you",
  "## people",
  "## companies & organizations",
  "## recent meetings",
  "## tasks & follow-ups",
]);

/** Distinguish an untouched seeded workspace README from a real team brief.
 *  When an agent appends a brief below the starter template footer ("preserving existing content"),
 *  returns the appended brief cleanly instead of hiding the whole file behind "No brief yet". */
export function extractSharedBriefText(text: string | null | undefined): string | null {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return null;
  if (!trimmed.slice(0, 400).includes(SEED_README_MARK)) return trimmed;

  const tailIdx = trimmed.indexOf(SEED_README_TAIL);
  if (tailIdx !== -1) {
    const afterTail = trimmed.slice(tailIdx + SEED_README_TAIL.length).trim();
    if (afterTail.length > 0) return afterTail;
  }

  const headings = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => /^#{1,3}\s+/.test(line));
  if (headings.some((heading) => !SEED_ONLY_HEADINGS.has(heading))) {
    return trimmed;
  }

  return null;
}

export interface ExtractedBriefPlan {
  goal: string | null;
  agenda: string[];
}

const PLACEHOLDER_RE = /^(?:\(?empty\)?|tbd|n\/a|none(?:\s+(?:documented|yet|specified|available))?|unknown|pending|chưa có|không có)$/i;

function stripMarkdownInline(raw: string): string {
  return raw
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, "$1$2")
    .replace(/(^|[\s([{-])_([^_]+)_(?=$|[\s.,;:!?)}\]-])/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
    .replace(/\[\[([^\]]+)\]\]/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}

function cleanBriefItem(raw: string, maxLen = 300): string {
  let s = stripMarkdownInline(raw)
    .replace(/^(?:[-*•]\s*)+/, "")
    .replace(/^(?:\(\d+\)|\d+[.)])\s*/, "")
    .replace(/[;；]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  if (s.length > maxLen) s = s.slice(0, maxLen).trim();
  // Capitalize a sentence fragment extracted from an inline numbered list like "(1) recap decisions".
  if (/^[a-zà-ỹ]/.test(s)) {
    s = s[0].toUpperCase() + s.slice(1);
  }
  return s;
}

function isUsableBriefValue(value: string): boolean {
  const trimmed = value.trim().replace(/\.$/, "");
  if (trimmed.length < 3) return false;
  if (PLACEHOLDER_RE.test(trimmed)) return false;
  if (/^(?:none are documented|no .+ (?:documented|available|present))/i.test(trimmed)) return false;
  return true;
}

function splitInlineAgenda(raw: string): string[] {
  const cleaned = raw.trim();
  if (!cleaned) return [];
  // Pattern: "(1) item one; (2) item two; (3) item three."
  if (/\(\d+\)/.test(cleaned) && /\(\s*2\s*\)/.test(cleaned)) {
    return cleaned
      .split(/\(\d+\)\s*/)
      .map((part) => cleanBriefItem(part.replace(/\.\s*$/, "")))
      .filter(isUsableBriefValue);
  }
  // Pattern: "1. item one; 2. item two" or "1) item one 2) item two"
  if (/(?:^|\s)1[.)]\s+/.test(cleaned) && /\s2[.)]\s+/.test(cleaned)) {
    return cleaned
      .split(/(?:^|\s)\d+[.)]\s+/)
      .map((part) => cleanBriefItem(part.replace(/\.\s*$/, "")))
      .filter(isUsableBriefValue);
  }
  // Pattern: semicolon-delimited agenda list
  if (cleaned.includes(";")) {
    const parts = cleaned
      .split(/[;；]+/)
      .map((part) => cleanBriefItem(part.replace(/\.\s*$/, "")))
      .filter(isUsableBriefValue);
    if (parts.length >= 2) return parts;
  }
  const single = cleanBriefItem(cleaned);
  return isUsableBriefValue(single) ? [single] : [];
}

/** Deterministically extract a meeting goal and suggested agenda items from a TINA brief Markdown document.
 *  Supports heading sections (`## Goal`, `## Suggested agenda`), inline labeled bullets (`- **Suggested agenda:** (1)...`),
 *  and nested bullet lists. Safe against empty/placeholder sections and deduplicates items. */
export function extractBriefGoalAndAgenda(markdown: string | null | undefined): ExtractedBriefPlan {
  if (!markdown || !markdown.trim()) return { goal: null, agenda: [] };
  let body = markdown.trim();
  if (body.startsWith("---")) {
    const end = body.indexOf("\n---", 3);
    if (end !== -1) body = body.slice(end + 4).trim();
  }

  let goal: string | null = null;
  const agenda: string[] = [];
  const seenAgenda = new Set<string>();
  const pushAgenda = (item: string) => {
    const cleaned = cleanBriefItem(item, 300);
    if (!isUsableBriefValue(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (seenAgenda.has(key) || agenda.length >= 15) return;
    seenAgenda.add(key);
    agenda.push(cleaned);
  };

  let section: "none" | "goal" | "agenda" = "none";
  let nestedAgendaIndent: number | null = null;
  let inCodeFence = false;

  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    if (!trimmed) {
      if (nestedAgendaIndent !== null) nestedAgendaIndent = null;
      continue;
    }
    if (/^---+$/.test(trimmed)) {
      section = "none";
      nestedAgendaIndent = null;
      continue;
    }

    // Markdown headings switch active section
    if (/^#{1,4}\s+/.test(trimmed)) {
      nestedAgendaIndent = null;
      if (/^#{1,4}\s*(?:meeting\s+)?(?:goal|objective|purpose|mục tiêu)\b/i.test(trimmed)) {
        section = "goal";
      } else if (/^#{1,4}\s*(?:suggested\s+|proposed\s+|draft\s+)?(?:agenda|discussion\s+topics?|topics?|chương trình(?:\s+họp)?|nội dung(?:\s+họp)?)\b/i.test(trimmed)) {
        section = "agenda";
      } else {
        section = "none";
      }
      continue;
    }

    // Inline labeled Goal bullet/line
    const goalInline = trimmed.match(
      /^(?:[-*•]\s*)?(?:\*\*|__)?(?:meeting\s+)?(?:goal|objective|purpose|mục tiêu)(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?(.*)$/i,
    );
    if (goalInline) {
      nestedAgendaIndent = null;
      const candidate = cleanBriefItem(goalInline[1], 400);
      if (!goal && isUsableBriefValue(candidate)) goal = candidate;
      continue;
    }

    // Inline labeled Agenda bullet/line
    const agendaInline = trimmed.match(
      /^(?:[-*•]\s*)?(?:\*\*|__)?(?:suggested\s+|proposed\s+|draft\s+)?(?:agenda|discussion\s+topics?|chương trình(?:\s+họp)?)(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?(.*)$/i,
    );
    if (agendaInline) {
      const remainder = agendaInline[1].trim();
      if (remainder) {
        splitInlineAgenda(remainder).forEach(pushAgenda);
        nestedAgendaIndent = null;
      } else {
        nestedAgendaIndent = rawLine.search(/\S/);
      }
      continue;
    }

    // Child bullets directly beneath `- **Suggested agenda:**`
    if (nestedAgendaIndent !== null) {
      const indent = rawLine.search(/\S/);
      if (indent > nestedAgendaIndent && /^(?:[-*•]|\d+[.)]|\(\d+\))\s+/.test(trimmed)) {
        pushAgenda(trimmed);
        continue;
      }
      nestedAgendaIndent = null;
    }

    if (section === "goal" && !goal) {
      const candidate = cleanBriefItem(trimmed, 400);
      if (isUsableBriefValue(candidate)) goal = candidate;
    } else if (section === "agenda") {
      if (/^(?:[-*•]|\d+[.)]|\(\d+\))\s+/.test(trimmed)) {
        pushAgenda(trimmed);
      } else {
        splitInlineAgenda(trimmed).forEach(pushAgenda);
      }
    }
  }

  return { goal, agenda };
}
