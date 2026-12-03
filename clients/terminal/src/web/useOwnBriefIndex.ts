"use client";
/** useOwnBriefIndex — Lightweight single-fetch index of private and shared brief notes under
 *  `kg/entities/meeting/*.md` (plus legacy shared `README.md` briefs before migration) so HomeView
 *  and MeetingsView can render accurate "No brief yet" / "Brief ready" indicators without N+1 requests. */
import { useCallback, useEffect, useState } from "react";
import { extractSharedBriefText, findBriefNote, hasPerMeetingBriefs } from "../surfaces/briefNote";
import { listSharedMemberships, listWorkspaceTree, readActiveSet, readWorkspaceFile } from "../surfaces/workspaceApi";
import type { MeetingMock } from "../surfaces/meetingModel";

export const BRIEF_CHANGED_EVENT = "tina:brief-changed";
const POLL_MS = 60_000;

export function notifyBriefChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(BRIEF_CHANGED_EVENT));
  }
}

interface SharedBriefEntry {
  files: string[];
  hasLegacyReadme: boolean;
}

export interface OwnBriefIndex {
  loaded: boolean;
  files: string[];
  hasBrief: (meeting: Pick<MeetingMock, "id" | "native_id" | "title" | "title_custom" | "workspace_id">) => boolean;
}

export function useOwnBriefIndex(enabled: boolean): OwnBriefIndex {
  const [files, setFiles] = useState<string[]>([]);
  const [sharedEntries, setSharedEntries] = useState<Record<string, SharedBriefEntry>>({});
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setFiles([]);
      setSharedEntries({});
      setLoaded(false);
      return;
    }
    let alive = true;
    let serial = 0;

    const load = async () => {
      const ticket = ++serial;
      try {
        const [active, memberships] = await Promise.all([
          readActiveSet(),
          listSharedMemberships().catch(() => []),
        ]);
        const privateMounts = active.active.filter((m) => m.role === "private" && m.write);
        const sharedSlugs = Array.from(
          new Set([
            ...active.active.filter((m) => m.role === "shared").map((m) => m.slug),
            ...memberships.map((m) => m.workspace_id),
          ].filter(Boolean)),
        );

        const [privateTrees, sharedResults] = await Promise.all([
          Promise.all(
            privateMounts.map((mount) => listWorkspaceTree({ slug: mount.slug }).catch(() => [] as string[])),
          ),
          Promise.all(
            sharedSlugs.map(async (slug): Promise<[string, SharedBriefEntry] | null> => {
              const tree = await listWorkspaceTree({ slug }).catch(() => null);
              if (tree === null) return null;
              const meetingFiles = tree.filter((p) => p.startsWith("kg/entities/meeting/") && p.endsWith(".md"));
              if (hasPerMeetingBriefs(meetingFiles)) {
                return [slug, { files: meetingFiles, hasLegacyReadme: false }];
              }
              const readme = await readWorkspaceFile("README.md", { slug }).catch(() => null);
              return [slug, { files: meetingFiles, hasLegacyReadme: Boolean(extractSharedBriefText(readme)) }];
            }),
          ),
        ]);
        if (!alive || ticket !== serial) return;
        const merged = Array.from(
          new Set(privateTrees.flat().filter((p) => p.startsWith("kg/entities/meeting/") && p.endsWith(".md"))),
        );
        const nextShared: Record<string, SharedBriefEntry> = {};
        for (const item of sharedResults) {
          if (item) nextShared[item[0]] = item[1];
        }
        setFiles(merged);
        setSharedEntries(nextShared);
        setLoaded(true);
      } catch {
        /* fail quiet — avoid false "No brief yet" pills when workspace API is unreachable */
      }
    };

    void load();
    const onRefresh = () => {
      if (document.visibilityState === "visible") void load();
    };
    const onChanged = () => {
      void load();
    };
    const timer = window.setInterval(onRefresh, POLL_MS);
    window.addEventListener("focus", onRefresh);
    window.addEventListener(BRIEF_CHANGED_EVENT, onChanged);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", onRefresh);
      window.removeEventListener(BRIEF_CHANGED_EVENT, onChanged);
    };
  }, [enabled]);

  const hasBrief = useCallback(
    (meeting: Pick<MeetingMock, "id" | "native_id" | "title" | "title_custom" | "workspace_id">) => {
      const target = {
        title: meeting.title_custom || meeting.title,
        nativeId: meeting.native_id,
        meetingId: meeting.id,
      };
      if (meeting.workspace_id) {
        const entry = sharedEntries[meeting.workspace_id];
        if (!entry) return false;
        if (findBriefNote(entry.files, target) !== null) return true;
        return !hasPerMeetingBriefs(entry.files) && entry.hasLegacyReadme;
      }
      return findBriefNote(files, target) !== null;
    },
    [files, sharedEntries],
  );

  return { loaded, files, hasBrief };
}
