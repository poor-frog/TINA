"use client";
import { useEffect, useRef } from "react";
import {
  AtSign,
  Calendar,
  CheckSquare,
  File,
  FileText,
  Folder,
  User,
  Video,
} from "lucide-react";
// Lucian UX/UI Prompt #451 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#451
import "./lucian-451.css";
import type { FocusPayload } from "../../surfaces/chatContext";

export type MentionKind = "meeting" | "page" | "file" | "space" | "schedule" | "task" | "person";

export interface MentionTarget {
  id: string;
  kind: MentionKind;
  label: string;
  role: string;
  gradientA: string;
  gradientB: string;
  meetingId?: string;
  docPath?: string;
  spaceSlug?: string;
  personEmail?: string;
  searchText?: string;
}

export interface MentionMatch {
  anchor: number;
  query: string;
}

const ROW_H = 42;

const MENTION_FILTER_PILLS: ReadonlyArray<{ id: string; label: string; prefix: string; kinds?: readonly MentionKind[] }> = [
  { id: "all", label: "All", prefix: "" },
  { id: "meeting", label: "Meeting", prefix: "meeting:", kinds: ["meeting"] },
  { id: "page", label: "Page", prefix: "page:", kinds: ["page", "file"] },
  { id: "task", label: "Task", prefix: "task:", kinds: ["task"] },
  { id: "person", label: "Person", prefix: "person:", kinds: ["person"] },
  { id: "space", label: "Space", prefix: "space:", kinds: ["space"] },
];

function renderKindIcon(kind: MentionKind) {
  switch (kind) {
    case "meeting":
      return <Video size={13} strokeWidth={1.7} aria-hidden="true" />;
    case "page":
      return <FileText size={13} strokeWidth={1.7} aria-hidden="true" />;
    case "file":
      return <File size={13} strokeWidth={1.7} aria-hidden="true" />;
    case "space":
      return <Folder size={13} strokeWidth={1.7} aria-hidden="true" />;
    case "task":
      return <CheckSquare size={13} strokeWidth={1.7} aria-hidden="true" />;
    case "person":
      return <User size={13} strokeWidth={1.7} aria-hidden="true" />;
    case "schedule":
      return <Calendar size={13} strokeWidth={1.7} aria-hidden="true" />;
  }
}

function formatMentionSubtitle(item: MentionTarget): string {
  if (item.personEmail) return item.personEmail;
  if (item.docPath) {
    const parts = item.docPath.split("/").filter(Boolean);
    return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : item.docPath;
  }
  return item.role;
}

export function getActiveMentionFilterId(query: string): string {
  const colonIdx = query.indexOf(":");
  if (colonIdx <= 0) return "all";
  const prefix = normalizeSearchText(query.slice(0, colonIdx));
  const matched = PREFIX_TO_KINDS[prefix];
  if (!matched) return "all";
  const pill = MENTION_FILTER_PILLS.find(
    (p) => p.kinds && p.kinds.some((k) => matched.includes(k)),
  );
  return pill?.id ?? "all";
}

export function applyMentionFilterPrefix(query: string, prefix: string): string {
  const colonIdx = query.indexOf(":");
  const hasKnownPrefix = colonIdx > 0 && Boolean(PREFIX_TO_KINDS[normalizeSearchText(query.slice(0, colonIdx))]);
  const term = hasKnownPrefix ? query.slice(colonIdx + 1) : query;
  return `${prefix}${term}`;
}

/** Strip Vietnamese & Latin diacritics for forgiving search ("hop" matches "Họp dự án"). */
export function normalizeSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .trim();
}

/** Detects an active `@query` right before the caret (supports optional kind prefix like `@page:foo`). */
export function detectMentionAtCursor(value: string, cursor: number): MentionMatch | null {
  const before = value.slice(0, Math.max(0, cursor));
  const match = /(^|\s)@([^\s@]{0,32})$/.exec(before);
  if (!match) return null;
  const query = match[2] ?? "";
  return { anchor: cursor - query.length - 1, query };
}

const PREFIX_TO_KINDS: Record<string, MentionKind[]> = {
  meeting: ["meeting"],
  meetings: ["meeting"],
  hop: ["meeting"],
  page: ["page", "file"],
  pages: ["page", "file"],
  doc: ["page", "file"],
  file: ["page", "file"],
  space: ["space"],
  spaces: ["space"],
  task: ["task"],
  tasks: ["task"],
  viec: ["task"],
  person: ["person"],
  people: ["person"],
  member: ["person"],
  schedule: ["schedule"],
  today: ["schedule"],
  lich: ["schedule"],
};

/** Filter and rank mention targets with Vietnamese diacritic-insensitive matching and optional `kind:query` prefix. */
export function filterMentionTargets(
  targets: MentionTarget[],
  rawQuery: string,
  limit = 10,
): MentionTarget[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) return targets.slice(0, limit);

  let kindFilter: MentionKind[] | null = null;
  let term = trimmed;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const prefix = normalizeSearchText(trimmed.slice(0, colonIdx));
    if (PREFIX_TO_KINDS[prefix]) {
      kindFilter = PREFIX_TO_KINDS[prefix];
      term = trimmed.slice(colonIdx + 1).trim();
    }
  }

  const normalizedTerm = normalizeSearchText(term);
  const scored: Array<{ item: MentionTarget; score: number; idx: number }> = [];

  for (let idx = 0; idx < targets.length; idx++) {
    const item = targets[idx];
    if (kindFilter && !kindFilter.includes(item.kind)) continue;
    if (!normalizedTerm) {
      scored.push({ item, score: 1, idx });
      continue;
    }
    const labelNorm = normalizeSearchText(item.label);
    const roleNorm = normalizeSearchText(item.role);
    const pathNorm = item.docPath ? normalizeSearchText(item.docPath) : "";
    const extraNorm = item.searchText ? normalizeSearchText(item.searchText) : "";
    const emailNorm = item.personEmail ? normalizeSearchText(item.personEmail) : "";

    let score = 0;
    if (labelNorm === normalizedTerm) score = 100;
    else if (labelNorm.startsWith(normalizedTerm)) score = 80;
    else if (labelNorm.includes(normalizedTerm)) score = 60;
    else if (roleNorm.startsWith(normalizedTerm)) score = 45;
    else if (pathNorm.includes(normalizedTerm) || emailNorm.includes(normalizedTerm) || extraNorm.includes(normalizedTerm)) {
      score = 30;
    } else if (roleNorm.includes(normalizedTerm)) {
      score = 20;
    }

    if (score > 0) scored.push({ item, score, idx });
  }

  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored.slice(0, limit).map((s) => s.item);
}

/** Finds an inserted `@Label` token right before the caret so Backspace deletes the whole mention atomically. */
export function findMentionBeforeCursor(value: string, cursor: number, labels: string[]): string | null {
  if (cursor <= 0) return null;
  const before = value.slice(0, cursor);
  const sorted = [...labels].sort((a, b) => b.length - a.length);
  for (const label of sorted) {
    const token = `@${label}`;
    if (before.endsWith(token)) return token;
  }
  return null;
}

export interface CompiledMentionContext {
  /** Extra grounded context lines (`@file:...`, Space slug, extra meetings, people) to append on the wire prompt. */
  contextBlock: string;
  /** Whether the user explicitly mentioned `@Today` / `@Schedule`. */
  includeSchedule: boolean;
  /** First mentioned meeting id, if any. */
  primaryMeetingId?: string;
  /** Best non-meeting focus payload when no meeting is focused. */
  fallbackFocus: FocusPayload | null;
}

/** Compile selected `@` mention chips into real backend-grounded context (`@file:`, workspace slug, schedule flag, meetings, people). */
export function compileMentionContext(targets: MentionTarget[]): CompiledMentionContext {
  if (targets.length === 0) {
    return { contextBlock: "", includeSchedule: false, fallbackFocus: null };
  }

  const lines: string[] = [];
  let includeSchedule = false;
  let primaryMeetingId: string | undefined;
  let fallbackFocus: FocusPayload | null = null;
  const seenFileRefs = new Set<string>();

  for (const t of targets) {
    if (t.kind === "schedule") {
      includeSchedule = true;
      if (!fallbackFocus) fallbackFocus = { kind: "today" };
      lines.push("- Schedule: include today's and upcoming meetings");
    } else if (t.kind === "meeting" && t.meetingId) {
      if (!primaryMeetingId) primaryMeetingId = t.meetingId;
      lines.push(`- Meeting: "${t.label}" (meeting_id: ${t.meetingId})`);
    } else if ((t.kind === "page" || t.kind === "file" || t.kind === "task") && t.docPath) {
      const ref = `@file:${t.docPath}`;
      if (!seenFileRefs.has(ref)) {
        seenFileRefs.add(ref);
        lines.push(`- ${ref} (${t.label})`);
      }
      if (!fallbackFocus) fallbackFocus = { kind: "file", ref };
    } else if (t.kind === "task") {
      lines.push("- Tasks: inspect open tasks under kg/entities/task/ in the workspace");
    } else if (t.kind === "space" && t.spaceSlug) {
      lines.push(`- Space: "${t.label}" (slug: ${t.spaceSlug})`);
      if (!fallbackFocus) fallbackFocus = { kind: "workspace", slug: t.spaceSlug };
    } else if (t.kind === "person") {
      if (t.docPath) {
        const ref = `@file:${t.docPath}`;
        if (!seenFileRefs.has(ref)) {
          seenFileRefs.add(ref);
          lines.push(`- Person: ${t.label} (${ref})`);
        }
        if (!fallbackFocus) fallbackFocus = { kind: "file", ref };
      } else {
        lines.push(`- Person: ${t.label}${t.personEmail ? ` (${t.personEmail})` : ""}`);
      }
    }
  }

  const contextBlock = lines.length > 0 ? `Referenced context:\n${lines.join("\n")}` : "";
  return { contextBlock, includeSchedule, primaryMeetingId, fallbackFocus };
}

export function renderHighlighted(text: string, query: string) {
  const colonIdx = query.indexOf(":");
  const effective = colonIdx > 0 && PREFIX_TO_KINDS[normalizeSearchText(query.slice(0, colonIdx))]
    ? query.slice(colonIdx + 1)
    : query;
  const q = normalizeSearchText(effective);
  if (!q) return text;

  // Map every normalized base character back to its exact UTF-16 [start, end) span in `text`
  // so Vietnamese diacritics (NFC or NFD), `đ`/`Đ`, and emoji surrogate pairs highlight accurately.
  let normalized = "";
  const normToStart: number[] = [];
  const normToEnd: number[] = [];
  let offset = 0;
  for (const ch of text) {
    const start = offset;
    const end = offset + ch.length;
    offset = end;
    const folded = ch
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[đĐ]/g, "d")
      .toLowerCase();
    if (!folded) {
      // Combining mark attached to previous base character: extend previous char's end offset.
      if (normToEnd.length > 0) normToEnd[normToEnd.length - 1] = end;
      continue;
    }
    for (let u = 0; u < folded.length; u++) {
      normalized += folded[u];
      normToStart.push(start);
      normToEnd.push(end);
    }
  }

  const matchIdx = normalized.indexOf(q);
  if (matchIdx < 0) return text;
  const startUnit = normToStart[matchIdx];
  const endUnit = normToEnd[matchIdx + q.length - 1];
  if (startUnit === undefined || endUnit === undefined) return text;

  return (
    <>
      {text.slice(0, startUnit)}
      <mark>{text.slice(startUnit, endUnit)}</mark>
      {text.slice(endUnit)}
    </>
  );
}

export function LucianMentionPopover({
  open,
  listboxId,
  query,
  items,
  activeIndex,
  onHoverIndex,
  onPick,
  onFilterKind,
}: {
  open: boolean;
  listboxId: string;
  query: string;
  items: MentionTarget[];
  activeIndex: number;
  onHoverIndex: (idx: number) => void;
  onPick: (item: MentionTarget) => void;
  onFilterKind?: (prefix: string) => void;
}) {
  const safeIdx = items.length > 0 ? Math.min(Math.max(activeIndex, 0), items.length - 1) : 0;
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeFilterId = getActiveMentionFilterId(query);

  useEffect(() => {
    if (!open || items.length === 0) return;
    const box = scrollRef.current;
    if (!box) return;
    const rowTop = safeIdx * ROW_H + 4;
    const rowBottom = rowTop + ROW_H;
    const viewTop = box.scrollTop;
    const viewBottom = viewTop + box.clientHeight;
    if (box.clientHeight > 0) {
      if (rowTop < viewTop) {
        box.scrollTop = Math.max(0, rowTop - 4);
      } else if (rowBottom > viewBottom) {
        box.scrollTop = rowBottom - box.clientHeight + 4;
      }
    }
  }, [open, safeIdx, items.length]);

  return (
    <div
      className={`ux u451-pop u451-mention-pop ${open ? "is-open" : ""}`}
      data-testid="lucian-mention-popover"
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
    >
      {onFilterKind && (
        <div className="u451-filters" role="group" aria-label="Filter mentions by type" data-testid="mention-filter-pills">
          {MENTION_FILTER_PILLS.map((pill) => {
            const active = activeFilterId === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                className={`u451-fpill ${active ? "is-active" : ""}`}
                aria-pressed={active}
                onClick={() => onFilterKind(pill.prefix)}
              >
                {pill.label}
              </button>
            );
          })}
        </div>
      )}
      <div ref={scrollRef} className="u451-scroll" data-testid="lucian-mention-scroll">
        {items.length > 0 ? (
          <div className="u451-lb" id={listboxId} role="listbox" aria-label="Mention meetings or knowledge">
            <i
              className="u451-pill"
              aria-hidden="true"
              style={{ "--u451-py": `${safeIdx * ROW_H}px` } as React.CSSProperties}
            />
            {items.map((item, idx) => {
              const isSelected = idx === safeIdx;
              const subtitle = formatMentionSubtitle(item);
              return (
                <div
                  key={item.id}
                  id={`${listboxId}-opt-${idx}`}
                  role="option"
                  aria-selected={isSelected}
                  className="u451-o"
                  onPointerMove={() => {
                    if (idx !== activeIndex) onHoverIndex(idx);
                  }}
                  onClick={() => onPick(item)}
                >
                  <span className="u451-ico" data-kind={item.kind} aria-hidden="true">
                    {renderKindIcon(item.kind)}
                  </span>
                  <span className="u451-meta">
                    <span className="u451-nm">{renderHighlighted(item.label, query)}</span>
                    {subtitle && subtitle !== item.label && (
                      <span className="u451-sub">{subtitle}</span>
                    )}
                  </span>
                  <span className="u451-rl">{item.role}</span>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="u451-empty" data-testid="mention-empty-state" role="status">
            <strong>No matching items{query ? ` for "@${query}"` : ""}</strong>
            <span>Try prefix filters: <code>meeting:</code> · <code>page:</code> · <code>task:</code> · <code>person:</code></span>
          </div>
        )}
      </div>
      <div className="u451-ft" aria-hidden="true">
        <span><kbd>↑↓</kbd> move</span>
        <span><kbd>↵</kbd> pick</span>
        <span><kbd>Esc</kbd> close</span>
      </div>
      <p className="u451-live" role="status">
        {open ? (items.length > 0 ? `${items.length} suggestions` : "No matching items") : ""}
      </p>
    </div>
  );
}

export function LucianMentionTriggerButton({
  onClick,
  disabled = false,
  expanded = false,
}: {
  onClick: () => void;
  disabled?: boolean;
  expanded?: boolean;
}) {
  return (
    <button
      type="button"
      className="ux u451-at"
      aria-label="Mention meeting or knowledge"
      aria-haspopup="listbox"
      aria-expanded={expanded}
      title="Mention meeting, page, space, task, person, or schedule (@)"
      disabled={disabled}
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      <AtSign size={15} strokeWidth={1.65} aria-hidden="true" />
    </button>
  );
}

export function LucianMentionChips({
  mentions,
  onRemove,
}: {
  mentions: MentionTarget[];
  onRemove: (id: string) => void;
}) {
  if (mentions.length === 0) return null;
  return (
    <div className="ux u451-chips" aria-label="Mentioned context">
      {mentions.map((item) => (
        <span key={item.id} className="u451-m is-pop" title={`${item.role}: ${item.docPath || item.label}`}>
          <span className="u451-m-kind">{item.role}</span>
          <span className="u451-m-label">@{item.label}</span>
          <button
            type="button"
            className="u451-m-rm"
            aria-label={`Remove mention ${item.label}`}
            onClick={() => onRemove(item.id)}
          >
            ×
          </button>
        </span>
      ))}
    </div>
  );
}
