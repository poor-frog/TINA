/** Phase 2 unit tests: LiveLookupTray safety/privacy/bounds/preview + LiveAssistRunningView
 *  1-click read-only lookup and suggestion buttons (including adversarial review fixes). */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";

import {
  LiveLookupTray,
  MAX_LIVE_LOOKUP_RESULTS,
  anonymizeLookupQuery,
  extractLookupCitations,
  sanitizeLookupUrl,
  upsertLiveLookupEntry,
  type LiveLookupEntry,
} from "../LiveLookupTray";
import { LiveAssistRunningView } from "../../surfaces/LiveAssistRunningView";
import { EMPTY_LIVE_ASSIST_DRAFT, type LiveMeetingStateSnapshot } from "../../surfaces/liveMeetingStateApi";

describe("LiveLookupTray helpers", () => {
  it("strips @file before @mention, all workspace root dirs, secrets, IPs, hosts, phones, and speaker prefixes", () => {
    const cleaned = anonymizeLookupQuery(
      "Alice (PM): Compare @file:docs/secret-spec.md wiki/roadmap.md OTel vs Langfuse for @bob ops@acme.com https://internal.local/doc localhost:8080 10.0.0.1 1.1.1.1 sk-1234567890abcdef (+84) 912 345 678 notes/private/q4.md",
    );
    expect(cleaned).not.toContain("Alice (PM):");
    expect(cleaned).not.toContain("docs/secret-spec.md");
    expect(cleaned).not.toContain("wiki/roadmap.md");
    expect(cleaned).not.toContain("notes/private/q4.md");
    expect(cleaned).not.toContain("ops@acme.com");
    expect(cleaned).not.toContain("internal.local");
    expect(cleaned).not.toContain("localhost:8080");
    expect(cleaned).not.toContain("10.0.0.1");
    expect(cleaned).not.toContain("1.1.1.1");
    expect(cleaned).not.toContain("sk-1234567890abcdef");
    expect(cleaned).not.toContain("912 345 678");
    expect(cleaned).not.toContain("@bob");
    expect(cleaned).toContain("OTel vs Langfuse");

    // Generic topic prefixes stay intact
    expect(anonymizeLookupQuery("Question: OpenTelemetry pricing 2026")).toBe("Question: OpenTelemetry pricing 2026");
  });

  it("sanitizes citations, preserves balanced parens & bracketed @file paths, and appends workspace slug", () => {
    expect(sanitizeLookupUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeLookupUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeLookupUrl("https://user:pass@example.com/secret")).toBeNull();
    expect(sanitizeLookupUrl("https://example.com/docs")).toBe("https://example.com/docs");

    const cites = extractLookupCitations(
      [
        { url: "javascript:alert(1)", title: "Bad" },
        { url: "https://example.com/guide", title: "Guide" },
      ],
      "See [React](https://en.wikipedia.org/wiki/React_(software)), [@file:notes/roadmap.md], @file:../etc/passwd and [Unsafe](data:text/plain,hi).",
      "shared-team",
    );
    expect(cites).toEqual([
      { label: "Guide", href: "https://example.com/guide", kind: "external" },
      { label: "React", href: "https://en.wikipedia.org/wiki/React_(software)", kind: "external" },
      {
        label: "notes/roadmap.md",
        href: "/api/workspace/file?path=notes%2Froadmap.md&slug=shared-team",
        kind: "workspace",
        workspacePath: "notes/roadmap.md",
      },
    ]);
  });

  it("caps stored lookup entries at 10, returns evictedIds, and updates existing entries by id", () => {
    let list: LiveLookupEntry[] = [];
    const evicted: string[] = [];
    for (let i = 0; i < 12; i++) {
      const res = upsertLiveLookupEntry(list, {
        id: `entry-${i}`,
        query: `Q${i}`,
        source: "internal",
        status: "ready",
        summary: `S${i}`,
        citations: [],
        createdAtMs: i,
      });
      list = res.entries;
      evicted.push(...res.evictedIds);
    }
    expect(list).toHaveLength(MAX_LIVE_LOOKUP_RESULTS);
    expect(list[0].id).toBe("entry-11");
    expect(evicted).toEqual(["entry-0", "entry-1"]);

    const updated = upsertLiveLookupEntry(list, {
      ...list[2],
      summary: "Updated summary",
    });
    expect(updated.entries).toHaveLength(MAX_LIVE_LOOKUP_RESULTS);
    expect(updated.evictedIds).toEqual([]);
    expect(updated.entries[2].summary).toBe("Updated summary");
  });
});

describe("LiveLookupTray component", () => {
  afterEach(() => cleanup());

  it("requires confirmation in editable Web Lookup preview and hides when researchAvailable flips false", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    const { rerender } = render(
      <LiveLookupTray
        entries={[]}
        researchAvailable
        webPreview={{ itemId: "sug-1", initialQuery: "OpenTelemetry 2026 release notes" }}
        onConfirmWebLookup={onConfirm}
        onCancelWebLookup={onCancel}
      />,
    );

    const input = screen.getByLabelText("Web lookup query") as HTMLInputElement;
    expect(input.value).toBe("OpenTelemetry 2026 release notes");
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "OpenTelemetry Python SDK release" } });
    fireEvent.click(screen.getByRole("button", { name: "Search web" }));
    expect(onConfirm).toHaveBeenCalledWith("OpenTelemetry Python SDK release");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    rerender(
      <LiveLookupTray
        entries={[]}
        researchAvailable={false}
        webPreview={{ itemId: "sug-1", initialQuery: "OpenTelemetry 2026 release notes" }}
        onConfirmWebLookup={onConfirm}
        onCancelWebLookup={onCancel}
      />,
    );
    expect(screen.queryByLabelText("Web lookup query")).toBeNull();
    expect(onCancel).toHaveBeenCalledTimes(2);
  });

  it("supports expand/collapse, disables actions on empty ready summary, and hides Send to chat in meetingsOnly", () => {
    const longSummary = "Line 1\nLine 2\nLine 3\nLine 4\nLine 5 hidden unless expanded";
    const entry: LiveLookupEntry = {
      id: "internal:q1:1",
      itemId: "q1",
      query: "What is our Q4 SLA?",
      source: "internal",
      status: "ready",
      summary: longSummary,
      citations: [
        {
          label: "notes/sla.md",
          href: "/api/workspace/file?path=notes%2Fsla.md&slug=ws-1",
          kind: "workspace",
          workspacePath: "notes/sla.md",
        },
      ],
      segmentId: "seg-42",
      startMs: 95_000,
      createdAtMs: 100_000,
    };
    const emptyEntry: LiveLookupEntry = {
      id: "internal:q2:1",
      query: "Empty query",
      source: "internal",
      status: "ready",
      summary: "",
      citations: [],
      createdAtMs: 101_000,
    };
    const onCopy = vi.fn();
    const onSendToChat = vi.fn();
    const onJump = vi.fn();
    const onDismiss = vi.fn();

    const { rerender } = render(
      <LiveLookupTray
        entries={[entry, emptyEntry]}
        onCopy={onCopy}
        onSendToChat={onSendToChat}
        onJumpToSource={onJump}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getAllByText("Internal")).toHaveLength(2);
    expect(screen.getByText("notes/sla.md").closest("a")?.getAttribute("href")).toBe(
      "/api/workspace/file?path=notes%2Fsla.md&slug=ws-1",
    );
    // Only the non-empty summary gets Copy / Send to chat
    expect(screen.getAllByRole("button", { name: "Copy" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Send to chat" })).toHaveLength(1);

    // Show more / Show less toggle works
    const expandBtn = screen.getByRole("button", { name: "Show more" });
    fireEvent.click(expandBtn);
    expect(screen.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: /^What is our Q4 SLA\?/ }));
    expect(onJump).toHaveBeenCalledWith({ segmentId: "seg-42", startMs: 95_000 });

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(onCopy).toHaveBeenCalledWith(entry);

    fireEvent.click(screen.getByRole("button", { name: "Send to chat" }));
    expect(onSendToChat).toHaveBeenCalledWith(entry);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss lookup for What is our Q4 SLA?" }));
    expect(onDismiss).toHaveBeenCalledWith(entry.id);

    rerender(
      <LiveLookupTray
        entries={[entry]}
        meetingsOnly
        webPreview={{ itemId: "s1", initialQuery: "query" }}
        onConfirmWebLookup={vi.fn()}
        onSendToChat={onSendToChat}
      />,
    );
    expect(screen.queryByRole("button", { name: "Send to chat" })).toBeNull();
    expect(screen.queryByLabelText("Web lookup query")).toBeNull();
  });
});

describe("LiveAssistRunningView 1-click read-only actions", () => {
  afterEach(() => cleanup());

  const makeState = (researchAvailable: boolean, readonly = false): LiveMeetingStateSnapshot => ({
    configured: true,
    enabled: true,
    can_configure: true,
    readonly,
    revision: 1,
    research_available: researchAvailable,
    goal: { text: "Align on Q4 plan", revision: 1 },
    items: [
      {
        id: "q-open",
        type: "question",
        text: "Did we sign off the staging budget?",
        status: "open",
        revision: 1,
        human: false,
        provisional: false,
        stale: false,
        evidence: [{ quote: "Did we sign off the staging budget?", start_ms: 15_000, segment_id: "s1" }],
      },
      {
        id: "q-stale",
        type: "question",
        text: "Stale question?",
        status: "open",
        revision: 1,
        human: false,
        provisional: false,
        stale: true,
        evidence: [],
      },
      {
        id: "sug-research",
        type: "suggestion",
        text: "Check latest OTel collector pricing",
        status: "proposed",
        revision: 1,
        human: false,
        provisional: false,
        stale: false,
        details: { suggestion_kind: "research" },
        evidence: [{ quote: "What does OTel collector cost?", start_ms: 30_000, segment_id: "s2" }],
      },
      {
        id: "sug-stall",
        type: "suggestion",
        text: "Discussion stalled on rollout order",
        status: "proposed",
        revision: 1,
        human: false,
        provisional: false,
        stale: false,
        details: { suggestion_kind: "stall" },
        evidence: [{ quote: "We keep looping on rollout order.", start_ms: 45_000, segment_id: "s3" }],
      },
      {
        id: "sug-angle",
        type: "suggestion",
        text: "Consider failure mode during cutover",
        status: "proposed",
        revision: 1,
        human: false,
        provisional: false,
        stale: false,
        details: { suggestion_kind: "angle" },
        evidence: [{ quote: "Cutover takes ten minutes.", start_ms: 60_000, segment_id: "s4" }],
      },
    ],
  });

  it("hides Web Lookup when research_available is false, hides raw suggestion_kind, blocks stale quick actions, and never mutates state", () => {
    const onAction = vi.fn(async () => true);
    const onLookupInternal = vi.fn();
    const onOpenWebLookup = vi.fn();
    const onAskSuggestion = vi.fn();

    const { rerender } = render(
      <LiveAssistRunningView
        meetingId="10"
        meetingTitle="Weekly Sync"
        state={makeState(false)}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        onAction={onAction}
        onRetryDraft={vi.fn()}
        onLookupInternal={onLookupInternal}
        onOpenWebLookup={onOpenWebLookup}
        onAskSuggestion={onAskSuggestion}
      />,
    );

    expect(screen.queryByRole("button", { name: "Web Lookup" })).toBeNull();
    expect(screen.queryByText(/suggestion kind:/i)).toBeNull();
    // Stale question does NOT show quick lookup action (only q-open and sug-research)
    const internalBtns = screen.getAllByRole("button", { name: "Check Wiki & Tasks" });
    expect(internalBtns).toHaveLength(2);
    fireEvent.click(internalBtns[0]);
    expect(onLookupInternal).toHaveBeenCalledWith(expect.objectContaining({ id: "q-open" }));

    fireEvent.click(screen.getByRole("button", { name: "Break stall" }));
    expect(onAskSuggestion).toHaveBeenCalledWith(expect.objectContaining({ id: "sug-stall" }), "stall");

    fireEvent.click(screen.getByRole("button", { name: "Ask angle" }));
    expect(onAskSuggestion).toHaveBeenCalledWith(expect.objectContaining({ id: "sug-angle" }), "angle");
    expect(onAction).not.toHaveBeenCalled();

    // Turning research_available on exposes Web Lookup without allowing edits when readonly
    rerender(
      <LiveAssistRunningView
        meetingId="10"
        meetingTitle="Weekly Sync"
        state={makeState(true, true)}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        onAction={onAction}
        onRetryDraft={vi.fn()}
        onLookupInternal={onLookupInternal}
        onOpenWebLookup={onOpenWebLookup}
        onAskSuggestion={onAskSuggestion}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Web Lookup" }));
    expect(onOpenWebLookup).toHaveBeenCalledWith(expect.objectContaining({ id: "sug-research" }));
    expect(screen.queryByRole("button", { name: "Edit meeting goal" })).toBeNull();
    expect(onAction).not.toHaveBeenCalled();

    // meetingsOnly hides all lookup/suggestion actions
    rerender(
      <LiveAssistRunningView
        meetingId="10"
        meetingTitle="Weekly Sync"
        state={makeState(true)}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={EMPTY_LIVE_ASSIST_DRAFT}
        meetingsOnly
        onAction={onAction}
        onRetryDraft={vi.fn()}
        onLookupInternal={onLookupInternal}
        onOpenWebLookup={onOpenWebLookup}
        onAskSuggestion={onAskSuggestion}
      />,
    );
    expect(screen.queryByRole("button", { name: "Check Wiki & Tasks" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Web Lookup" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Break stall" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Ask angle" })).toBeNull();
  });
});
