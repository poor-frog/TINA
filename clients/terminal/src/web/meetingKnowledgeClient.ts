"use client";
/** Shared typed client for `/api/workspace/meeting-knowledge/{meetingId}` endpoints used by
 *  integrated Ask Tina cited Q&A (`MeetingSidePanel`) and left-column review cards (`MeetingReviewCards`). */
import type { FactItem } from "../surfaces/MeetingFactReviews";
import type { MeetingWikiCitation } from "../surfaces/meetingWikiSource";

export interface LinkedKnowledgeDoc {
  path: string;
  title: string;
}

export interface CitedAnswerData {
  id: string;
  question: string;
  claims: Array<{ text: string; source_ids: string[] }>;
  sources: MeetingWikiCitation[];
  stale: boolean;
  saved_path: string | null;
  coverage: { selected: number; available: number; bounded: boolean };
  meeting_ids?: number[];
  transcript_segments?: CitedTranscriptSegment[];
}

export interface MeetingKnowledgeSnapshot {
  documents: LinkedKnowledgeDoc[];
  answers: CitedAnswerData[];
  segment_count: number;
  facts: FactItem[];
  linkedAnswerError?: string;
}

export const MAX_CITED_EXTRA_MEETINGS = 4;
export const MAX_CITED_DOCUMENTS = 8;
export const MAX_CITED_QUESTION_CHARS = 2000;
export const MAX_CITED_TRANSCRIPT_SEGMENTS = 2000;
export type CitedTranscriptSegment = { segment_id: string; revision: number; text_sha256: string };

export class TranscriptSelectionChangedError extends Error {
  constructor() {
    super("The selected transcript changed. Review the current segments before asking again.");
  }
}

export function meetingKnowledgeBase(meetingId: string): string {
  return `/api/workspace/meeting-knowledge/${encodeURIComponent(meetingId)}`;
}

export function isNumericMeetingId(meetingId: string): boolean {
  return /^[1-9]\d*$/.test(meetingId);
}

async function readDetail(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { detail?: unknown };
    if (typeof body?.detail === "string" && body.detail.trim()) return body.detail;
    if (Array.isArray(body?.detail) && body.detail.length > 0) {
      const first = body.detail[0] as { msg?: unknown; loc?: unknown };
      if (typeof first?.msg === "string" && first.msg.trim()) {
        const loc = Array.isArray(first.loc) ? first.loc[first.loc.length - 1] : null;
        return loc ? `${String(loc)}: ${first.msg}` : first.msg;
      }
    }
  } catch {
    // ignore invalid json
  }
  return fallback;
}

export async function fetchMeetingFactsOnly(
  meetingId: string,
  signal?: AbortSignal,
): Promise<FactItem[]> {
  const base = meetingKnowledgeBase(meetingId);
  const r = await fetch(`${base}?facts_only=true`, { cache: "no-store", signal });
  if ([401, 403, 404].includes(r.status)) {
    return [];
  }
  if (!r.ok) {
    throw new Error(await readDetail(r, "Could not load extracted items from the transcript."));
  }
  const raw = (await r.json()) as { facts?: FactItem[] };
  return Array.isArray(raw.facts) ? raw.facts : [];
}

export async function fetchMeetingKnowledgeSnapshot(
  meetingId: string,
  opts?: { linkedAnswerId?: string | null; signal?: AbortSignal },
): Promise<MeetingKnowledgeSnapshot> {
  const base = meetingKnowledgeBase(meetingId);
  const r = await fetch(base, { cache: "no-store", signal: opts?.signal });
  if (!r.ok) {
    throw new Error(await readDetail(r, "Could not load meeting sources. Please try reloading."));
  }
  const raw = (await r.json()) as Partial<MeetingKnowledgeSnapshot>;
  const answers = Array.isArray(raw.answers) ? [...raw.answers] : [];
  const linked = opts?.linkedAnswerId;
  let linkedAnswerError: string | undefined;
  if (linked && !answers.some((a) => a.id === linked)) {
    try {
      const older = await fetch(`${base}/answers/${encodeURIComponent(linked)}`, {
        cache: "no-store",
        signal: opts?.signal,
      });
      if (!older.ok) {
        linkedAnswerError = await readDetail(older, "Could not load the linked cited answer.");
      } else {
        answers.push((await older.json()) as CitedAnswerData);
      }
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      linkedAnswerError = err instanceof Error ? err.message : "Could not load the linked cited answer.";
    }
  }
  return {
    documents: Array.isArray(raw.documents) ? raw.documents : [],
    answers,
    segment_count: typeof raw.segment_count === "number" ? raw.segment_count : 0,
    facts: Array.isArray(raw.facts) ? raw.facts : [],
    ...(linkedAnswerError ? { linkedAnswerError } : {}),
  };
}

export async function fetchCitedAnswerState(
  meetingId: string,
  answerId: string,
  signal?: AbortSignal,
): Promise<CitedAnswerData> {
  const base = meetingKnowledgeBase(meetingId);
  const r = await fetch(`${base}/answers/${encodeURIComponent(answerId)}`, {
    cache: "no-store",
    signal,
  });
  if (!r.ok) {
    throw new Error(await readDetail(r, "Could not verify cited sources."));
  }
  return (await r.json()) as CitedAnswerData;
}

export async function askMeetingCitedQuestion(
  meetingId: string,
  payload: { question: string; documents?: string[]; meeting_ids?: number[]; transcript_segments?: CitedTranscriptSegment[] },
  signal?: AbortSignal,
): Promise<CitedAnswerData> {
  const question = payload.question.trim();
  if (!question) {
    throw new Error("Please enter a question.");
  }
  if (question.length > MAX_CITED_QUESTION_CHARS) {
    throw new Error(
      `Question exceeds the ${MAX_CITED_QUESTION_CHARS}-character limit for Cite mode.`,
    );
  }
  const base = meetingKnowledgeBase(meetingId);
  const body = {
    question,
    documents: (payload.documents ?? []).slice(0, MAX_CITED_DOCUMENTS),
    ...(payload.meeting_ids?.length
      ? { meeting_ids: payload.meeting_ids.slice(0, MAX_CITED_EXTRA_MEETINGS) }
      : {}),
    ...(payload.transcript_segments?.length
      ? { transcript_segments: payload.transcript_segments }
      : {}),
  };
  const r = await fetch(`${base}/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!r.ok) {
    if (r.status === 409) {
      const body = await r.clone().json().catch(() => null);
      if (body?.detail?.code === "transcript_selection_changed") {
        throw new TranscriptSelectionChangedError();
      }
    }
    throw new Error(await readDetail(r, "Could not answer with source citations. Please try again."));
  }
  return (await r.json()) as CitedAnswerData;
}

export async function applyCitedAnswerToWiki(
  meetingId: string,
  answerId: string,
  signal?: AbortSignal,
): Promise<{ path?: string }> {
  const base = meetingKnowledgeBase(meetingId);
  const r = await fetch(`${base}/answers/${encodeURIComponent(answerId)}/apply`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
  });
  if (!r.ok) {
    throw new Error(await readDetail(r, "Could not save to Wiki. Sources may have changed."));
  }
  return (await r.json()) as { path?: string };
}

export function formatCitedAnswerForCopy(answer: CitedAnswerData): string {
  if (!answer.claims.length) return answer.question;
  return answer.claims
    .map((claim) => {
      const refs = claim.source_ids
        .map((id) => {
          const src = answer.sources.find((s) => s.id === id);
          if (!src) return null;
          if (src.kind === "transcript") {
            const speaker = src.speaker_name || "Transcript";
            return `[${speaker}]`;
          }
          return src.path ? `[${src.path}]` : "[Document]";
        })
        .filter(Boolean)
        .join(" ");
      return refs ? `- ${claim.text} ${refs}` : `- ${claim.text}`;
    })
    .join("\n");
}
