/** Unit and integration tests for `@` mention catalog/filtering/context grounding,
 *  `/` slash commands, composer file attachments, and inline drawer/sidepanel parity. */
import { useRef, useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import {
  LucianMentionPopover,
  compileMentionContext,
  detectMentionAtCursor,
  filterMentionTargets,
  normalizeSearchText,
  renderHighlighted,
  type MentionTarget,
} from "../lucian/LucianMentionPicker";
import {
  LucianSlashPopover,
  compileSlashPrompt,
  parseSessionTitle,
  detectSlashAtStart,
  filterSlashCommands,
} from "../lucian/LucianSlashPicker";
import { useChatComposerPickers } from "../lucian/useChatComposerPickers";
import {
  buildMentionCatalog,
  formatAttachmentsPrompt,
  friendlyMentionFileLabel,
  parsePromptContextBlocks,
  saveReplyToKnowledge,
  uploadComposerFiles,
} from "../chatComposerUtils";
import { LucianThinkingText } from "../lucian/LucianThinkingText";
import { LucianUndoDeletePill } from "../lucian/LucianUndoDeletePill";
import { LucianVoiceInputButton } from "../lucian/LucianVoiceInputButton";
import { Markdown } from "../../ui-kit/Markdown";
import type { MeetingMock } from "../../surfaces/meetingModel";
import type { ChatStreamCallbacks } from "../../surfaces/chatStream";

const mockStreamChatTurn = vi.fn();
const mockListWorkspaceTree = vi.fn();
const mockReadActiveSet = vi.fn();
const mockSaveWorkspaceDocument = vi.fn();
const mockListSessions = vi.fn();

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: (...args: unknown[]) => mockStreamChatTurn(...args),
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: (...args: unknown[]) => mockListWorkspaceTree(...args),
  readActiveSet: (...args: unknown[]) => mockReadActiveSet(...args),
  saveWorkspaceDocument: (...args: unknown[]) => mockSaveWorkspaceDocument(...args),
}));

vi.mock("../../surfaces/sessionsApi", () => ({
  listSessions: (...args: unknown[]) => mockListSessions(...args),
  sessionHistory: vi.fn().mockResolvedValue({ turns: [] }),
  deleteSession: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../surfaces/MeetingKnowledge", () => ({
  MeetingKnowledge: () => <div data-testid="meeting-knowledge-stub" />,
}));

import { AskTinaView } from "../AskTinaView";
import { KnowledgeCopilotDrawer } from "../KnowledgeCopilotDrawer";
import { MeetingSidePanel } from "../MeetingSidePanel";

const SAMPLE_MEETINGS: MeetingMock[] = [
  {
    id: "m-1",
    native_id: "abc-defg-hij",
    title: "Họp dự án Định kỳ",
    title_custom: "Họp dự án Định kỳ",
    when: "Today · 10:00",
    status: "past",
    live_status: "completed",
    platform: "Google Meet",
    participants: [
      { name: "Quang Thanh", role: "Host", initials: "QT" },
      { name: "Linh Nguyễn", role: "PM", initials: "LN" },
    ],
    attendees: [{ name: "Minh Trần", email: "minh@example.com" }],
    mentioned: [],
    actions: [],
    transcript: [],
    insights: [],
  },
];

const SAMPLE_DOCS = [
  "notes/architecture.md",
  "uploads/q3-budget.pdf",
  "kg/entities/task/fix-auth.md",
  "kg/entities/person/quang-thanh.md",
  ".git/HEAD",
];

describe("chatComposerPickers — pure @ mention & / slash logic", () => {
  it("normalizes Vietnamese diacritics and ranks kind:query filters cleanly", () => {
    expect(normalizeSearchText("Họp dự án Định kỳ")).toBe("hop du an dinh ky");

    const catalog = buildMentionCatalog({
      meetings: SAMPLE_MEETINGS,
      spaces: [{ slug: "product-ops", name: "Product Ops" }],
      workspaceDocs: SAMPLE_DOCS,
    });

    // Does not include .git internals
    expect(catalog.some((t) => t.docPath === ".git/HEAD")).toBe(false);
    // Extracts real participant/attendee names (never "[object Object]")
    expect(catalog.some((t) => t.label.includes("[object"))).toBe(false);
    expect(catalog.some((t) => t.kind === "person" && t.label === "Linh Nguyễn")).toBe(true);
    expect(catalog.some((t) => t.kind === "person" && t.personEmail === "minh@example.com")).toBe(true);
    // Includes non-markdown PDF file
    expect(catalog.some((t) => t.kind === "file" && t.docPath === "uploads/q3-budget.pdf")).toBe(true);

    // Diacritic-insensitive search
    const hopHits = filterMentionTargets(catalog, "hop du an");
    expect(hopHits[0]?.kind).toBe("meeting");
    expect(hopHits[0]?.meetingId).toBe("m-1");

    // Prefix filters
    const pageHits = filterMentionTargets(catalog, "page:arch");
    expect(pageHits.map((t) => t.docPath)).toEqual(["notes/architecture.md"]);

    const fileHits = filterMentionTargets(catalog, "file:pdf");
    expect(fileHits.map((t) => t.docPath)).toEqual(["uploads/q3-budget.pdf"]);

    const taskHits = filterMentionTargets(catalog, "task:fix");
    expect(taskHits[0]?.docPath).toBe("kg/entities/task/fix-auth.md");

    const schedHits = filterMentionTargets(catalog, "lich:");
    expect(schedHits.map((t) => t.kind)).toEqual(["schedule"]);
  });

  it("compiles @Page, @Space, @Person(KG), and @Today into real backend grounding", () => {
    const catalog = buildMentionCatalog({
      meetings: SAMPLE_MEETINGS,
      spaces: [{ slug: "product-ops", name: "Product Ops" }],
      workspaceDocs: SAMPLE_DOCS,
    });

    const page = catalog.find((t) => t.docPath === "notes/architecture.md")!;
    const space = catalog.find((t) => t.spaceSlug === "product-ops")!;
    const personKg = catalog.find((t) => t.docPath === "kg/entities/person/quang-thanh.md")!;
    const today = catalog.find((t) => t.kind === "schedule")!;

    const compiled = compileMentionContext([page, space, personKg, today]);
    expect(compiled.includeSchedule).toBe(true);
    expect(compiled.fallbackFocus).toEqual({ kind: "file", ref: "@file:notes/architecture.md" });
    expect(compiled.contextBlock).toContain("@file:notes/architecture.md");
    expect(compiled.contextBlock).toContain("slug: product-ops");
    expect(compiled.contextBlock).toContain("@file:kg/entities/person/quang-thanh.md");
    expect(compiled.contextBlock).toContain("Schedule: include today's");

    const spaceOnly = compileMentionContext([space]);
    expect(spaceOnly.fallbackFocus).toEqual({ kind: "workspace", slug: "product-ops" });

    expect(detectMentionAtCursor("Check @page:arch", 16)).toEqual({ anchor: 6, query: "page:arch" });
    expect(formatAttachmentsPrompt([{ name: "spec.pdf", path: "uploads/spec.pdf" }])).toContain(
      "- @file:uploads/spec.pdf",
    );
  });

  it("detects, filters, and compiles all / slash commands including /research and instant actions", () => {
    expect(detectSlashAtStart("/res", 4)).toEqual({ anchor: 0, query: "res" });
    expect(detectSlashAtStart("hello /res", 10)).toBeNull();

    expect(filterSlashCommands("nghien").map((c) => c.id)).toEqual(["research"]);
    expect(filterSlashCommands("export").map((c) => c.id)).toEqual(["save"]);
    expect(filterSlashCommands("luu").map((c) => c.id)).toContain("save");
    expect(filterSlashCommands("", ["recap", "save"]).map((c) => c.id)).toEqual(["recap", "save"]);

    expect(compileSlashPrompt("/research RAG benchmark", { tz: "Asia/Ho_Chi_Minh" })).toEqual({
      kind: "prompt",
      wirePrompt: "/research RAG benchmark",
      displayPrompt: "/research RAG benchmark",
      research: true,
    });
    expect(compileSlashPrompt("/research", { tz: "UTC" }).kind).toBe("error");
    expect(compileSlashPrompt("/routine", { tz: "UTC" }).kind).toBe("error");

    const routine = compileSlashPrompt("/routine Mỗi sáng 9h tổng hợp việc", { tz: "Asia/Ho_Chi_Minh" });
    expect(routine.kind).toBe("prompt");
    if (routine.kind === "prompt") {
      expect(routine.wirePrompt).toContain("Asia/Ho_Chi_Minh");
      expect(routine.research).toBe(false);
    }

    const recap = compileSlashPrompt("/recap tập trung vào quyết định", {
      tz: "UTC",
      meetingTitle: "Product Weekly",
    });
    expect(recap.kind).toBe("prompt");
    if (recap.kind === "prompt") {
      expect(recap.wirePrompt).toContain("meeting-recap");
      expect(recap.wirePrompt).toContain("Product Weekly");
      expect(recap.wirePrompt).toContain("tập trung vào quyết định");
    }

    expect(filterSlashCommands("coach").map((c) => c.id)).toEqual(["coach"]);
    expect(filterSlashCommands("giao tiep").map((c) => c.id)).toContain("coach");
    const coach = compileSlashPrompt("/coach chú ý câu hỏi mở", {
      tz: "UTC",
      meetingTitle: "Product Weekly",
    });
    expect(coach.kind).toBe("prompt");
    if (coach.kind === "prompt") {
      expect(coach.wirePrompt).toContain("meeting-coach");
      expect(coach.wirePrompt).toContain("get_transcript_window");
      expect(coach.wirePrompt).toContain("search_transcript");
      expect(coach.wirePrompt).toContain("Product Weekly");
      expect(coach.wirePrompt).toContain("chú ý câu hỏi mở");
    }

    expect(filterSlashCommands("clip").map((c) => c.id)).toEqual(["clip"]);
    expect(filterSlashCommands("khoanh khac").map((c) => c.id)).toContain("clip");
    const clip = compileSlashPrompt("/clip các con số doanh thu", {
      tz: "UTC",
      meetingTitle: "Product Weekly",
    });
    expect(clip.kind).toBe("prompt");
    if (clip.kind === "prompt") {
      expect(clip.wirePrompt).toContain("meeting-clip");
      expect(clip.wirePrompt).toContain("search_transcript");
      expect(clip.wirePrompt).toContain("get_transcript_window");
      expect(clip.wirePrompt).toContain("các con số doanh thu");
    }

    const prep = compileSlashPrompt("/prep review blockers", {
      tz: "UTC",
      meetingTitle: "Sprint Planning",
    });
    expect(prep.kind).toBe("prompt");
    if (prep.kind === "prompt") {
      expect(prep.wirePrompt).toContain("meeting-prep");
      expect(prep.wirePrompt).toContain("Sprint Planning");
    }

    const draft = compileSlashPrompt("/draft follow-up email for client", {
      tz: "UTC",
      meetingTitle: "Client Sync",
    });
    expect(draft.kind).toBe("prompt");
    if (draft.kind === "prompt") {
      expect(draft.wirePrompt).toContain("meeting-follow-up");
      expect(draft.wirePrompt).toContain("Client Sync");
    }

    expect(compileSlashPrompt("/schedule", { tz: "UTC" })).toEqual({ kind: "instant", commandId: "schedule" });
    expect(compileSlashPrompt("/save", { tz: "UTC" })).toEqual({ kind: "instant", commandId: "save" });

    // parseSessionTitle turns truncated/full skill wirePrompts & literal slash prompts into clean titles + kind
    expect(parseSessionTitle("If the `meeting-recap` skill is available, activate it firs…")).toEqual({
      kind: "recap",
      title: "Meeting recap",
    });
    expect(
      parseSessionTitle(
        'If the `meeting-recap` skill is available, activate it first. Summarize the meeting "Weekly TINA Review" in a clear structure. Additional focus: decisions only',
      ),
    ).toEqual({
      kind: "recap",
      title: "Recap · Weekly TINA Review",
    });
    expect(parseSessionTitle("If the `meeting-prep` skill is available, activate it first. Prepare a Pre-meeting Brief for the meeting \"Sprint Planning\"")).toEqual({
      kind: "prep",
      title: "Brief · Sprint Planning",
    });
    expect(parseSessionTitle("If the `meeting-coach` skill is available, activate it firs…")).toEqual({
      kind: "coach",
      title: "Communication coaching",
    });
    expect(parseSessionTitle("If the `meeting-clip` skill is available, activate it firs…")).toEqual({
      kind: "clip",
      title: "Meeting highlights",
    });
    expect(parseSessionTitle("If the `meeting-follow-up` skill is available and the draft i…")).toEqual({
      kind: "draft",
      title: "Follow-up draft",
    });
    expect(parseSessionTitle('Create a scheduled routine from this user request: "Daily standup digest"')).toEqual({
      kind: "routine",
      title: "Daily standup digest",
    });
    expect(parseSessionTitle("/research RAG benchmark comparison")).toEqual({
      kind: "research",
      title: "RAG benchmark comparison",
    });
    expect(parseSessionTitle("Regular question about roadmap")).toEqual({
      kind: null,
      title: "Regular question about roadmap",
    });
    expect(compileSlashPrompt("/new", { tz: "UTC" })).toEqual({ kind: "instant", commandId: "new" });
  });
});

describe("chatComposerPickers — component integration", () => {
  beforeEach(() => {
    mockStreamChatTurn.mockReset();
    mockListWorkspaceTree.mockReset().mockResolvedValue(SAMPLE_DOCS);
    mockReadActiveSet.mockReset().mockResolvedValue({
      active: [{ slug: "product-ops", name: "Product Ops" }],
    });
    mockSaveWorkspaceDocument.mockReset().mockResolvedValue({ ok: true });
    mockListSessions.mockReset().mockResolvedValue([]);
    mockStreamChatTurn.mockImplementation(
      async (_payload: unknown, callbacks: ChatStreamCallbacks) => {
        callbacks.onReply?.("Đây là phân tích chi tiết từ Tina.");
      },
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it("Ask Tina morphs the focused Send button to Stop and aborts the active stream", async () => {
    let streamSignal: AbortSignal | undefined;
    mockStreamChatTurn.mockImplementation((_payload, callbacks: ChatStreamCallbacks, { signal }: { signal: AbortSignal }) => {
      streamSignal = signal;
      callbacks.onStatus?.("reconnecting");
      return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    });
    render(<AskTinaView meetings={SAMPLE_MEETINGS} initialPrompt={null} onConsumeInitialPrompt={() => undefined} />);

    const input = screen.getByRole("combobox", { name: "Message Ask Tina" });
    fireEvent.change(input, { target: { value: "What did we decide?" } });
    const send = screen.getByRole("button", { name: "Send" });
    send.focus();
    fireEvent.click(send);
    const stop = await screen.findByRole("button", { name: "Stop" });
    expect(stop).toBe(send);
    expect(document.activeElement).toBe(stop);
    expect(stop.closest("form")?.classList.contains("is-gen")).toBe(true);
    expect(screen.queryByText("Reconnecting…")).toBeNull();
    expect(screen.getAllByText("Reconnecting to agent…").length).toBeGreaterThan(0);
    fireEvent.click(stop);
    expect(streamSignal?.aborted).toBe(true);
    expect(await screen.findByRole("button", { name: "Send" })).toBe(send);
    expect(stop.closest("form")?.classList.contains("is-gen")).toBe(false);
    expect(screen.queryByText("Preparing response & verifying context")).toBeNull();
    expect(await screen.findByText("Response stopped.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("Ask Tina surfaces an error and Retry button instead of sticking on Thinking when streamChatTurn times out", async () => {
    mockStreamChatTurn
      .mockImplementationOnce(async () => ({ sawVisibleOutput: false, terminal: false, aborted: false, lastHttpStatus: 502 }))
      .mockImplementationOnce(async (_payload, callbacks: ChatStreamCallbacks) => {
        callbacks.onDelta("Partial answer");
        return { sawVisibleOutput: true, terminal: false, aborted: false };
      });
    render(<AskTinaView meetings={SAMPLE_MEETINGS} initialPrompt={null} onConsumeInitialPrompt={() => undefined} />);

    const input = screen.getByRole("combobox", { name: "Message Ask Tina" });
    fireEvent.change(input, { target: { value: "What decisions came out of this meeting?" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Chat service error (502)");
    expect(screen.queryByText("Preparing response & verifying context")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Partial answer")).toBeTruthy();
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((el) => el.textContent?.includes("Connection lost before the reply finished"))).toBe(true);
  });

  it("AskTinaView sends @Page as real @file grounding, supports /research, /schedule, /save, and file upload", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ files: [{ name: "spec.pdf", path: "uploads/spec.pdf" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    render(
      <AskTinaView
        meetings={SAMPLE_MEETINGS}
        initialPrompt={null}
        onConsumeInitialPrompt={() => undefined}
      />,
    );

    await waitFor(() => expect(mockListWorkspaceTree).toHaveBeenCalled());

    const textarea = screen.getByLabelText("Message Ask Tina") as HTMLTextAreaElement;

    // 1. Mention a workspace page via `@page:arch` and submit
    fireEvent.change(textarea, { target: { value: "Review @page:arch", selectionStart: 17 } });
    const popover = await screen.findByTestId("lucian-mention-popover");
    expect(popover.className).toContain("is-open");

    fireEvent.keyDown(textarea, { key: "Enter" });
    expect((textarea as HTMLTextAreaElement).value).toBe("Review @Architecture ");
    expect(screen.getByTestId("inline-mention-pill").textContent).toBe("@Architecture");
    expect(screen.getByTestId("mention-mirror-backdrop").textContent).toBe("Review @Architecture ");

    // Attach a file via hidden file input
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();
    const pdfFile = new File(["%PDF-1.4"], "spec.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [pdfFile] } });
    expect(await screen.findByText("spec.pdf")).toBeTruthy();

    fireEvent.submit(textarea.closest("form")!);

    await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalledTimes(1));
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/workspace/upload",
      expect.objectContaining({ method: "POST" }),
    );
    const firstCall = mockStreamChatTurn.mock.calls[0]?.[0] as {
      prompt: string;
      context?: { focus?: { kind: string; ref?: string } };
    };
    expect(firstCall.prompt).toContain("@file:notes/architecture.md");
    expect(firstCall.prompt).toContain("- @file:uploads/spec.pdf");
    expect(firstCall.context?.focus).toEqual({ kind: "file", ref: "@file:notes/architecture.md" });

    // 2. Toggle `/schedule` instant command -> shows Schedule: today chip
    fireEvent.change(textarea, { target: { value: "/schedule", selectionStart: 9 } });
    fireEvent.keyDown(textarea, { key: "Escape" });
    fireEvent.submit(textarea.closest("form")!);
    expect(await screen.findByText(/Schedule: today/i)).toBeTruthy();

    // 3. Run `/research` command -> sets `research: true` and `include: { schedule: true }`
    fireEvent.change(textarea, { target: { value: "/res", selectionStart: 4 } });
    const slashPop = await screen.findByTestId("lucian-slash-popover");
    expect(slashPop.className).toContain("is-open");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(screen.getByTestId("active-slash-chip").textContent).toContain("/research");
    expect((textarea as HTMLTextAreaElement).value).toBe("");

    fireEvent.change(textarea, { target: { value: "So sánh mô hình AI", selectionStart: 19 } });
    fireEvent.submit(textarea.closest("form")!);

    await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("active-slash-chip")).toBeNull();
    const secondCall = mockStreamChatTurn.mock.calls[1]?.[0] as {
      research?: boolean;
      context?: { include?: { schedule?: boolean } };
    };
    expect(secondCall.research).toBe(true);
    expect(secondCall.context?.include).toEqual({ schedule: true });

    // 4. Instant `/save` persists last Tina reply into Knowledge
    fireEvent.change(textarea, { target: { value: "/save", selectionStart: 5 } });
    fireEvent.keyDown(textarea, { key: "Escape" });
    fireEvent.submit(textarea.closest("form")!);
    await waitFor(() => expect(mockSaveWorkspaceDocument).toHaveBeenCalledTimes(1));
    expect(mockSaveWorkspaceDocument.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        commit: true,
        content: expect.stringContaining("Đây là phân tích chi tiết từ Tina."),
      }),
    );
  });

  it("KnowledgeCopilotDrawer supports @ mention and /research inside the drawer", async () => {
    const onMutated = vi.fn();
    render(
      <KnowledgeCopilotDrawer
        open
        workspaceName="Product Ops"
        slug="product-ops"
        docPath="notes/architecture.md"
        docTitle="Architecture"
        isReadOnly={false}
        onClose={() => undefined}
        onWorkspaceMutated={onMutated}
      />,
    );

    await waitFor(() => expect(mockListWorkspaceTree).toHaveBeenCalled());
    const textarea = screen.getByRole("combobox", { name: /ask tina a question/i });

    fireEvent.change(textarea, { target: { value: "/research Deep dive @file:pdf", selectionStart: 29 } });
    const pop = await screen.findByTestId("lucian-mention-popover");
    expect(pop.className).toContain("is-open");
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.submit(textarea.closest("form")!);

    await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalledTimes(1));
    const payload = mockStreamChatTurn.mock.calls[0]?.[0] as { prompt: string; research?: boolean };
    expect(payload.research).toBe(true);
    expect(payload.prompt).toContain("@file:uploads/q3-budget.pdf");
  });

  it("MeetingSidePanel supports @ mentions (including speakers/docs) and /recap", async () => {
    render(
      <MeetingSidePanel
        meetingId="m-1"
        meeting={SAMPLE_MEETINGS[0]}
        firstName="Quang"
        meetingsOnly={false}
        sideTab="ask"
        onSideTabChange={() => undefined}
        lines={[{ t: "00:01", speaker: "Huy Phạm", text: "Chào cả nhóm" }]}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => undefined}
        speakerFilter=""
        trackerFilter=""
        onClearSpeaker={() => undefined}
        onClearTracker={() => undefined}
        playableSegmentIds={new Set()}
        activeSegmentId={null}
        pendingPrompt={null}
        onConsumePendingPrompt={() => undefined}
      />,
    );

    await waitFor(() => expect(mockListWorkspaceTree).toHaveBeenCalled());
    const textarea = screen.getByRole("combobox", { name: /ask tina about this meeting/i });

    // Mention a live speaker with diacritic-insensitive search
    fireEvent.change(textarea, { target: { value: "/recap cho @huy", selectionStart: 15 } });
    const pop = await screen.findByTestId("lucian-mention-popover");
    expect(pop.className).toContain("is-open");
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.submit(textarea.closest("form")!);

    await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalledTimes(1));
    const payload = mockStreamChatTurn.mock.calls[0]?.[0] as { prompt: string };
    expect(payload.prompt).toContain("Họp dự án Định kỳ");
    expect(payload.prompt).toContain("Person: Huy Phạm");
  });

  it("validates slash commands before uploading files or clearing draft, and preserves attachments on /schedule", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ files: [{ name: "spec.pdf", path: "uploads/spec.pdf" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    render(
      <AskTinaView
        meetings={SAMPLE_MEETINGS}
        initialPrompt={null}
        onConsumeInitialPrompt={() => undefined}
      />,
    );
    await waitFor(() => expect(mockListWorkspaceTree).toHaveBeenCalled());

    const textarea = screen.getByLabelText("Message Ask Tina") as HTMLTextAreaElement;
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const pdfFile = new File(["%PDF-1.4"], "spec.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput, { target: { files: [pdfFile] } });
    expect(await screen.findByText("spec.pdf")).toBeTruthy();

    // Invalid `/research` (empty topic) must NOT upload files and must preserve draft + attachment
    fireEvent.change(textarea, { target: { value: "/research", selectionStart: 9 } });
    fireEvent.keyDown(textarea, { key: "Escape" });
    fireEvent.submit(textarea.closest("form")!);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(textarea.value).toBe("/research");
    expect(screen.getByText("spec.pdf")).toBeTruthy();

    // Instant `/schedule` must NOT upload files and must keep `spec.pdf` attached
    fireEvent.change(textarea, { target: { value: "/schedule", selectionStart: 9 } });
    fireEvent.keyDown(textarea, { key: "Escape" });
    fireEvent.submit(textarea.closest("form")!);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await screen.findByText(/Schedule: today/i)).toBeTruthy();
    expect(screen.getByText("spec.pdf")).toBeTruthy();
  });

  it("guards Vietnamese IME composition Enter, preserves trailing text on /, syncs @Today, replays mentions/files on Retry, and prevents Save double-click", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ files: [{ name: "spec.pdf", path: "uploads/spec.pdf" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    let resolveSave!: () => void;
    mockSaveWorkspaceDocument.mockImplementation(
      () => new Promise<void>((res) => { resolveSave = res; }),
    );

    render(
      <AskTinaView
        meetings={SAMPLE_MEETINGS}
        initialPrompt={null}
        onConsumeInitialPrompt={() => undefined}
      />,
    );
    await waitFor(() => expect(mockListWorkspaceTree).toHaveBeenCalled());

    const textarea = screen.getByLabelText("Message Ask Tina") as HTMLTextAreaElement;

    // 1. IME composition Enter (`keyCode: 229`) must NOT submit
    fireEvent.change(textarea, { target: { value: "đang gõ tiếng việt", selectionStart: 18 } });
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 });
    expect(mockStreamChatTurn).not.toHaveBeenCalled();

    // 2. Clicking `/` trigger with existing text + picking `/research` preserves trailing text
    const slashBtn = screen.getByRole("button", { name: "Slash commands" });
    fireEvent.click(slashBtn);
    const slashPop = await screen.findByTestId("lucian-slash-popover");
    expect(slashPop.className).toContain("is-open");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(screen.getByTestId("active-slash-chip").textContent).toContain("/research");
    expect(textarea.value).toBe("đang gõ tiếng việt");
    fireEvent.click(screen.getByRole("button", { name: "Remove command /research" }));
    expect(screen.queryByTestId("active-slash-chip")).toBeNull();
    expect(textarea.value).toBe("đang gõ tiếng việt");

    // Re-pin `/research` and clear it via Backspace at caret (0, 0)
    fireEvent.change(textarea, { target: { value: "", selectionStart: 0 } });
    fireEvent.click(slashBtn);
    await screen.findByTestId("lucian-slash-popover");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(screen.getByTestId("active-slash-chip").textContent).toContain("/research");
    textarea.setSelectionRange(0, 0);
    fireEvent.keyDown(textarea, { key: "Backspace" });
    expect(screen.queryByTestId("active-slash-chip")).toBeNull();

    // 3. Picking `@Today` preserves inline order with mirror pill (no duplicate `Schedule: today`), and atomic Backspace clears it
    fireEvent.change(textarea, { target: { value: "@lich:", selectionStart: 6 } });
    await screen.findByTestId("lucian-mention-popover");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("@Today ");
    expect(screen.getByTestId("inline-mention-pill").textContent).toBe("@Today");
    expect(screen.queryByText(/Schedule: today/i)).toBeNull();
    // Atomic Backspace on `@Today` removes the token and clears includeSchedule
    fireEvent.change(textarea, { target: { value: "@Today", selectionStart: 6 } });
    textarea.setSelectionRange(6, 6);
    fireEvent.keyDown(textarea, { key: "Backspace" });
    expect(textarea.value).toBe("");
    expect(screen.queryByTestId("inline-mention-pill")).toBeNull();

    // 4. Send turn with @page + file, then Retry replays BOTH @file grounding and uploaded file
    // Verify a pending rAF from atomic Backspace above cannot close the newly opened mention popover.
    fireEvent.change(textarea, { target: { value: "Check @page:arch", selectionStart: 16 } });
    await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
    await waitFor(() => {
      expect(screen.getByTestId("lucian-mention-popover").className).toContain("is-open");
    });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("Check @Architecture ");
    expect(screen.getByTestId("inline-mention-pill").textContent).toBe("@Architecture");
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [new File(["pdf"], "spec.pdf", { type: "application/pdf" })] } });
    expect(await screen.findByText("spec.pdf")).toBeTruthy();
    fireEvent.submit(textarea.closest("form")!);

    await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalledTimes(1));
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const retryBtn = await screen.findByRole("button", { name: "Retry response" });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalledTimes(2));
    const retriedCall = mockStreamChatTurn.mock.calls[1]?.[0] as { prompt: string };
    expect(retriedCall.prompt).toContain("@file:notes/architecture.md");
    expect(retriedCall.prompt).toContain("- @file:uploads/spec.pdf");

    // 5. Double-clicking Save only writes once while in-flight
    const saveBtns = screen.getAllByRole("button", { name: "Save response to Knowledge" });
    const saveBtn = saveBtns[saveBtns.length - 1] as HTMLButtonElement;
    expect(saveBtn.querySelector(".lucide-book-plus")).toBeTruthy();
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);
    expect(mockSaveWorkspaceDocument).toHaveBeenCalledTimes(1);
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.querySelector(".lucide-book-check")).toBeNull();
    resolveSave();
    await waitFor(() => expect(saveBtn.disabled).toBe(false));
    expect(saveBtn.querySelector(".lucide-book-check")).toBeTruthy();
  });

  it("Drawer and SidePanel close popovers on blur, toggle @ without duplicating, sync chip removal, and keep draft on invalid slash", async () => {
    render(
      <KnowledgeCopilotDrawer
        open
        workspaceName="Product Ops"
        slug="product-ops"
        docPath="notes/architecture.md"
        docTitle="Architecture"
        isReadOnly={false}
        onClose={() => undefined}
        onWorkspaceMutated={() => undefined}
      />,
    );
    await waitFor(() => expect(mockListWorkspaceTree).toHaveBeenCalled());

    const textarea = screen.getByRole("combobox", { name: /ask tina a question/i }) as HTMLTextAreaElement;
    const mentionBtn = screen.getByRole("button", { name: "Mention meeting or knowledge" });

    // Toggle @ twice without duplicating `@ @`
    fireEvent.click(mentionBtn);
    expect(mentionBtn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(mentionBtn);
    expect(mentionBtn.getAttribute("aria-expanded")).toBe("false");
    expect(textarea.value).toBe("@");

    // Re-open and blur outside closes popover
    fireEvent.click(mentionBtn);
    expect(mentionBtn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.blur(textarea, { relatedTarget: null });
    expect(mentionBtn.getAttribute("aria-expanded")).toBe("false");

    // Pick mention preserves inline order with mirror pill, then atomic Backspace removes it
    fireEvent.change(textarea, { target: { value: "Xem @page:arch", selectionStart: 14 } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("Xem @Architecture ");
    expect(screen.getByTestId("inline-mention-pill").textContent).toBe("@Architecture");
    expect(screen.getByTestId("mention-mirror-backdrop").textContent).toBe("Xem @Architecture ");
    fireEvent.change(textarea, { target: { value: "Xem @Architecture", selectionStart: 17 } });
    textarea.setSelectionRange(17, 17);
    fireEvent.keyDown(textarea, { key: "Backspace" });
    expect(textarea.value).toBe("Xem ");
    expect(screen.queryByTestId("inline-mention-pill")).toBeNull();

    // Empty `/research` keeps draft instead of wiping it
    fireEvent.change(textarea, { target: { value: "/research", selectionStart: 9 } });
    fireEvent.keyDown(textarea, { key: "Escape" });
    fireEvent.submit(textarea.closest("form")!);
    expect(textarea.value).toBe("/research");
    expect(mockStreamChatTurn).not.toHaveBeenCalled();
  });

  it("parses reloaded Referenced context / Attached files blocks cleanly, highlights emoji+Vietnamese accurately, and auto-scrolls popover", () => {
    const rawWire = [
      `[Context: Space "Product Ops" (slug: product-ops), open page "notes/architecture.md"]`,
      "",
      "So sánh phương án triển khai mới",
      "",
      "Referenced context:",
      "- @file:notes/spec.md (Spec)",
      `- Meeting: "Weekly Sync" (meeting_id: 42)`,
      "- Schedule: include today's and upcoming meetings",
      "",
      "Attached files:",
      "- @file:uploads/0123456789abcdef-roadmap.pdf",
    ].join("\n");

    const parsed = parsePromptContextBlocks(rawWire);
    expect(parsed.body).toBe("So sánh phương án triển khai mới");
    expect(parsed.badges).toEqual([
      "Space · Product Ops",
      "architecture.md",
      "File · roadmap.pdf",
      "Spec",
      "Meeting · Weekly Sync",
      "Schedule · Today",
    ]);

    // Emoji + Vietnamese highlight accuracy (UTF-16 surrogate pair safety)
    const { container } = render(<div>{renderHighlighted("🚀 Họp dự án Định kỳ", "dinh ky")}</div>);
    expect(container.querySelector("mark")?.textContent).toBe("Định kỳ");

    // Popover scrolls active row into viewport when activeIndex moves past clientHeight
    const manyItems = Array.from({ length: 10 }, (_, idx) => ({
      id: `item-${idx}`,
      kind: "page" as const,
      label: `Page ${idx}`,
      role: "Page",
      gradientA: "#8EE3BE",
      gradientB: "#139A72",
    }));
    const { rerender } = render(
      <LucianMentionPopover
        open
        listboxId="scroll-test"
        query=""
        items={manyItems}
        activeIndex={0}
        onHoverIndex={() => undefined}
        onPick={() => undefined}
      />,
    );
    const pop = screen.getByTestId("lucian-mention-scroll");
    Object.defineProperty(pop, "clientHeight", { value: 160, configurable: true });
    pop.scrollTop = 0;

    rerender(
      <LucianMentionPopover
        open
        listboxId="scroll-test"
        query=""
        items={manyItems}
        activeIndex={8}
        onHoverIndex={() => undefined}
        onPick={() => undefined}
      />,
    );
    expect(pop.scrollTop).toBeGreaterThan(0);
  });

  it("renders Package C upgrades: mention empty state + filter pills + Lucide icons, grouped slash commands + disabled /save, and safe chip removal", () => {
    const onFilterKind = vi.fn();
    const { rerender: rerenderMention, unmount: unmountMention } = render(
      <LucianMentionPopover
        open
        listboxId="m-pkgc"
        query="zzz"
        items={[]}
        activeIndex={0}
        onHoverIndex={() => undefined}
        onPick={() => undefined}
        onFilterKind={onFilterKind}
      />,
    );
    expect(screen.getByTestId("lucian-mention-popover").className).toContain("is-open");
    expect(screen.getByTestId("mention-empty-state").textContent).toContain("No matching items");
    fireEvent.click(screen.getByRole("button", { name: "Page" }));
    expect(onFilterKind).toHaveBeenCalledWith("page:");

    rerenderMention(
      <LucianMentionPopover
        open
        listboxId="m-pkgc"
        query="page:plan"
        items={[
          {
            id: "doc-1",
            kind: "page",
            label: "Plan",
            role: "Page",
            docPath: "kg/notes/q4/plan.md",
            gradientA: "#111",
            gradientB: "#222",
          },
        ]}
        activeIndex={0}
        onHoverIndex={() => undefined}
        onPick={() => undefined}
        onFilterKind={onFilterKind}
      />,
    );
    expect(screen.getByRole("button", { name: "Page" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("…/q4/plan.md")).toBeTruthy();
    expect(document.querySelector(".u451-ico svg")).toBeTruthy();
    unmountMention();

    // Slash popover: groups, Runs now badge, disabled /save, and empty state
    const onPickSlash = vi.fn();
    const saveCmd = filterSlashCommands("save")[0];
    const allCmds = filterSlashCommands("");
    const { rerender: rerenderSlash, unmount: unmountSlash } = render(
      <LucianSlashPopover
        open
        listboxId="s-pkgc"
        query=""
        items={allCmds}
        activeIndex={0}
        disabledIds={["save"]}
        onHoverIndex={() => undefined}
        onPick={onPickSlash}
      />,
    );
    expect(screen.getByText("Create & Run")).toBeTruthy();
    expect(screen.getByText("Quick Actions")).toBeTruthy();
    expect(screen.getAllByText("Runs now").length).toBeGreaterThanOrEqual(1);
    const saveOption = screen.getByRole("option", { name: /\/save/i });
    expect(saveOption.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(saveOption);
    expect(onPickSlash).not.toHaveBeenCalled();

    rerenderSlash(
      <LucianSlashPopover
        open
        listboxId="s-pkgc"
        query="nope"
        items={[]}
        activeIndex={0}
        onHoverIndex={() => undefined}
        onPick={onPickSlash}
      />,
    );
    expect(screen.getByTestId("lucian-slash-popover").className).toContain("is-open");
    expect(screen.getByTestId("slash-empty-state").textContent).toContain("No matching commands");
    expect(saveCmd?.id).toBe("save");
    unmountSlash();
  });

  it("removes mention chips strictly at token boundaries without stripping longer prefixes and cleans cancelled slash prefix", () => {
    const q4 = { id: "m-1", kind: "page" as const, label: "Q4", role: "Page", gradientA: "#111", gradientB: "#222" };
    const q4Plan = { id: "m-2", kind: "page" as const, label: "Q4 Plan", role: "Page", gradientA: "#111", gradientB: "#222" };
    function Harness() {
      const [val, setVal] = useState("@Q4 @Q4 Plan review");
      const [targets, setTargets] = useState<MentionTarget[]>([q4, q4Plan]);
      const ref = useRef<HTMLTextAreaElement>(null);
      const p = useChatComposerPickers({
        value: val,
        setValue: setVal,
        textareaRef: ref,
        mentionCatalog: [q4, q4Plan],
        mentionedTargets: targets,
        setMentionedTargets: setTargets,
        onInstantSlash: () => undefined,
        onSubmit: () => undefined,
      });
      return (
        <div>
          <textarea ref={ref} value={val} onChange={(e) => setVal(e.target.value)} />
          <button type="button" onClick={() => p.removeMentionChip("m-1")}>Remove Q4</button>
          <button type="button" onClick={() => p.triggerSlash()}>Toggle Slash</button>
        </div>
      );
    }
    render(<Harness />);
    const ta = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole("button", { name: "Remove Q4" }));
    expect(ta.value).toBe("@Q4 Plan review");

    // Clicking / button twice with existing text leaves draft untouched
    fireEvent.click(screen.getByRole("button", { name: "Toggle Slash" }));
    expect(ta.value).toBe("/ @Q4 Plan review");
    fireEvent.click(screen.getByRole("button", { name: "Toggle Slash" }));
    expect(ta.value).toBe("@Q4 Plan review");
  });

  it("renders Markdown links with escaped parentheses without crashing", () => {
    const { container } = render(
      <Markdown>{"See [Article](https://en.wikipedia.org/wiki/Foo_\\(bar\\)) for details."}</Markdown>,
    );
    const link = container.querySelector("a");
    expect(link).not.toBeNull();
    expect(link?.textContent).toBe("Article");
    expect(link?.getAttribute("href")).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
  });

  it("cancels pending tool approvals and clears sidebar activity status when Stop is clicked", async () => {
    const statuses: string[] = [];
    mockStreamChatTurn.mockImplementation(
      (_payload: unknown, callbacks: ChatStreamCallbacks, { signal }: { signal: AbortSignal }) => {
        callbacks.onApprovalRequest?.({
          type: "tool-approval-request",
          approval_id: "appr-stop-1",
          turn_id: "t-1",
          server: "tina-email-send",
          tool: "send",
          title: "Send email",
          description: "Send follow-up email",
          message: "Allow sending?",
          parameters: [],
          expires_at: Date.now() + 60_000,
        });
        return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    );

    render(
      <AskTinaView
        meetings={SAMPLE_MEETINGS}
        initialPrompt={null}
        onConsumeInitialPrompt={() => undefined}
        onActivityChange={(status) => statuses.push(status)}
      />,
    );

    const textarea = screen.getByLabelText("Message Ask Tina");
    fireEvent.change(textarea, { target: { value: "Send follow-up" } });
    fireEvent.submit(textarea.closest("form")!);

    expect(await screen.findByRole("button", { name: "Approve once" })).toBeTruthy();
    expect(statuses[statuses.length - 1]).toBe("approval");

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));

    expect(await screen.findByText("Approval cancelled")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve once" })).toBeNull();
    await waitFor(() => expect(statuses[statuses.length - 1]).toBe("idle"));
  });

  it("keeps LucianVoiceInputButton timer running when onToggle changes identity on parent rerenders", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <LucianVoiceInputButton recording onToggle={() => undefined} onCancel={() => undefined} />,
      );
      act(() => {
        vi.advanceTimersByTime(1500);
      });
      rerender(
        <LucianVoiceInputButton recording onToggle={() => undefined} onCancel={() => undefined} />,
      );
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.getByText("0:02")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drives LucianVoiceInputButton waveform bars strictly from real getLevels values (flat on silence, tall on speech)", () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    let level = 0;
    const getLevels = vi.fn((barCount: number) => Array.from({ length: barCount }, () => level));
    const { container } = render(
      <LucianVoiceInputButton recording getLevels={getLevels} onToggle={() => undefined} />,
    );
    const bars = Array.from(container.querySelectorAll<HTMLElement>(".u457-wv > i"));
    expect(bars).toHaveLength(16);

    // Silence keeps bars flat at baseline scaleY(0.120)
    act(() => {
      rafQueue.shift()?.(16);
    });
    expect(getLevels).toHaveBeenCalledWith(16);
    expect(bars[7]?.style.transform).toBe("scaleY(0.120)");

    // Loud speech raises bars immediately above baseline
    level = 1;
    act(() => {
      rafQueue.shift()?.(32);
    });
    const activeScale = Number(/scaleY\(([^)]+)\)/.exec(bars[7]?.style.transform ?? "")?.[1] ?? "0");
    expect(activeScale).toBeGreaterThan(0.45);
  });

  it("formats FastAPI array upload errors cleanly, rejects empty upload responses, and surfaces save commit_error", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: [{ loc: ["body", "files"], msg: "Unsupported file type" }] }), {
          status: 422,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ files: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    const file = new File(["hello"], "test.txt", { type: "text/plain" });
    await expect(uploadComposerFiles([file])).rejects.toThrow("Unsupported file type");
    await expect(uploadComposerFiles([file])).rejects.toThrow(/without returning file paths/i);

    mockSaveWorkspaceDocument.mockResolvedValueOnce({
      sha256: "abc",
      commit: null,
      commit_error: "workspace locked",
    });
    await expect(saveReplyToKnowledge({ replyText: "Key summary" })).rejects.toThrow(/workspace locked/);
  });

  it("clears attachments, mentions, and schedule when starting a new conversation from sidebar", async () => {
    render(
      <AskTinaView
        meetings={SAMPLE_MEETINGS}
        initialPrompt={null}
        onConsumeInitialPrompt={() => undefined}
      />,
    );
    await waitFor(() => expect(mockListWorkspaceTree).toHaveBeenCalled());

    const textarea = screen.getByLabelText("Message Ask Tina") as HTMLTextAreaElement;
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [new File(["pdf"], "spec.pdf", { type: "application/pdf" })] } });
    expect(await screen.findByText("spec.pdf")).toBeTruthy();

    fireEvent.change(textarea, { target: { value: "/schedule", selectionStart: 9 } });
    fireEvent.keyDown(textarea, { key: "Escape" });
    fireEvent.submit(textarea.closest("form")!);
    expect(await screen.findByText(/Schedule: today/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    expect(screen.queryByText("spec.pdf")).toBeNull();
    expect(screen.queryByText(/Schedule: today/i)).toBeNull();
    expect(textarea.value).toBe("");
  });

  it("capitalizes Vietnamese markdown filenames without splitting diacritics, settles LucianThinkingText on done, and re-arms Undo fallback after hover", () => {
    expect(friendlyMentionFileLabel("notes/kế-hoạch-dự-án.md")).toBe("Kế Hoạch Dự Án");
    expect(friendlyMentionFileLabel("notes/architecture.md")).toBe("Architecture");

    // LucianThinkingText: monochrome ThinkingOrb follows theme & pauses in breathing state when done
    const { rerender, unmount } = render(<LucianThinkingText label="Thinking…" done={false} />);
    const orb = document.querySelector<HTMLCanvasElement>('[data-testid="thinking-orb"]');
    expect(orb?.getAttribute("data-orb-state")).toBe("solving");
    expect(orb?.getAttribute("data-paused")).toBe("false");
    expect(orb?.getAttribute("data-orb-theme")).toBe("dark");
    rerender(<LucianThinkingText label="Thinking…" done />);
    expect(orb?.getAttribute("data-orb-state")).toBe("breathing");
    expect(orb?.getAttribute("data-paused")).toBe("true");
    unmount();

    // LucianUndoDeletePill: fallback timer re-arms on pointerLeave after firing while paused on hover
    vi.useFakeTimers();
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = vi.fn(() => 0);
    try {
      const onCommit = vi.fn();
      render(
        <LucianUndoDeletePill
          pending={{ id: "s-hover", title: "Hover test", token: 1 }}
          durationMs={500}
          announcement=""
          onUndo={() => undefined}
          onCommit={onCommit}
        />,
      );
      const pill = screen.getByTestId("lucian-undo-delete-pill");
      fireEvent.pointerEnter(pill);
      act(() => {
        vi.advanceTimersByTime(700);
      });
      expect(onCommit).not.toHaveBeenCalled();
      fireEvent.pointerLeave(pill);
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(onCommit).toHaveBeenCalledWith("s-hover");
    } finally {
      window.requestAnimationFrame = origRaf;
      vi.useRealTimers();
    }
  });

  it("renders inline follow-ups inside agent thread, copies user prompts cleanly, and handles compact action overflow menu keyboard navigation", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const longReply =
      "Dưới đây là danh sách tổng hợp đầy đủ các công việc đang mở của bạn trong workspace kèm mức độ ưu tiên, hạn chót và bước xử lý đề xuất tiếp theo để bạn theo dõi thật nhanh và rõ ràng.";
    mockStreamChatTurn.mockImplementation(async (_payload: unknown, callbacks: ChatStreamCallbacks) => {
      callbacks.onToolCall?.({ callId: "tc-tasks-1", tool: "list_tasks", args: { status: "open" } });
      callbacks.onToolResult?.({
        callId: "tc-tasks-1",
        ok: true,
        summary: "Found 1 open task",
        data: {
          kind: "task_list",
          version: 1,
          workspace: "product-ops",
          total: 1,
          truncated: false,
          items: [
            {
              id: "t-1",
              path: "kg/entities/task/t-1.md",
              workspace: "product-ops",
              title: "Ship streaming chat polish",
              status: "open",
              done: false,
              priority: "high",
            },
          ],
        },
      });
      callbacks.onReply?.(longReply);
    });

    render(
      <AskTinaView
        meetings={SAMPLE_MEETINGS}
        initialPrompt={null}
        onConsumeInitialPrompt={() => undefined}
      />,
    );
    await waitFor(() => expect(mockListWorkspaceTree).toHaveBeenCalled());

    const textarea = screen.getByLabelText("Message Ask Tina") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Liệt kê các công việc đang mở của tôi", selectionStart: 36 } });
    fireEvent.submit(textarea.closest("form")!);

    expect(await screen.findByText(longReply)).toBeTruthy();

    // 1. Follow-ups render inline inside `.tina-web-agent-content`, NOT inside `.tina-web-ask-footer`
    const followUps = await screen.findByRole("group", { name: "Suggested follow-ups" });
    expect(followUps.closest(".tina-web-agent-content")).toBeTruthy();
    expect(followUps.closest(".tina-web-ask-footer")).toBeNull();

    // 2. User Copy button copies clean prompt body and toggles confirmed visual state
    const copyUserBtn = screen.getByRole("button", { name: "Copy message" });
    fireEvent.click(copyUserBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Liệt kê các công việc đang mở của tôi"));
    await waitFor(() => expect(copyUserBtn.className).toContain("is-confirmed"));

    // 3. Compact action bar + `···` overflow menu keyboard a11y (ArrowDown, Escape return-focus, Checkpoint toggle)
    const moreBtn = screen.getByRole("button", { name: "More response actions" });
    fireEvent.click(moreBtn);
    const menu = screen.getByRole("menu", { name: "More response actions" });
    const previewItem = screen.getByRole("menuitem", { name: "Open in side preview" });
    const checkpointItem = screen.getByRole("menuitem", { name: "Mark checkpoint" });

    // ArrowDown cycles focus from preview item to checkpoint item
    previewItem.focus();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(checkpointItem);

    // Escape closes menu and returns focus to the `···` trigger button
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "More response actions" })).toBeNull();
    expect(document.activeElement).toBe(moreBtn);

    // Selecting Mark checkpoint closes menu and surfaces subtle active dot on `···`
    fireEvent.click(moreBtn);
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark checkpoint" }));
    expect(screen.queryByRole("menu", { name: "More response actions" })).toBeNull();
    expect(moreBtn.querySelector(".tina-web-msg-more-dot")).toBeTruthy();
  });
});
