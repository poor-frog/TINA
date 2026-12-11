/** Pure Markdown serializer and filename helper for exporting a meeting's structured notes
 *  (Title, Metadata, Executive Summary, Action Items, Key Decisions, Open Questions, Chapters). */

export interface ExportActionItem {
  text: string;
  done: boolean;
  assignee?: string;
  due?: string;
}

export interface ExportDecision {
  text: string;
  speaker?: string;
}

export interface ExportQuestion {
  text: string;
  status: "open" | "answered";
  answerSummary?: string;
}

export interface ExportChapter {
  title: string;
  summary: string;
  time?: string;
}

export interface MeetingNotesExportInput {
  title: string;
  meetingCode?: string;
  hostName?: string;
  whenText?: string;
  durationLabel?: string;
  templateLabel?: string;
  summaryText?: string;
  personalNotes?: string;
  actionItems?: ReadonlyArray<ExportActionItem>;
  decisions?: ReadonlyArray<ExportDecision>;
  questions?: ReadonlyArray<ExportQuestion>;
  chapters?: ReadonlyArray<ExportChapter>;
}

/** Build a clean Markdown document suitable for pasting into Slack, Notion, Email, or saving as `.md`. */
export function serializeMeetingNotesExport(input: MeetingNotesExportInput): string {
  const sections: string[] = [];
  const heading = (input.title || "Meeting Notes").trim();
  sections.push(`# ${heading}`);

  const metaParts: string[] = [];
  if (input.hostName?.trim()) metaParts.push(`**Host:** ${input.hostName.trim()}`);
  if (input.whenText?.trim()) metaParts.push(`**Date:** ${input.whenText.trim()}`);
  if (input.durationLabel?.trim()) metaParts.push(`**Duration:** ${input.durationLabel.trim()}`);
  if (input.meetingCode?.trim()) metaParts.push(`**Code:** \`#${input.meetingCode.trim()}\``);
  if (input.templateLabel?.trim() && input.templateLabel.trim() !== "General") {
    metaParts.push(`**Template:** ${input.templateLabel.trim()}`);
  }
  if (metaParts.length > 0) {
    sections.push(metaParts.join(" · "));
  }

  const summary = (input.summaryText ?? "").trim();
  if (summary) {
    sections.push(`## Executive Summary\n\n${summary}`);
  }

  const personalNotes = (input.personalNotes ?? "").trim();
  if (personalNotes) {
    sections.push(`## Personal Notes\n\n${personalNotes}`);
  }

  const tasks = (input.actionItems ?? []).filter((item) => item.text.trim());
  if (tasks.length > 0) {
    const lines = tasks.map((item) => {
      const box = item.done ? "[x]" : "[ ]";
      const extras: string[] = [];
      if (item.assignee?.trim()) extras.push(`@${item.assignee.trim()}`);
      if (item.due?.trim()) extras.push(`due: ${item.due.trim()}`);
      const suffix = extras.length > 0 ? ` (${extras.join(", ")})` : "";
      return `- ${box} ${item.text.trim()}${suffix}`;
    });
    sections.push(`## Action Items\n\n${lines.join("\n")}`);
  }

  const decisions = (input.decisions ?? []).filter((d) => d.text.trim());
  if (decisions.length > 0) {
    const lines = decisions.map((d) => {
      const who = d.speaker?.trim() ? ` — @${d.speaker.trim()}` : "";
      return `- ${d.text.trim()}${who}`;
    });
    sections.push(`## Key Decisions\n\n${lines.join("\n")}`);
  }

  const questions = (input.questions ?? []).filter((q) => q.text.trim());
  if (questions.length > 0) {
    const lines = questions.map((q) => {
      const tag = q.status === "answered" ? "[Answered]" : "[Open]";
      const answer = q.status === "answered" && q.answerSummary?.trim() ? `\n  - ${q.answerSummary.trim()}` : "";
      return `- ${tag} ${q.text.trim()}${answer}`;
    });
    sections.push(`## Open Questions\n\n${lines.join("\n")}`);
  }

  const chapters = (input.chapters ?? []).filter((ch) => ch.title.trim() || ch.summary.trim());
  if (chapters.length > 0) {
    const lines = chapters.map((ch) => {
      const timePrefix = ch.time?.trim() ? `[${ch.time.trim()}] ` : "";
      const titlePart = ch.title.trim() ? `**${ch.title.trim()}**` : "";
      const summaryPart = ch.summary.trim();
      const body = titlePart && summaryPart ? `${titlePart} — ${summaryPart}` : titlePart || summaryPart;
      return `- ${timePrefix}${body}`;
    });
    sections.push(`## Chapters & Outline\n\n${lines.join("\n")}`);
  }

  return `${sections.join("\n\n")}\n`;
}

/** Generate a filesystem-safe `.md` filename from a meeting title and optional meeting code. */
export function formatMeetingNotesFilename(title: string, meetingCode?: string): string {
  const slugify = (raw: string) =>
    raw
      .replace(/[đĐ]/g, "d")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");

  const titleSlug = slugify(title).slice(0, 64);
  const codeSlug = meetingCode ? slugify(meetingCode).slice(0, 24) : "";
  const base =
    titleSlug && codeSlug && !titleSlug.includes(codeSlug)
      ? `${titleSlug}-${codeSlug}`
      : titleSlug || codeSlug || "meeting-notes";
  return `${base}.md`;
}
