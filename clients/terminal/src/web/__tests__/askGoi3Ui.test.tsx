import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  ArtifactCard,
  ArtifactPane,
  artifactFilename,
  clearResearchNoteCache,
  extractMessageArtifact,
  extractResearchNoteRef,
} from "../ArtifactPreview";
import { VoicePersonaCard } from "../VoicePersonaCard";
import { VoiceSelector } from "../VoiceSelector";
import { VoiceSettings } from "../../surfaces/voiceSettings";
import { MeetingBottomPlayer } from "../MeetingBottomPlayer";
import { MeetingSidePanel } from "../MeetingSidePanel";
import { OPEN_ENTITY_EVENT } from "../../canvas/actions";
import { AskTinaView } from "../AskTinaView";
import type { ChatStreamCallbacks } from "../../surfaces/chatStream";

const mockStreamChatTurn = vi.fn();
const mockSaveWorkspaceDocument = vi.fn();
const mockReadWorkspaceDocument = vi.fn();

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: (...args: unknown[]) => mockStreamChatTurn(...args),
}));

vi.mock("../../surfaces/sessionsApi", () => ({
  listSessions: vi.fn(async () => []),
  sessionHistory: vi.fn(async () => ({ turns: [] })),
  deleteSession: vi.fn(async () => undefined),
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: vi.fn(async () => []),
  readActiveSet: vi.fn(async () => ({ subject: "u1", active: [] })),
  readWorkspaceDocument: (...args: unknown[]) => mockReadWorkspaceDocument(...args),
  readWorkspaceGit: vi.fn(async () => ({ commits: [] })),
  readWorkspaceGitDiff: vi.fn(async () => ({ sha: "", diff: "" })),
  saveWorkspaceDocument: (...args: unknown[]) => mockSaveWorkspaceDocument(...args),
  uploadWorkspaceFiles: vi.fn(async () => []),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  mockStreamChatTurn.mockReset();
  mockSaveWorkspaceDocument.mockReset();
  mockReadWorkspaceDocument.mockReset();
  clearResearchNoteCache();
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe("Gói 3 — Artifact, Voice Selector + Persona, Transcription Sync + Audio Player", () => {
  it("detects structured artifacts, generates safe .md filenames, and renders ArtifactPane controls", async () => {
    expect(artifactFilename("Đề xuất kế hoạch Q4: Launch / Recap!")).toBe("de-xuat-ke-hoach-q4-launch-recap.md");
    expect(artifactFilename("   ")).toBe("tina-artifact.md");

    // Unclosed trailing code fence (``` or ~~~) and short streaming text must NOT trigger an Artifact
    expect(
      extractMessageArtifact({
        messageId: "m-fence",
        userPrompt: "Show markdown example",
        text: "```md\n# Fake Heading Inside Fence\nSubject: Fake Email\n" + "x".repeat(400),
      }),
    ).toBeNull();
    expect(
      extractMessageArtifact({
        messageId: "m-stream-short",
        userPrompt: "/prep Sync",
        text: "# Weekly Sync Brief",
        streaming: true,
      }),
    ).toBeNull();
    // Short plain reply is ignored
    expect(
      extractMessageArtifact({
        messageId: "m0",
        text: "Sure, I can help with that tomorrow.",
        userPrompt: "Can you help?",
      }),
    ).toBeNull();

    // Email draft detected from Subject line
    const emailArt = extractMessageArtifact({
      messageId: "m1",
      userPrompt: "/draft Follow-up email for client",
      text: "Subject: Q4 Rollout Follow-up\n\nHi team,\n\nThanks for joining today's review. We confirmed the rollout milestone for December 20, with final QA due two days earlier.\n\nBest,\nTina",
    });
    expect(emailArt).toMatchObject({ kind: "email", title: "Q4 Rollout Follow-up" });

    // Multi-heading long doc detected without slash command
    const docArt = extractMessageArtifact({
      messageId: "m2",
      userPrompt: "Write a brief architecture summary",
      text: [
        "# Architecture Summary",
        "This section explains the overall streaming flow between the browser client, the terminal proxy, and the agent worker.",
        "## Key Components",
        "- Resumable SSE stream cursor persisted in session storage.",
        "- Workspace commit card showing modified Markdown files with unified diff preview.",
        "## Verification",
        "All static isolation, graph, and contract conformance gates must remain green prior to deployment.",
      ].join("\n\n"),
    });
    expect(docArt).toMatchObject({ kind: "document", title: "Architecture Summary" });

    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const createUrl = vi.fn(() => "blob:artifact-md");
    const revokeUrl = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = createUrl; static revokeObjectURL = revokeUrl; });

    const onSelect = vi.fn();
    const onSave = vi.fn();
    const onClose = vi.fn();
    render(
      <ArtifactPane
        artifact={emailArt!}
        artifacts={[emailArt!, docArt!]}
        onSelectArtifact={onSelect}
        onSaveToKnowledge={onSave}
        onClose={onClose}
      />,
    );

    const pane = screen.getByTestId("artifact-pane");
    expect(pane.textContent).toContain("1/2");
    fireEvent.click(within(pane).getByRole("button", { name: "Next artifact" }));
    expect(onSelect).toHaveBeenCalledWith("m2");

    fireEvent.click(within(pane).getByRole("button", { name: "Markdown" }));
    expect(screen.getByTestId("artifact-markdown-source").textContent).toContain("Subject: Q4 Rollout Follow-up");

    fireEvent.click(within(pane).getByRole("button", { name: "Copy artifact Markdown" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));

    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    fireEvent.click(within(pane).getByRole("button", { name: "Download artifact as Markdown" }));
    expect(createUrl).toHaveBeenCalledTimes(1);
    // Deferred revoke for Safari/WebKit compatibility
    expect(revokeUrl).not.toHaveBeenCalled();
    const revokeIdx = setTimeoutSpy.mock.calls.findIndex(([, delay]) => delay === 1500);
    expect(revokeIdx).toBeGreaterThanOrEqual(0);
    const revokeTimerId = setTimeoutSpy.mock.results[revokeIdx]?.value as ReturnType<typeof window.setTimeout> | undefined;
    if (revokeTimerId !== undefined) window.clearTimeout(revokeTimerId);
    const revokeCallback = setTimeoutSpy.mock.calls[revokeIdx]?.[0] as () => void;
    // Replacing global URL before the deferred revoke fires must NOT leak into a later stub.
    const nextRevokeUrl = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = createUrl; static revokeObjectURL = nextRevokeUrl; });
    revokeCallback();
    revokeCallback();
    expect(revokeUrl).toHaveBeenCalledTimes(1);
    expect(revokeUrl).toHaveBeenCalledWith("blob:artifact-md");
    expect(nextRevokeUrl).not.toHaveBeenCalled();
    setTimeoutSpy.mockRestore();

    fireEvent.click(within(pane).getByRole("button", { name: "Save artifact to Knowledge" }));
    expect(onSave).toHaveBeenCalledWith(emailArt);

    // Escape yields when another visible popover/listbox/dialog is open (does NOT close ArtifactPane)
    const popover = document.createElement("div");
    popover.setAttribute("role", "listbox");
    document.body.appendChild(popover);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    popover.remove();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("preserves ArtifactPane Markdown viewMode when hidden (active=false) and ignores Escape while hidden", () => {
    const art = extractMessageArtifact({
      messageId: "m-tab",
      userPrompt: "/prep Sync",
      text: "# Sync Plan\n\n## Agenda\nReview launch timeline and owner commitments before Friday.",
    })!;
    const onClose = vi.fn();
    const { rerender } = render(<ArtifactPane artifact={art} active onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Markdown" }));
    expect(screen.getByTestId("artifact-markdown-source")).toBeTruthy();

    rerender(<ArtifactPane artifact={art} active={false} onClose={onClose} />);
    expect(screen.getByTestId("artifact-pane").hasAttribute("hidden")).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    rerender(<ArtifactPane artifact={art} active onClose={onClose} />);
    expect(screen.getByTestId("artifact-markdown-source")).toBeTruthy();
  });

  it("opens docked ArtifactPane from AskTinaView inline ArtifactCard and saves to Knowledge", async () => {
    mockSaveWorkspaceDocument.mockResolvedValue({ path: "notes/brief.md" });
    mockStreamChatTurn.mockImplementationOnce(async (_req: unknown, cb: ChatStreamCallbacks) => {
      cb.onDelta(
        "# Weekly Sync Brief\n\n## Goals\nAlign on Q4 deliverables, confirm release owners, and review open customer feedback before Friday.\n\n## Open Questions\n1. Is staging capacity sufficient?\n2. Who owns the migration checklist?",
      );
      return { sawVisibleOutput: true, terminal: true, aborted: false };
    });

    render(
      <AskTinaView
        meetings={[]}
        initialPrompt={null}
        onConsumeInitialPrompt={() => undefined}
        hideModelSettings
      />,
    );

    const input = screen.getByRole("combobox", { name: "Message Ask Tina" });
    fireEvent.change(input, { target: { value: "/prep Weekly Sync" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const card = await screen.findByTestId("artifact-card");
    expect(card.getAttribute("data-artifact-kind")).toBe("brief");
    expect(card.textContent).toContain("Weekly Sync Brief");

    fireEvent.click(within(card).getByRole("button", { name: /Open meeting brief: Weekly Sync Brief/i }));
    const pane = await screen.findByTestId("artifact-pane");
    expect(pane.getAttribute("data-variant")).toBe("docked");

    // Left Chat sessions sidebar auto-collapses when opening the note/artifact, and can still re-open normally.
    const sessionsAside = screen.getByLabelText("Chat sessions");
    expect(sessionsAside.classList.contains("collapsed")).toBe(true);
    const toggleBtn = screen.getByRole("button", { name: "Toggle chat history" });
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggleBtn);
    expect(sessionsAside.classList.contains("collapsed")).toBe(false);
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");

    // Dispatching OPEN_ENTITY_EVENT (e.g. OpenUI "Open note" @OpenEntity) also auto-collapses the sidebar.
    window.dispatchEvent(
      new CustomEvent(OPEN_ENTITY_EVENT, { detail: { path: "notes/research/2026-12-22-a7462ed28e0e.md" } }),
    );
    await waitFor(() => expect(sessionsAside.classList.contains("collapsed")).toBe(true));
    fireEvent.click(toggleBtn);
    expect(sessionsAside.classList.contains("collapsed")).toBe(false);

    fireEvent.click(within(pane).getByRole("button", { name: "Save artifact to Knowledge" }));
    await waitFor(() => expect(mockSaveWorkspaceDocument).toHaveBeenCalledTimes(1));
    const savedCall = mockSaveWorkspaceDocument.mock.calls[0]?.[0] as { path?: string; content?: string } | undefined;
    expect(savedCall?.path).toContain("weekly-sync-brief");

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("artifact-pane")).toBeNull());
  });

  it("renders VoicePersonaCard state previews, VoiceSelector filters, and inline sample preview in VoiceSettings", async () => {
    const { rerender, unmount } = render(
      <VoicePersonaCard voiceName="Trúc Ly" statusText="Ready" ready />,
    );
    const card = screen.getByTestId("voice-persona-card");
    const orb = within(card).getByTestId("lucian-voice-orb");
    expect(orb.getAttribute("data-layout")).toBe("centered");
    expect(orb.querySelector("canvas")).toBeTruthy();
    expect(card.getAttribute("data-persona-state")).toBe("idle");
    fireEvent.click(within(card).getByRole("button", { name: "Listening" }));
    expect(card.getAttribute("data-persona-state")).toBe("listen");
    expect(orb.getAttribute("data-state")).toBe("listen");
    // Clicking the orb cycles through states (listen -> think -> speak)
    fireEvent.click(within(orb).getByRole("button", { name: "Preview voice orb state" }));
    expect(card.getAttribute("data-persona-state")).toBe("think");
    rerender(<VoicePersonaCard voiceName="Trúc Ly" statusText="Ready" ready previewBusy />);
    expect(card.getAttribute("data-persona-state")).toBe("think");
    rerender(<VoicePersonaCard voiceName="Trúc Ly" statusText="Ready" ready previewPlaying />);
    expect(card.getAttribute("data-persona-state")).toBe("speak");
    rerender(<VoicePersonaCard voiceName="Trúc Ly" statusText="Ready" ready compact />);
    expect(within(card).getByTestId("lucian-voice-orb").getAttribute("data-layout")).toBe("inline");
    unmount();

    const onPreview = vi.fn();
    const { rerender: rerenderSel, unmount: unmountSel } = render(
      <VoiceSelector
        value="auto"
        onChange={vi.fn()}
        canPreview
        hideDefaultTag
        formatLabel={(opt) => (opt.isDefault ? `${opt.label} (default)` : opt.label)}
        onPreviewVoice={onPreview}
        options={[
          { value: "auto", label: "Trúc Ly", region: "Bắc", isDefault: true },
          { value: "Mai Anh", label: "Mai Anh", region: "Bắc" },
          { value: "Minh Quân", label: "Minh Quân", region: "Nam" },
          { value: "Bảo Ngọc", label: "Bảo Ngọc", region: "Trung" },
        ]}
      />,
    );
    // Radio IDs never contain spaces even when option values have spaces
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio.id).not.toMatch(/\s/);
    }
    // hideDefaultTag avoids duplicating "Default" badge beside "(default)"
    expect(screen.queryByText("Default")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Nam" }));
    expect(screen.getAllByRole("radio")).toHaveLength(1);
    expect(screen.getByText("Minh Quân")).toBeTruthy();

    fireEvent.change(screen.getByRole("searchbox", { name: "Search voices" }), { target: { value: "xyz" } });
    expect(screen.getByText("No voices match your filter.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getAllByRole("radio")).toHaveLength(4);

    fireEvent.click(screen.getByRole("button", { name: "Play sample for Minh Quân" }));
    expect(onPreview).toHaveBeenCalledWith("Minh Quân");

    // Re-filter to "Nam", then refresh options without "Nam" -> stale regionFilter resets back to "all"
    fireEvent.click(screen.getByRole("button", { name: "Nam" }));
    expect(screen.getAllByRole("radio")).toHaveLength(1);
    rerenderSel(
      <VoiceSelector
        value="auto"
        onChange={vi.fn()}
        options={[
          { value: "auto", label: "Trúc Ly", region: "Bắc", isDefault: true },
          { value: "Mai Anh", label: "Mai Anh", region: "Bắc" },
        ]}
      />,
    );
    await waitFor(() => expect(screen.getAllByRole("radio")).toHaveLength(2));
    unmountSel();

    // End-to-end VoiceSettings (voiceOnly) inline sample preview caches Blob URLs (avoids 429) and does NOT dirty selection
    const previewBodies: unknown[] = [];
    let blobCounter = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/user/voice") {
          return Response.json({ prepare_new_bots: true, speech_voice: "auto", pronunciations: { TINA: "ti na" } });
        }
        if (url === "/api/bots/voice/services") {
          return Response.json({
            wake: { method: "livekit_wakeword", names: ["TINA ơi"], platforms: ["google_meet"], status: "ready" },
            voice_pipeline_configured: true,
            default_prepare_new_bots: true,
            tts: {
              configured: true,
              ready: true,
              busy: false,
              model: "vieneu",
              voice: "Trúc Ly",
              device: "cpu",
              profiles_supported: true,
              voices: [
                { id: "Trúc Ly", label: "Trúc Ly", region: "Bắc" },
                { id: "Mai Anh", label: "Mai Anh", region: "Nam" },
              ],
            },
          });
        }
        if (url === "/api/bots/voice/preview") {
          previewBodies.push(JSON.parse(String(init?.body || "{}")));
          return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "Content-Type": "audio/wav" } });
        }
        return new Response("", { status: 404 });
      }),
    );
    const createUrl = vi.fn(() => `blob:inline-sample-${++blobCounter}`);
    const revokeUrl = vi.fn();
    vi.stubGlobal("URL", class extends URL { static createObjectURL = createUrl; static revokeObjectURL = revokeUrl; });
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);

    const { unmount: unmountVoice } = render(<VoiceSettings voiceOnly />);
    const sampleBtn = await screen.findByRole("button", { name: "Play sample for Mai Anh" });
    await waitFor(() => expect((sampleBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(sampleBtn);

    await waitFor(() => expect(previewBodies).toHaveLength(1));
    expect(previewBodies[0]).toEqual({ voice: "Mai Anh", pronunciations: { TINA: "ti na" } });
    expect(await screen.findByLabelText("TINA voice preview")).toBeTruthy();
    // Auditioning does NOT silently switch saved radio selection or mark form dirty
    expect((screen.getByRole("radio", { name: /Mai Anh/i }) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText("All changes saved")).toBeTruthy();

    // Previewing Trúc Ly, then switching back to Mai Anh reuses cached Blob URL (no 3rd POST -> avoids 429)
    fireEvent.click(screen.getByRole("button", { name: "Preview voice" }));
    await waitFor(() => expect(previewBodies).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Play sample for Mai Anh" }));
    expect(previewBodies).toHaveLength(2);
    expect(revokeUrl).not.toHaveBeenCalled();

    // Unmount revokes all cached Blob URLs
    unmountVoice();
    expect(revokeUrl).toHaveBeenCalledWith("blob:inline-sample-1");
    expect(revokeUrl).toHaveBeenCalledWith("blob:inline-sample-2");
  });

  it("adds scrubber hover tooltip, remaining-time toggle, now-playing cue, and transcript follow-playback control", async () => {
    const { container, unmount } = render(
      <MeetingBottomPlayer
        fragments={[{ src: "/api/recordings/1/master?type=audio", duration: 120 }]}
        audioLoading={false}
        audioMessage=""
        isLive={false}
        fallbackDurationSec={120}
        copiedTranscript={false}
        chapters={[
          { id: "c1", title: "Intro", time: "00:00", seconds: 0 },
          { id: "c2", title: "Pricing Review", time: "01:00", seconds: 60 },
        ]}
        nowPlayingLabel="Sarah · Pricing Review"
        onCopyTranscript={vi.fn()}
      />,
    );

    const slider = screen.getByRole("slider", { name: "Seek in meeting recording" });
    expect(slider.getAttribute("aria-valuetext")).toBe("00:00 of 02:00");
    expect(screen.getByTestId("player-now-playing").textContent).toContain("Sarah · Pricing Review");

    // Hover scrubber at 75% -> 01:30 inside "Pricing Review"
    const scrubberWrap = slider.parentElement!;
    vi.spyOn(scrubberWrap, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 10,
      right: 200,
      bottom: 10,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.pointerMove(scrubberWrap, { clientX: 150 });
    const tooltip = await screen.findByTestId("scrubber-hover-tooltip");
    expect(tooltip.textContent).toContain("01:30");
    expect(tooltip.textContent).toContain("Pricing Review");

    // Near left edge -> edge-aligned (left: 8px, no translateX(-50%) clipping)
    fireEvent.pointerMove(scrubberWrap, { clientX: 4 });
    expect(screen.getByTestId("scrubber-hover-tooltip").style.left).toBe("8px");

    // Opening chapters drawer hides scrubber tooltip; Escape yields to modal dialog before closing drawer
    fireEvent.click(screen.getByRole("button", { name: "Toggle chapter rail" }));
    expect(screen.queryByTestId("scrubber-hover-tooltip")).toBeNull();
    expect(screen.getByRole("region", { name: "Meeting chapter rail" })).toBeTruthy();

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("region", { name: "Meeting chapter rail" })).toBeTruthy();
    modal.remove();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "Meeting chapter rail" })).toBeNull();

    // Toggle remaining time
    const durBtn = screen.getByRole("button", { name: "Show remaining time" });
    expect(durBtn.textContent).toContain("02:00");
    fireEvent.click(durBtn);
    expect(screen.getByRole("button", { name: "Show total duration" }).textContent).toContain("-02:00");
    expect(container.querySelector("audio")).toBeTruthy();
    unmount();

    // MeetingSidePanel transcript follow-playback pause on manual wheel scroll + Back to playing pill
    const onSegmentClick = vi.fn();
    render(
      <MeetingSidePanel
        meetingId="42"
        meeting={undefined}
        meetings={[]}
        firstName="Alex"
        meetingsOnly
        sideTab="transcript"
        onSideTabChange={vi.fn()}
        lines={[
          { id: "s1", t: "00:00", speaker: "Sarah", text: "Welcome everyone.", tsMs: 0, completed: true },
          { id: "s2", t: "00:05", speaker: "Alex", text: "Let us review the pricing plan.", tsMs: 5000, completed: true },
        ]}
        processedNotes={[]}
        voiceReplies={[]}
        meetingStartMs={0}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={vi.fn()}
        speakerFilter=""
        trackerFilter=""
        onClearSpeaker={vi.fn()}
        onClearTracker={vi.fn()}
        playableSegmentIds={new Set(["s1", "s2"])}
        activeSegmentId="s2"
        isAudioPlaying
        onSegmentClick={onSegmentClick}
        pendingPrompt={null}
        onConsumePendingPrompt={vi.fn()}
      />,
    );

    const activeRow = document.querySelector('[data-segment-id="s2"]') as HTMLElement;
    expect(activeRow).toBeTruthy();
    expect(activeRow.getAttribute("aria-current")).toBe("time");
    expect(activeRow.getAttribute("data-playing")).toBe("true");

    const followBtn = screen.getByRole("button", { name: /Following/i });
    expect(followBtn.getAttribute("aria-pressed")).toBe("true");

    const scrollContainer = activeRow.parentElement!;
    // Non-scrollable transcript (scrollHeight <= clientHeight) must NOT pause auto-follow on wheel
    Object.defineProperty(scrollContainer, "scrollHeight", { value: 120, configurable: true });
    Object.defineProperty(scrollContainer, "clientHeight", { value: 200, configurable: true });
    fireEvent.wheel(scrollContainer);
    expect(screen.getByRole("button", { name: /Following/i })).toBeTruthy();
    expect(screen.queryByTestId("transcript-jump-playing")).toBeNull();

    // Scrollable transcript: scrollbar drag / PageDown (onScroll) pauses auto-follow and surfaces "Back to playing"
    Object.defineProperty(scrollContainer, "scrollHeight", { value: 600, configurable: true });
    Object.defineProperty(scrollContainer, "clientHeight", { value: 200, configurable: true });
    fireEvent.scroll(scrollContainer);
    expect(await screen.findByRole("button", { name: /Follow paused/i })).toBeTruthy();
    const jumpPill = await screen.findByTestId("transcript-jump-playing");
    expect(jumpPill.textContent).toContain("Back to playing");

    fireEvent.click(jumpPill);
    expect(await screen.findByRole("button", { name: /Following/i })).toBeTruthy();
    expect(screen.queryByTestId("transcript-jump-playing")).toBeNull();
  });

  it("renders ArtifactCard safely with copy button", async () => {
    const onOpen = vi.fn();
    const onCopy = vi.fn();
    const art = extractMessageArtifact({
      messageId: "m-copy",
      userPrompt: "/recap Sync",
      text: "# Sync Recap\n\nWe agreed on all launch milestones, QA gates, and rollout dates for December.",
    })!;
    render(<ArtifactCard artifact={art} onOpen={onOpen} onCopy={onCopy} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy Sync Recap" }));
    expect(onCopy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /Open meeting recap: Sync Recap/i }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("auto-expands latest saved /research note inline, caches reads, handles retry, and reuses content in ArtifactPane (Option B)", async () => {
    const sampleNote = [
      "---",
      "type: research",
      "created_at: 2026-12-22T11:02:55+00:00",
      "---",
      "",
      "# Observability Comparison 2026",
      "",
      "## Executive Summary",
      "OpenTelemetry provides the vendor-neutral protocol while Langfuse and Arize Phoenix serve as specialized backends.",
      "",
      "## Comparison Matrix",
      "| Tool | Role | License |",
      "| --- | --- | --- |",
      "| OTel | Protocol | Apache 2.0 |",
      "| Langfuse | LLM Ops | MIT |",
    ].join("\n");

    // Security & extraction checks
    expect(
      extractResearchNoteRef("@file: notes/research/2026-12-22-a7462ed28e0e.md."),
    ).toEqual({ path: "notes/research/2026-12-22-a7462ed28e0e.md" });
    expect(
      extractResearchNoteRef("done", [
        {
          tool: "create_wiki",
          status: "done",
          args: { workspace: "team-alpha", path: "notes/research/2026-12-22-team.md" },
        },
      ]),
    ).toEqual({ path: "notes/research/2026-12-22-team.md", slug: "team-alpha" });
    expect(
      extractResearchNoteRef("done", [
        {
          tool: "create_wiki",
          status: "done",
          args: { workspace: "seed", path: "notes/research/../../etc/passwd.md" },
        },
      ]),
    ).toBeNull();
    expect(
      extractResearchNoteRef("done", [
        {
          tool: "create_wiki",
          status: "error",
          args: { workspace: "seed", path: "notes/research/2026-12-22-fail.md" },
        },
      ]),
    ).toBeNull();

    // Even a 1-line @file: citation under 160 chars qualifies as a research artifact when completed.
    const art = extractMessageArtifact({
      messageId: "m-res-1",
      userPrompt: "/research Compare OTel vs Langfuse",
      text: "@file: notes/research/2026-12-22-a7462ed28e0e.md.",
    });
    expect(art).toMatchObject({
      kind: "research",
      sourcePath: "notes/research/2026-12-22-a7462ed28e0e.md",
    });

    // 1. Collapsed by default does NOT fetch until user clicks Read
    mockReadWorkspaceDocument.mockResolvedValue({
      content: sampleNote,
      sha256: "abc",
      writable: true,
    });
    const onOpen = vi.fn();
    const onCopy = vi.fn();
    const { unmount } = render(
      <ArtifactCard artifact={art!} defaultExpanded={false} onOpen={onOpen} onCopy={onCopy} />,
    );
    expect(screen.queryByTestId("artifact-inline-reader")).toBeNull();
    expect(mockReadWorkspaceDocument).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Read .* inline/i }));
    const reader = await screen.findByTestId("artifact-inline-reader");
    expect(mockReadWorkspaceDocument).toHaveBeenCalledTimes(1);
    expect(mockReadWorkspaceDocument).toHaveBeenCalledWith("notes/research/2026-12-22-a7462ed28e0e.md", undefined);
    await waitFor(() => expect(reader.textContent).toContain("OpenTelemetry provides the vendor-neutral protocol"));
    expect(reader.textContent).toContain("Apache 2.0");
    expect(reader.textContent).not.toContain("type: research");
    expect(within(reader).getByTestId("scroll-fade-overlay")).toBeTruthy();

    // Copy passes full loaded Markdown note, not just the 1-line @file: message
    fireEvent.click(screen.getByRole("button", { name: /Copy Observability Comparison 2026/i }));
    expect(onCopy).toHaveBeenCalledWith(sampleNote);

    // Inline reader footer buttons carry Lucide icons cleanly
    expect(within(reader).getByRole("button", { name: "Collapse" }).querySelector("svg.lucide-chevron-up")).toBeTruthy();
    expect(within(reader).getByRole("button", { name: "Open in panel" }).querySelector("svg.lucide-panel-right")).toBeTruthy();

    // Collapsing and re-expanding hits cache (no duplicate fetch)
    fireEvent.click(within(reader).getByRole("button", { name: "Collapse" }));
    expect(screen.queryByTestId("artifact-inline-reader")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Read Observability Comparison 2026 inline/i }));
    await waitFor(() => expect(screen.getByTestId("artifact-inline-reader").textContent).toContain("Langfuse"));
    expect(mockReadWorkspaceDocument).toHaveBeenCalledTimes(1);
    unmount();

    // 2. ArtifactPane reuses cached note and hides redundant Save button for already-saved research notes
    const onSave = vi.fn();
    const { unmount: unmountPane } = render(
      <ArtifactPane artifact={art!} onSaveToKnowledge={onSave} onClose={vi.fn()} />,
    );
    const pane = await screen.findByTestId("artifact-pane");
    await waitFor(() => expect(pane.textContent).toContain("Observability Comparison 2026"));
    expect(pane.textContent).toContain("OpenTelemetry provides the vendor-neutral protocol");
    expect(within(pane).queryByRole("button", { name: "Save artifact to Knowledge" })).toBeNull();
    expect(mockReadWorkspaceDocument).toHaveBeenCalledTimes(1);
    unmountPane();

    // 3. Auto-expanded error state surfaces Retry and recovers cleanly
    clearResearchNoteCache();
    mockReadWorkspaceDocument.mockRejectedValueOnce(new Error("Temporary network error"));
    mockReadWorkspaceDocument.mockResolvedValueOnce({ content: sampleNote, sha256: "abc", writable: true });
    render(<ArtifactCard artifact={art!} defaultExpanded onOpen={onOpen} />);
    const retryBtn = await screen.findByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);
    await waitFor(() =>
      expect(screen.getByTestId("artifact-inline-reader").textContent).toContain("Apache 2.0"),
    );
  });
});
