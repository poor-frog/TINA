"use client";
/** Hook owning single-flight polling + S3 settle refresh for per-meeting Private and Shared Briefs
 *  in `MeetingPrepWorkspace`. Never aborts slow in-flight S3 fetches when settle timers fire. */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  briefNotePath,
  extractSharedBriefText,
  findBriefNote,
  hasPerMeetingBriefs,
  isExampleNote,
} from "../surfaces/briefNote";
import { listWorkspaceTree, readActiveSet, readWorkspaceFile } from "../surfaces/workspaceApi";
import { notifyBriefChanged } from "./useOwnBriefIndex";

const BRIEF_POLL_MS = 12_000;
const S3_SYNC_SETTLE_DELAYS_MS = [1_800, 4_200] as const;

export interface OwnBriefNote {
  path: string;
  text: string;
  slug: string;
  workspacePath: string;
}

export interface SharedBriefNote {
  path: string;
  text: string;
  isLegacyReadme: boolean;
}

export function useMeetingBriefPolling({
  meetingId,
  nativeId,
  workspaceId,
  headline,
  readOnly,
  meetingsOnly,
  onResetExpanded,
}: {
  meetingId: string;
  nativeId?: string;
  workspaceId?: string;
  headline: string;
  readOnly: boolean;
  meetingsOnly: boolean;
  onResetExpanded?: () => void;
}) {
  const [sharedBriefState, setSharedBriefState] = useState<"loading" | "none" | "ready">("loading");
  const [sharedBrief, setSharedBrief] = useState<SharedBriefNote | null>(null);
  const [ownBrief, setOwnBrief] = useState<OwnBriefNote | null>(null);
  const [ownBriefLoading, setOwnBriefLoading] = useState(false);
  const [briefError, setBriefError] = useState("");

  const mountedRef = useRef(true);
  const activeBriefLoaderRef = useRef<(() => void) | null>(null);
  const settleTimersRef = useRef<number[]>([]);
  const hadBriefRef = useRef(false);
  const sharedBriefWorkspaceRef = useRef<string | null>(null);
  const hasSharedBriefRef = useRef(false);
  const ownBriefRef = useRef<OwnBriefNote | null>(ownBrief);
  ownBriefRef.current = ownBrief;
  const onResetExpandedRef = useRef(onResetExpanded);
  onResetExpandedRef.current = onResetExpanded;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const timer of settleTimersRef.current) window.clearTimeout(timer);
      settleTimersRef.current = [];
    };
  }, []);

  useEffect(() => {
    setSharedBrief(null);
    setOwnBrief(null);
    hadBriefRef.current = false;
    sharedBriefWorkspaceRef.current = null;
    hasSharedBriefRef.current = false;
  }, [meetingId]);

  const scheduleBriefRefresh = useCallback((immediate = true) => {
    if (immediate) activeBriefLoaderRef.current?.();
    for (const timer of settleTimersRef.current) window.clearTimeout(timer);
    settleTimersRef.current = S3_SYNC_SETTLE_DELAYS_MS.map((delayMs) =>
      window.setTimeout(() => {
        if (mountedRef.current) activeBriefLoaderRef.current?.();
      }, delayMs),
    );
  }, []);

  // Poll shared workspace per-meeting brief (`kg/entities/meeting/brief-*.md`, with legacy README.md fallback).
  // Single-flight + queued follow-up so S3 settle timers never abort a slow in-flight fetch.
  useEffect(() => {
    if (!workspaceId || meetingsOnly) {
      sharedBriefWorkspaceRef.current = null;
      hasSharedBriefRef.current = false;
      setSharedBriefState("none");
      setSharedBrief(null);
      return;
    }
    let alive = true;
    let inFlight = false;
    let pendingReload = false;
    const slug = workspaceId;
    setBriefError("");
    if (sharedBriefWorkspaceRef.current !== slug) {
      sharedBriefWorkspaceRef.current = slug;
      hasSharedBriefRef.current = false;
      hadBriefRef.current = false;
      setSharedBrief(null);
      onResetExpandedRef.current?.();
      setSharedBriefState("loading");
    } else if (!hasSharedBriefRef.current) {
      setSharedBriefState("loading");
    }

    const load = async () => {
      if (!alive) return;
      if (inFlight) {
        pendingReload = true;
        return;
      }
      inFlight = true;
      try {
        // 1. Primary: per-meeting brief under kg/entities/meeting/ in the shared workspace
        const files = await listWorkspaceTree({ slug });
        if (!alive) return;
        const matchedPath = findBriefNote(files, {
          title: headline,
          nativeId,
          meetingId,
        });
        if (matchedPath) {
          const text = await readWorkspaceFile(matchedPath, { slug });
          if (!alive) return;
          if (text?.trim() && !isExampleNote(text)) {
            hasSharedBriefRef.current = true;
            setSharedBrief({ path: matchedPath, text, isLegacyReadme: false });
            setSharedBriefState("ready");
            setBriefError("");
            if (!hadBriefRef.current) {
              hadBriefRef.current = true;
              notifyBriefChanged();
            }
            return;
          }
        }

        // 2. Legacy fallback: only read README.md when this workspace has not migrated to per-meeting briefs yet
        if (hasPerMeetingBriefs(files)) {
          hasSharedBriefRef.current = false;
          setSharedBrief(null);
          setSharedBriefState("none");
          setBriefError("");
          return;
        }

        const readmeText = await readWorkspaceFile("README.md", { slug });
        if (!alive) return;
        setBriefError("");
        const extracted = extractSharedBriefText(readmeText);
        if (!extracted) {
          hasSharedBriefRef.current = false;
          setSharedBrief(null);
          setSharedBriefState("none");
        } else {
          hasSharedBriefRef.current = true;
          setSharedBrief({ path: "README.md", text: extracted, isLegacyReadme: true });
          setSharedBriefState("ready");
          if (!hadBriefRef.current) {
            hadBriefRef.current = true;
            notifyBriefChanged();
          }
        }
      } catch {
        if (alive) {
          setBriefError("Could not read the shared brief. Retry in a moment.");
          if (!hasSharedBriefRef.current) setSharedBriefState("none");
        }
      } finally {
        inFlight = false;
        if (alive && pendingReload) {
          pendingReload = false;
          void load();
        }
      }
    };

    const triggerLoad = () => {
      void load();
    };
    activeBriefLoaderRef.current = triggerLoad;
    void load();
    const refresh = () => {
      if (document.visibilityState === "visible") void load();
    };
    const interval = window.setInterval(refresh, BRIEF_POLL_MS);
    window.addEventListener("focus", refresh);
    return () => {
      alive = false;
      if (activeBriefLoaderRef.current === triggerLoad) activeBriefLoaderRef.current = null;
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
    };
  }, [meetingId, nativeId, workspaceId, headline, meetingsOnly]);

  // Poll private brief note when unbound (single-flight + queued follow-up)
  useEffect(() => {
    if (workspaceId || readOnly || meetingsOnly) {
      setOwnBrief(null);
      setOwnBriefLoading(false);
      return;
    }
    let alive = true;
    let inFlight = false;
    let pendingReload = false;
    setBriefError("");
    setOwnBriefLoading((prev) => prev || ownBriefRef.current === null);

    const look = async () => {
      if (!alive) return;
      if (inFlight) {
        pendingReload = true;
        return;
      }
      inFlight = true;
      try {
        const mounts = (await readActiveSet()).active.filter((mount) => mount.role === "private" && mount.write);
        if (!alive) return;
        const trees = await Promise.all(
          mounts.map(async (mount) => ({ mount, files: await listWorkspaceTree({ slug: mount.slug }) })),
        );
        if (!alive) return;
        const canonical = [
          briefNotePath({ meetingId }),
          briefNotePath({ meetingId, nativeId }),
        ];
        const rank = (files: string[]) => {
          const position = canonical.findIndex((path) => files.includes(path));
          return position < 0 ? 2 : position;
        };
        const ordered = trees.sort((a, b) => rank(a.files) - rank(b.files));
        for (const { mount, files } of ordered) {
          const path = findBriefNote(files, {
            title: headline,
            nativeId,
            meetingId,
          });
          if (!path) continue;
          const text = await readWorkspaceFile(path, { slug: mount.slug });
          if (!text?.trim() || isExampleNote(text)) continue;
          if (alive) {
            setOwnBrief({ path, text, slug: mount.slug, workspacePath: mount.path });
            setOwnBriefLoading(false);
            setBriefError("");
            if (!hadBriefRef.current) {
              hadBriefRef.current = true;
              notifyBriefChanged();
            }
          }
          return;
        }
        if (alive) {
          setOwnBrief(null);
          setOwnBriefLoading(false);
          setBriefError("");
        }
      } catch {
        if (alive) {
          setOwnBriefLoading(false);
          setBriefError("Could not check your private brief. Retry in a moment.");
        }
      } finally {
        inFlight = false;
        if (alive && pendingReload) {
          pendingReload = false;
          void look();
        }
      }
    };

    const triggerLook = () => {
      void look();
    };
    activeBriefLoaderRef.current = triggerLook;
    void look();
    const refresh = () => {
      if (document.visibilityState === "visible") void look();
    };
    const interval = window.setInterval(refresh, BRIEF_POLL_MS);
    window.addEventListener("focus", refresh);
    return () => {
      alive = false;
      if (activeBriefLoaderRef.current === triggerLook) activeBriefLoaderRef.current = null;
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
    };
  }, [meetingId, nativeId, workspaceId, headline, readOnly, meetingsOnly]);

  return {
    sharedBriefState,
    sharedBrief,
    ownBrief,
    ownBriefLoading,
    briefError,
    scheduleBriefRefresh,
  };
}
