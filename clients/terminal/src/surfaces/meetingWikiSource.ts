"use client";

import { useEffect, useState } from "react";

export interface MeetingWikiCitation {
  id: string;
  kind: "transcript" | "document";
  quote: string;
  path?: string;
  meeting_id?: number;
  meeting_title?: string;
  segment_id?: string;
  revision?: number;
  speaker_name?: string;
  start_ms?: number;
  audio_available?: boolean;
}

export function meetingWikiReference(path: string, content = "") {
  const folder = /^wiki\/meetings\/(\d+)\//.exec(path);
  const file = /^wiki\/meetings\/\d+\/([0-9a-f]{32})\.md$/.exec(path);
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] || "";
  const meeting = folder?.[1] || /^meeting_id:[ \t]*["']?(\d+)["']?[ \t]*$/m.exec(frontmatter)?.[1];
  const answer = file?.[1] || /^meeting_answer_id:[ \t]*["']?([0-9a-f]{32})["']?[ \t]*$/m.exec(frontmatter)?.[1];
  return { meeting, answer };
}

export const meetingSourceClock = (ms?: number) => ms == null ? "" : ms > 1e12
  ? new Date(ms).toLocaleTimeString()
  : `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

interface SourceCheck {
  url: string;
  state: "verified" | "stale" | "unavailable";
  citations: MeetingWikiCitation[];
}

export function useMeetingWikiSource(meeting?: string, answer?: string, slug?: string) {
  const url = meeting && answer
    ? `/api/workspace/meeting-knowledge/${meeting}/answers/${answer}${slug ? `?slug=${encodeURIComponent(slug)}` : ""}`
    : null;
  const [result, setResult] = useState<SourceCheck | null>(null);
  useEffect(() => {
    if (!url) return;
    let pending: AbortController | null = null;
    async function check(path: string, invalidate: boolean) {
      if (pending && !invalidate) return;
      if (invalidate) setResult(null);
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      try {
        const response = await fetch(path, {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
        });
        if (!response.ok) throw new Error("Meeting sources unavailable");
        const data = await response.json() as { stale?: boolean; sources?: MeetingWikiCitation[] };
        if (controller.signal.aborted) return;
        if (typeof data.stale !== "boolean") throw new Error("Missing source check");
        setResult({
          url: path,
          state: data.stale ? "stale" : "verified",
          citations: !data.stale && Array.isArray(data.sources) ? data.sources : [],
        });
      } catch {
        if (!controller.signal.aborted) setResult({ url: path, state: "unavailable", citations: [] });
      } finally {
        if (pending === controller) pending = null;
      }
    }
    const refresh = () => void check(url, true);
    refresh();
    const timer = window.setInterval(() => void check(url, false), 15000);
    window.addEventListener("focus", refresh);
    window.addEventListener("tina:transcript-corrected", refresh);
    return () => {
      pending?.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("tina:transcript-corrected", refresh);
    };
  }, [url]);
  return result?.url === url ? result : null;
}
