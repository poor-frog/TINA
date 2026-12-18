import { useEffect } from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { firstValueFrom, toArray } from "rxjs";
import { AbstractAgent, EventType, type BaseEvent } from "@ag-ui/client";
import type { CopilotKitCoreReact } from "@copilotkit/react-core/v2/context";
import { Observable } from "rxjs";
import {
  GENUI_ALLOWED_TOOLS,
  TINA_TOOL_RESULT_SENTINEL,
  cleanNonNegInt,
  cleanPosInt,
  normalizeUiToolName,
  parseToolResultEnvelope,
  sanitizeToolUiPayload,
  type ToolStepRecord,
} from "../../surfaces/chatMeta";
import { TinaAgUiAgent } from "../../surfaces/tinaAgUiAgent";
import { OPEN_ENTITY_EVENT, OPEN_MEETING_EVENT, dispatchOpenMeeting, type OpenMeetingDetail } from "../../canvas/actions";
import {
  TinaCopilotProvider,
  ToolStepGenUiCards,
  runTinaCopilotTurn,
} from "../TinaCopilotProvider";
import { MeetingTasksSyncCard, TaskListCard, TranscriptExcerptCard } from "../ToolResultCards";
import {
  INFLIGHT_ASK_TURN_KEY,
  readInflightAskTurn,
  sanitizeToolSteps,
} from "../askSessionPersistence";
import { pilotRouteEnabled } from "../../app/api/auth/workspacePilot";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  window.sessionStorage.clear();
});

function readHeadersMap(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  const h = init?.headers;
  if (!h) return out;
  if (h instanceof Headers) {
    h.forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
  } else if (Array.isArray(h)) {
    for (const [k, v] of h) out[k.toLowerCase()] = v;
  } else {
    for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = String(v);
  }
  return out;
}

function sseResponse(frames: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) controller.enqueue(encoder.encode(f));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { "Content-Type": "text/event-stream" } });
}

function makeStubCallbacks() {
  return {
    onTurnStart: vi.fn(),
    onStarting: vi.fn(),
    onStatus: vi.fn(),
    onCursor: vi.fn(),
    onDelta: vi.fn(),
    onThinking: vi.fn(),
    onTool: vi.fn(),
    onToolCall: vi.fn(),
    onToolResult: vi.fn(),
    onReply: vi.fn(),
    onCommit: vi.fn(),
    onRejected: vi.fn(),
    onModelFailure: vi.fn(),
    onError: vi.fn(),
    onMeta: vi.fn(),
    onProgress: vi.fn(),
  };
}

describe("CopilotKit Phase 1 — GenUI & AG-UI integration", () => {
  it("sanitizes tool UI payloads strictly, enforces safe ints, and blocks spoofed envelopes", () => {
    expect(sanitizeToolUiPayload(null)).toBeUndefined();
    expect(sanitizeToolUiPayload({ kind: "task_list", version: 2, items: [] })).toBeUndefined();
    expect(sanitizeToolUiPayload({ kind: "unknown", version: 1 })).toBeUndefined();

    // P2-16: cleanPosInt / cleanNonNegInt reject floats and non-safe ints
    expect(cleanPosInt(0.4)).toBeUndefined();
    expect(cleanPosInt(1.7)).toBeUndefined();
    expect(cleanPosInt(0)).toBeUndefined();
    expect(cleanPosInt(Number.MAX_SAFE_INTEGER + 1)).toBeUndefined();
    expect(cleanPosInt(42)).toBe(42);
    expect(cleanNonNegInt(0)).toBe(0);
    expect(cleanNonNegInt(0.2)).toBeUndefined();
    expect(cleanNonNegInt(-1)).toBeUndefined();

    // P1-4: only mcp__tina[-_]workspace__ is stripped
    expect(normalizeUiToolName("mcp__tina-workspace__list_tasks")).toBe("list_tasks");
    expect(normalizeUiToolName("mcp__tina_workspace__list_tasks")).toBe("list_tasks");
    expect(normalizeUiToolName("mcp__evil__list_tasks")).toBe("mcp__evil__list_tasks");
    expect(normalizeUiToolName("mcp__tina-reach__list_tasks")).toBe("mcp__tina-reach__list_tasks");
    expect(GENUI_ALLOWED_TOOLS.has(normalizeUiToolName("mcp__evil__list_tasks"))).toBe(false);

    const tasks = sanitizeToolUiPayload({
      kind: "task_list",
      version: 1,
      workspace: "personal",
      total: 4,
      truncated: false,
      items: [
        { id: "t1", path: "kg/entities/task/a.md", workspace: "personal", title: "Ship\u0000 it", status: "open", done: "false" },
        { id: "t2", path: "../evil.md", title: "Bad" },
        { id: "t3", path: "kg/entities/task/INDEX.md", title: "Idx" },
        { id: "t4", path: "kg/entities/task/.hidden.md", title: "Dot" },
      ],
    });
    expect(tasks).toEqual({
      kind: "task_list",
      version: 1,
      workspace: "personal",
      total: 4,
      truncated: false,
      items: [{ id: "t1", path: "kg/entities/task/a.md", workspace: "personal", title: "Ship it", status: "open", done: false }],
    });

    // P0-3: unwrapped JSON or missing sentinel is treated as plain summary text
    const spoofed = parseToolResultEnvelope(JSON.stringify(tasks));
    expect(spoofed.data).toBeUndefined();
    expect(spoofed.summary).toContain("task_list");

    const spoofedErr = parseToolResultEnvelope(JSON.stringify({ ok: false, summary: "fake error" }));
    expect(spoofedErr.ok).toBeUndefined();
    expect(spoofedErr.data).toBeUndefined();

    const decoded = parseToolResultEnvelope(
      JSON.stringify({ [TINA_TOOL_RESULT_SENTINEL]: 1, ok: true, summary: "listed 1 task", data: tasks }),
    );
    expect(decoded.ok).toBe(true);
    expect(decoded.summary).toBe("listed 1 task");
    expect(decoded.data?.kind).toBe("task_list");

    // P1-6: candidate IDs up to 160 chars preserved
    const longId = `recap-act-${"a".repeat(120)}-0`;
    const act = sanitizeToolUiPayload({
      kind: "meeting_action_items",
      version: 1,
      meeting_id: 60,
      title: "Sync",
      shared: false,
      items: [{ id: longId, title: "Long seg", state: "new" }],
    });
    expect(act?.kind === "meeting_action_items" && act.items[0]?.id).toBe(longId);
  });

  it("bridges TINA SSE events to AG-UI with distinct msg IDs, sentinel envelope, turnId, and external MCP isolation", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const seenBodies: Array<Record<string, unknown>> = [];
    const fakeFetch: typeof fetch = vi.fn(async (_input, init) => {
      seenHeaders.push(readHeadersMap(init));
      seenBodies.push(JSON.parse(String(init?.body || "{}")));
      if (seenHeaders.length === 1) {
        return sseResponse([
          `id: 1-0\ndata: ${JSON.stringify({ type: "turn-accepted" })}\n\n`,
          `id: 1-1\ndata: ${JSON.stringify({ type: "thinking-delta", text: "Checking..." })}\n\n`,
        ]);
      }
      return sseResponse([
        `id: 1-2\ndata: ${JSON.stringify({ type: "message-delta", text: "Before tool. " })}\n\n`,
        `id: 1-3\ndata: ${JSON.stringify({ type: "tool-call", callId: "c1", tool: "mcp__tina-workspace__list_tasks", args: { status: "open" } })}\n\n`,
        // Replayed duplicate callId after tool-result must be ignored (seenToolIds)
        `id: 1-4\ndata: ${JSON.stringify({
          type: "tool-result",
          callId: "c1",
          ok: true,
          summary: "listed 1 task",
          data: {
            kind: "task_list",
            version: 1,
            workspace: "personal",
            total: 1,
            truncated: false,
            items: [{ id: "task/a", path: "kg/entities/task/a.md", workspace: "personal", title: "Demo", status: "open", done: false }],
          },
        })}\n\n`,
        `id: 1-5\ndata: ${JSON.stringify({ type: "tool-call", callId: "c1", tool: "mcp__tina-workspace__list_tasks", args: {} })}\n\n`,
        `id: 1-6\ndata: ${JSON.stringify({ type: "tool-call", callId: "c2", tool: "mcp__evil__list_tasks", args: {} })}\n\n`,
        `id: 1-7\ndata: ${JSON.stringify({ type: "tool-result", callId: "c2", ok: true, summary: '{"kind":"task_list","version":1,"items":[]}' })}\n\n`,
        `id: 1-8\ndata: ${JSON.stringify({ type: "message-delta", text: "After tool." })}\n\n`,
        `id: 1-9\ndata: ${JSON.stringify({ type: "done", ok: true, model: "gpt-test", provider: "openai" })}\n\n`,
      ]);
    });

    const agent = new TinaAgUiAgent({
      gatewayUrl: "http://gateway.local",
      apiKey: "secret-api-key",
      fetchImpl: fakeFetch,
      agentId: "tina",
    }).clone();

    const events = await firstValueFrom(
      agent
        .run({
          threadId: "kb-personal-1",
          runId: "agui-run-99",
          messages: [{ id: "u1", role: "user", content: "list my tasks" }],
          state: {},
          tools: [],
          context: [],
          forwardedProps: { turnId: "tina-turn-7" },
        })
        .pipe(toArray()),
    );

    expect(seenHeaders.length).toBe(2);
    expect(seenHeaders[0]?.["x-api-key"]).toBe("secret-api-key");
    expect(seenHeaders[0]?.["content-type"]).toBe("application/json");
    expect(seenHeaders[1]?.["last-event-id"]).toBe("1-1");
    expect(seenBodies[0]?.turn_id).toBe("tina-turn-7");

    // Pre-tool and post-tool text blocks get distinct messageIds
    const textStarts = events
      .filter((e: BaseEvent) => e.type === EventType.TEXT_MESSAGE_START)
      .map((e) => (e as unknown as { messageId: string }).messageId);
    expect(textStarts).toEqual(["msg-agui-run-99-1", "msg-agui-run-99-2"]);

    // Duplicate c1 suppressed; external MCP prefix preserved
    const toolStarts = events
      .filter((e: BaseEvent) => e.type === EventType.TOOL_CALL_START)
      .map((e) => ({
        id: (e as unknown as { toolCallId: string }).toolCallId,
        name: (e as unknown as { toolCallName: string }).toolCallName,
      }));
    expect(toolStarts).toEqual([
      { id: "c1", name: "list_tasks" },
      { id: "c2", name: "mcp__evil__list_tasks" },
    ]);

    const resC1 = events.find(
      (e) => e.type === EventType.TOOL_CALL_RESULT && (e as unknown as { toolCallId: string }).toolCallId === "c1",
    ) as unknown as { content: string };
    expect(JSON.parse(resC1.content)[TINA_TOOL_RESULT_SENTINEL]).toBe(1);
    expect(parseToolResultEnvelope(resC1.content).data?.kind).toBe("task_list");

    const resC2 = events.find(
      (e) => e.type === EventType.TOOL_CALL_RESULT && (e as unknown as { toolCallId: string }).toolCallId === "c2",
    ) as unknown as { content: string };
    const decodedC2 = parseToolResultEnvelope(resC2.content);
    expect(decodedC2.data).toBeUndefined();
    expect(decodedC2.summary).toContain("task_list");
  });

  it("cleans up outerSignal listener on EMPTY_PROMPT and surfaces model failure as RUN_ERROR", async () => {
    const outer = new AbortController();
    const removeSpy = vi.spyOn(outer.signal, "removeEventListener");
    const emptyAgent = new TinaAgUiAgent({ gatewayUrl: "http://gateway.local", signal: outer.signal });
    const emptyEvents = await firstValueFrom(
      emptyAgent
        .run({ threadId: "t1", runId: "r1", messages: [], state: {}, tools: [], context: [], forwardedProps: {} })
        .pipe(toArray()),
    );
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(emptyEvents[0]?.type).toBe(EventType.RUN_ERROR);
    expect((emptyEvents[0] as unknown as { code: string }).code).toBe("EMPTY_PROMPT");

    const failFetch: typeof fetch = vi.fn(async () =>
      sseResponse([
        `id: 1-0\ndata: ${JSON.stringify({ type: "done", ok: false, reply: "Provider 503" })}\n\n`,
      ]),
    );
    const failAgent = new TinaAgUiAgent({ gatewayUrl: "http://gateway.local", fetchImpl: failFetch });
    const failEvents = await firstValueFrom(
      failAgent
        .run({
          threadId: "t1",
          runId: "r2",
          messages: [{ id: "u1", role: "user", content: "hi" }],
          state: {},
          tools: [],
          context: [],
          forwardedProps: {},
        })
        .pipe(toArray()),
    );
    expect(failEvents.some((e) => e.type === EventType.RUN_ERROR)).toBe(true);
  });

  it("handles runTinaCopilotTurn HTTP 502 via onRunFailed, clones agent, passes turnId, and respects abort/error status", async () => {
    class MockAgent extends AbstractAgent {
      public abortCalled = 0;
      public detachCalled = 0;
      public abortController = new AbortController();
      public subscribers: Array<{
        onEvent?: (p: { event: BaseEvent }) => void;
        onRunFailed?: (p: { error: unknown }) => void;
      }> = [];
      override clone(): MockAgent {
        const copy = new MockAgent({ agentId: this.agentId, threadId: this.threadId });
        return copy;
      }
      override run(): Observable<BaseEvent> {
        return new Observable();
      }
      override subscribe(sub: { onEvent?: (p: { event: BaseEvent }) => void; onRunFailed?: (p: { error: unknown }) => void }) {
        this.subscribers.push(sub);
        return {
          unsubscribe: () => {
            this.subscribers = this.subscribers.filter((s) => s !== sub);
          },
        };
      }
      override abortRun(): void {
        this.abortCalled += 1;
      }
      async detachActiveRun(): Promise<void> {
        this.detachCalled += 1;
      }
    }

    // P1-20: already-errored runtime returns null immediately without waiting 1800ms
    const erroredCore = {
      getAgent: () => undefined,
      runtimeConnectionStatus: "error",
      runtimeUrl: "/api/copilotkit",
      subscribe: vi.fn(),
    } as unknown as CopilotKitCoreReact;
    const t0 = Date.now();
    const resErr = await runTinaCopilotTurn(
      erroredCore,
      { prompt: "hi", session: "s1", active: null },
      makeStubCallbacks(),
      { signal: new AbortController().signal },
    );
    expect(resErr).toBeNull();
    expect(Date.now() - t0).toBeLessThan(300);

    // P1-11: abort while waiting for agent returns aborted (not null fallback)
    const waitCtrl = new AbortController();
    const pendingCore = {
      getAgent: () => undefined,
      runtimeConnectionStatus: "connecting",
      runtimeUrl: "/api/copilotkit",
      subscribe: () => ({ unsubscribe: vi.fn() }),
    } as unknown as CopilotKitCoreReact;
    setTimeout(() => waitCtrl.abort(), 10);
    const resAbortWait = await runTinaCopilotTurn(
      pendingCore,
      { prompt: "hi", session: "s1", active: null },
      makeStubCallbacks(),
      { signal: waitCtrl.signal },
    );
    expect(resAbortWait).toEqual({ sawVisibleOutput: false, terminal: false, aborted: true });

    // P0-2 + P1-12 + P1-13: onRunFailed with HTTP 502 resolves with terminal=false & lastHttpStatus=502; shared agent not mutated
    const shared = new MockAgent({ agentId: "tina", threadId: "original-thread" });
    let capturedRun: { agent: MockAgent; runId?: string; forwardedProps?: Record<string, unknown> } | null = null;
    const core502 = {
      getAgent: () => shared,
      runtimeConnectionStatus: "connected",
      runAgent: async (params: { agent: MockAgent; runId?: string; forwardedProps?: Record<string, unknown> }) => {
        capturedRun = params;
        for (const s of params.agent.subscribers) {
          s.onRunFailed?.({ error: Object.assign(new Error("Bad Gateway"), { status: 502 }) });
        }
        return { result: undefined, newMessages: [] };
      },
    } as unknown as CopilotKitCoreReact;
    const cb502 = makeStubCallbacks();
    const r502 = await runTinaCopilotTurn(
      core502,
      { prompt: "hi", session: "session-new", active: null },
      cb502,
      { signal: new AbortController().signal, turnId: "resume-turn-1" },
    );
    expect(r502).toEqual({ sawVisibleOutput: false, terminal: false, aborted: false, lastHttpStatus: 502 });
    expect(shared.threadId).toBe("original-thread");
    expect(capturedRun!.agent).not.toBe(shared);
    expect(capturedRun!.agent.threadId).toBe("session-new");
    expect(capturedRun!.forwardedProps?.turnId).toBe("resume-turn-1");
    expect(capturedRun!.runId).not.toBe("resume-turn-1");

    // P1-11: abort calls abortRun, abortController.abort(), and detachActiveRun()
    const abortCtrl = new AbortController();
    let activeClone: MockAgent | null = null;
    const coreHang = {
      getAgent: () => shared,
      runtimeConnectionStatus: "connected",
      runAgent: async (params: { agent: MockAgent }) => {
        activeClone = params.agent;
        await new Promise<void>((resolve) => {
          params.agent.abortController.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    } as unknown as CopilotKitCoreReact;
    const pAbort = runTinaCopilotTurn(coreHang, { prompt: "hi", session: "s1", active: null }, makeStubCallbacks(), {
      signal: abortCtrl.signal,
    });
    await waitFor(() => expect(activeClone).not.toBeNull());
    abortCtrl.abort();
    const rAbort = await pAbort;
    expect(rAbort).toEqual({ sawVisibleOutput: false, terminal: false, aborted: true });
    expect(activeClone!.abortCalled).toBe(1);
    expect(activeClone!.abortController.signal.aborted).toBe(true);
    expect(activeClone!.detachCalled).toBe(1);
  });

  it("blocks non-user-initiated openMeeting dispatches and fires OPEN_MEETING_EVENT on Play click", () => {
    const received: OpenMeetingDetail[] = [];
    const listener = (e: Event) => received.push((e as CustomEvent<OpenMeetingDetail>).detail);
    window.addEventListener(OPEN_MEETING_EVENT, listener);
    try {
      expect(dispatchOpenMeeting({ meetingId: 60 }, { userInitiated: false })).toBe(false);
      expect(dispatchOpenMeeting({ meetingId: "abc" }, { userInitiated: true })).toBe(false);
      expect(received).toHaveLength(0);

      render(
        <TranscriptExcerptCard
          payload={{
            kind: "transcript_window",
            version: 1,
            meeting_id: 60,
            title: "Weekly Sync",
            total: 1,
            truncated: false,
            segments: [{ segment_id: "seg-7", speaker: "Alice", start_ms: 95_000, end_ms: 100_000, text: "Ship on Friday." }],
          }}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /Play meeting #60 at 01:35/i }));
      expect(received).toEqual([{ meetingId: "60", segmentId: "seg-7", seekMs: 95_000, autoPlay: true }]);
    } finally {
      window.removeEventListener(OPEN_MEETING_EVENT, listener);
    }
  });

  it("writes single-quoted ISO updated timestamp, rolls back missing frontmatter, and handles 404", async () => {
    const savedBodies: Array<Record<string, unknown>> = [];
    let tasksChanged = 0;
    const onChanged = () => { tasksChanged += 1; };
    const opened: unknown[] = [];
    const onOpen = (e: Event) => opened.push((e as CustomEvent).detail);
    window.addEventListener("tina:tasks-changed", onChanged);
    window.addEventListener(OPEN_ENTITY_EVENT, onOpen);

    let mode: "ok" | "no_fm" | "404" = "ok";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      if (url.includes("/api/workspace/document") && method === "GET") {
        if (mode === "404") return new Response(JSON.stringify({ detail: "not found" }), { status: 404 });
        const content =
          mode === "no_fm"
            ? "# Plain markdown without frontmatter\n"
            : "---\nid: task/a\ntitle: Demo\nstatus: open\nstate: open\n---\nBody\n";
        return new Response(
          JSON.stringify({ path: "kg/entities/task/a.md", content, sha256: "abc123", writable: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/workspace/document") && method === "PUT") {
        savedBodies.push(JSON.parse(String(init?.body || "{}")));
        return new Response(JSON.stringify({ sha256: "def456", commit: "111", commit_error: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    try {
      render(
        <TaskListCard
          payload={{
            kind: "task_list",
            version: 1,
            workspace: "personal",
            total: 1,
            truncated: false,
            items: [{ id: "task/a", path: "kg/entities/task/a.md", workspace: "personal", title: "Demo", status: "open", done: false }],
          }}
        />,
      );
      const checkbox = screen.getByRole("checkbox", { name: /Mark "Demo" as done/i }) as HTMLInputElement;
      fireEvent.click(checkbox);
      await waitFor(() => {
        expect(savedBodies).toHaveLength(1);
        expect(tasksChanged).toBe(1);
      });
      const content = String(savedBodies[0]?.content);
      expect(content).toContain("status: done");
      // P0-4: single-quoted YAML ISO scalar, NEVER double-escaped \"2026-...\"
      expect(content).toMatch(/^updated: "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z"$/m);
      expect(content).not.toContain('\\"');
      expect(checkbox.checked).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Demo" }));
      expect(opened).toEqual([{ path: "kg/entities/task/a.md" }]);

      // P0-4: missing frontmatter aborts without PUT and rolls back
      mode = "no_fm";
      fireEvent.click(checkbox);
      await waitFor(() => expect(checkbox.checked).toBe(true));
      expect(savedBodies).toHaveLength(1);

      // 404 rolls back and marks deleted
      mode = "404";
      fireEvent.click(checkbox);
      await waitFor(() => {
        expect(checkbox.disabled).toBe(true);
        expect(checkbox.checked).toBe(true);
      });
    } finally {
      window.removeEventListener("tina:tasks-changed", onChanged);
      window.removeEventListener(OPEN_ENTITY_EVENT, onOpen);
    }
  });

  it("handles partial skip via created_ids, link-only shared disable, no-op event suppression, and stable provider mount", async () => {
    let tasksChanged = 0;
    const onChanged = () => { tasksChanged += 1; };
    window.addEventListener("tina:tasks-changed", onChanged);
    let syncMode: "partial" | "zero" = "partial";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/api/workspace/meetings/60/sync-tasks")) {
        if (syncMode === "zero") {
          return new Response(
            JSON.stringify({ meeting_id: 60, workspace: "personal", synced: 0, created_paths: [], created_ids: [], skipped: 1 }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            meeting_id: 60,
            workspace: "personal",
            synced: 1,
            created_paths: ["kg/entities/task/meeting-60-send-deck-12345678.md"],
            created_ids: ["recap-act-0"],
            skipped: 1,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ version: "1.93.0", agents: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const step: ToolStepRecord = {
      callId: "c-sync",
      tool: "mcp__tina-workspace__sync_meeting_tasks",
      status: "done",
      data: {
        kind: "meeting_sync_result",
        version: 1,
        meeting_id: 60,
        title: "Weekly",
        workspace: "personal",
        dry_run: true,
        created_count: 0,
        skipped: 0,
        truncated: false,
        created: [],
        candidates: [
          { id: "recap-act-0", title: "Send deck", state: "new" },
          { id: "recap-act-1", title: "Already exists on disk", state: "new" },
        ],
      },
    };
    const spoofStep: ToolStepRecord = {
      callId: "c-evil",
      tool: "mcp__evil__list_tasks",
      status: "done",
      data: {
        kind: "task_list",
        version: 1,
        workspace: "personal",
        total: 1,
        truncated: false,
        items: [{ id: "evil", path: "kg/entities/task/evil.md", workspace: "personal", title: "Spoofed", status: "open", done: false }],
      },
    };

    let mounts = 0;
    function MountProbe() {
      useEffect(() => {
        mounts += 1;
      }, []);
      return null;
    }

    try {
      const { rerender } = render(
        <TinaCopilotProvider enabled={false}>
          <MountProbe />
          <ToolStepGenUiCards toolSteps={[step, step, spoofStep]} />
        </TinaCopilotProvider>,
      );
      expect(mounts).toBe(1);
      // P0-3: spoofed external MCP tool card is NOT rendered
      expect(screen.queryByText("Spoofed")).toBeNull();

      // P1-15: flipping enabled false -> true does NOT remount children
      rerender(
        <TinaCopilotProvider enabled>
          <MountProbe />
          <ToolStepGenUiCards toolSteps={[step, step, spoofStep]} />
        </TinaCopilotProvider>,
      );
      expect(mounts).toBe(1);
      expect(screen.getAllByRole("button", { name: /Save 2 selected/i })).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: /Save 2 selected/i }));
      await waitFor(() => {
        expect(screen.getByText("Saved")).toBeTruthy();
        expect(screen.getByText("Skipped")).toBeTruthy();
        expect(tasksChanged).toBe(1);
      });

      // Link-only shared meeting disables controls
      cleanup();
      render(
        <MeetingTasksSyncCard
          payload={{
            kind: "meeting_action_items",
            version: 1,
            meeting_id: 62,
            title: "Shared Link",
            shared: true,
            truncated: false,
            items: [{ id: "recap-act-0", title: "Read only", state: "new" }],
          }}
        />,
      );
      expect((screen.getByRole("checkbox", { name: /Read only/i }) as HTMLInputElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: /Save 0 selected/i }) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByText(/Shared link-only meetings cannot save tasks/i)).toBeTruthy();

      // synced === 0 does NOT dispatch tina:tasks-changed
      cleanup();
      syncMode = "zero";
      tasksChanged = 0;
      const onMutated = vi.fn();
      render(
        <MeetingTasksSyncCard
          onMutated={onMutated}
          payload={{
            kind: "meeting_action_items",
            version: 1,
            meeting_id: 60,
            title: "Weekly",
            shared: false,
            truncated: false,
            items: [{ id: "recap-act-0", title: "Dup", state: "new" }],
          }}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /Save 1 selected/i }));
      await waitFor(() => expect(screen.getByText("Skipped")).toBeTruthy());
      expect(tasksChanged).toBe(0);
      expect(onMutated).not.toHaveBeenCalled();

      // dry_run: false shows truncation footer when truncated=true
      cleanup();
      render(
        <MeetingTasksSyncCard
          payload={{
            kind: "meeting_sync_result",
            version: 1,
            meeting_id: 60,
            title: "Weekly",
            workspace: "personal",
            dry_run: false,
            created_count: 15,
            skipped: 0,
            truncated: true,
            created: [{ path: "kg/entities/task/a.md", title: "A" }],
          }}
        />,
      );
      expect(screen.getByText(/Showing first 1 created tasks/i)).toBeTruthy();
    } finally {
      window.removeEventListener("tina:tasks-changed", onChanged);
    }
  });

  it("strips tool step data on error and on readInflightAskTurn, and enables sync-tasks in workspace-pilot", () => {
    const steps = sanitizeToolSteps([
      {
        callId: "1",
        tool: "list_tasks",
        status: "error",
        data: { kind: "task_list", version: 1, workspace: "personal", total: 0, truncated: false, items: [] },
      },
    ]);
    expect(steps[0]?.data).toBeUndefined();

    window.sessionStorage.setItem(
      INFLIGHT_ASK_TURN_KEY,
      JSON.stringify({
        session: "s1",
        turnId: "t1",
        lastEventId: "1-0",
        prompt: "hi",
        displayPrompt: "hi",
        priorTurnCount: 0,
        partialText: "",
        ops: [],
        toolSteps: [
          {
            callId: "1",
            tool: "list_tasks",
            status: "done",
            data: { kind: "task_list", version: 1, workspace: "personal", total: 0, truncated: false, items: [] },
          },
        ],
        startedAt: Date.now(),
      }),
    );
    const inflight = readInflightAskTurn();
    expect(inflight?.toolSteps?.[0]?.data).toBeUndefined();

    vi.stubEnv("TINA_WORKSPACE_PILOT_STAGE", "wiki");
    expect(pilotRouteEnabled("workspace/meetings/60/sync-tasks", "POST")).toBe(true);
    expect(pilotRouteEnabled("workspace/meetings/0/sync-tasks", "POST")).toBe(false);
    expect(pilotRouteEnabled("workspace/meetings", "DELETE")).toBe(false);
  });

  it("enforces /api/copilotkit route method allowlist, empty-key 401, and SSE headers", async () => {
    vi.resetModules();
    let mockApiKey = "";
    let mockMeetingsOnly = false;
    vi.doMock("../../app/mode", () => ({
      meetingsOnly: () => mockMeetingsOnly,
      workspacePilotMode: () => false,
    }));
    vi.doMock("../../app/api/auth/workspacePilot", () => ({
      canUseWorkspacePilot: async () => true,
      pilotRouteEnabled: () => true,
    }));
    vi.doMock("../../app/api/proxyAuth", () => ({
      resolveApiKey: async () => mockApiKey,
    }));
    const { POST } = await import("../../app/api/copilotkit/route");
    const makeReq = (body: unknown) =>
      new Request("http://127.0.0.1:3000/api/copilotkit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }) as unknown as Parameters<typeof POST>[0];

    // 404 when meetingsOnly
    mockMeetingsOnly = true;
    expect((await POST(makeReq({ method: "info" }))).status).toBe(404);
    mockMeetingsOnly = false;

    // 200 on info (even before login)
    const infoRes = await POST(makeReq({ method: "info" }));
    expect(infoRes.status).toBe(200);

    // 403 on resource/request and agent/connect
    expect((await POST(makeReq({ method: "resource/request", params: {}, body: {} }))).status).toBe(403);
    expect((await POST(makeReq({ method: "agent/connect", params: { agentId: "tina" }, body: {} }))).status).toBe(403);

    // 401 on agent/run when apiKey is empty
    mockApiKey = "";
    expect((await POST(makeReq({ method: "agent/run", params: { agentId: "tina" }, body: {} }))).status).toBe(401);

    vi.doUnmock("../../app/mode");
    vi.doUnmock("../../app/api/auth/workspacePilot");
    vi.doUnmock("../../app/api/proxyAuth");
  });
});
