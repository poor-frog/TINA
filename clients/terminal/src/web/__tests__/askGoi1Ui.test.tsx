import { describe, it, expect, vi, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { streamChatTurn, type ChatTurnMeta, type ToolCallEvent, type ToolResultEvent } from "../../surfaces/chatStream";
import {
  compactToolArgs,
  computeTurnTotalTokens,
  sanitizeChatSources,
  type ChatSource,
  type ToolStepRecord,
} from "../../surfaces/chatMeta";
import { Markdown } from "../../ui-kit/Markdown";
import { SourceFavicon, sourceFaviconUrl } from "../../ui-kit/SourceFavicon";
import { AgentActivitySteps, extractToolArgPreview } from "../AgentActivitySteps";
import { SourcesBar } from "../SourcesBar";
import {
  ContextUsageMeter,
  computeContextMetrics,
  formatCompactTokens,
  resolveContextWindow,
} from "../ContextUsageMeter";
import {
  hydrateHistoryTurnMeta,
  readScopedInflightTurn,
  writeScopedInflightTurn,
} from "../askSessionPersistence";
import { useResumableChatStream, type ResumableChatMessage } from "../useResumableChatStream";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

function makeSseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(frames.join("")));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("Gói 1 — Chain of Thought, Tool I/O, Citations/Sources, Context Meter", () => {
  it("streams thinking-delta, structured tool-call/tool-result, and sanitized done metadata", async () => {
    const sse = [
      `id: 1-0\ndata: ${JSON.stringify({ type: "turn-accepted" })}\n\n`,
      `id: 2-0\ndata: ${JSON.stringify({ type: "thinking-delta", text: "Checking roadmap notes first." })}\n\n`,
      `id: 3-0\ndata: ${JSON.stringify({
        type: "tool-call",
        callId: "tc_1",
        tool: "read_wiki",
        args: { path: "kg/roadmap.md" },
      })}\n\n`,
      `id: 4-0\ndata: ${JSON.stringify({
        type: "tool-result",
        callId: "tc_1",
        ok: true,
        summary: "Read 420 bytes from kg/roadmap.md",
      })}\n\n`,
      `id: 5-0\ndata: ${JSON.stringify({ type: "message-delta", text: "Q4 launch is on track [1]." })}\n\n`,
      `id: 6-0\ndata: ${JSON.stringify({
        type: "done",
        ok: true,
        reply: "Q4 launch is on track [1].",
        model: "claude-sonnet-4-20250514",
        provider: "bedrock",
        usage: { input_tokens: 12000, cached_tokens: 8000, output_tokens: 450, thinking_tokens: 310, context_tokens: 20450 },
        sources: [
          { url: "https://docs.python.org/3/", title: "Python 3 Docs" },
          { url: "javascript:alert(1)", title: "Evil XSS" },
          { url: "data:text/html,<script>alert(1)</script>", title: "Evil Data" },
        ],
      })}\n\n`,
      `id: 7-0\ndata: ${JSON.stringify({ type: "turn-complete" })}\n\n`,
    ];

    const thinkingChunks: string[] = [];
    const toolCalls: ToolCallEvent[] = [];
    const toolResults: ToolResultEvent[] = [];
    const metas: ChatTurnMeta[] = [];
    const deltas: string[] = [];

    const controller = new AbortController();
    const res = await streamChatTurn(
      { prompt: "Status?", session: "s1", active: null },
      {
        onDelta: (t) => deltas.push(t),
        onThinking: (t) => thinkingChunks.push(t),
        onTool: () => {},
        onToolCall: (ev) => toolCalls.push(ev),
        onToolResult: (ev) => toolResults.push(ev),
        onMeta: (m) => metas.push(m),
        onCommit: () => {},
        onRejected: () => {},
        onModelFailure: () => {},
        onError: () => {},
        onStarting: () => {},
      },
      {
        signal: controller.signal,
        fetchImpl: vi.fn(async () => makeSseResponse(sse)) as unknown as typeof fetch,
      },
    );

    expect(res.terminal).toBe(true);
    expect(thinkingChunks.join("")).toBe("Checking roadmap notes first.");
    expect(toolCalls).toEqual([{ callId: "tc_1", tool: "read_wiki", args: { path: "kg/roadmap.md" } }]);
    expect(toolResults).toEqual([{ callId: "tc_1", ok: true, summary: "Read 420 bytes from kg/roadmap.md" }]);
    expect(deltas.join("")).toBe("Q4 launch is on track [1].");
    expect(metas).toHaveLength(1);
    expect(metas[0].model).toBe("claude-sonnet-4-20250514");
    expect(metas[0].usage?.context_tokens).toBe(20450);
    expect(metas[0].sources).toHaveLength(1);
    expect(metas[0].sources?.[0].url).toBe("https://docs.python.org/3/");
    expect(metas[0].sources?.[0].host).toBe("docs.python.org");
  });

  it("renders Chain of Thought reasoning and expandable Tool input/output with error state", () => {
    expect(extractToolArgPreview({ path: "kg/roadmap.md" })).toBe("kg/roadmap.md");

    const { rerender } = render(
      <AgentActivitySteps
        streaming={true}
        thinking="Step 1: inspect roadmap.\nStep 2: verify release notes."
        toolSteps={[
          {
            callId: "c1",
            tool: "read_wiki",
            args: { workspace: "personal", path: "kg/roadmap.md" },
            status: "done",
            summary: "kg/roadmap.md (420 bytes)",
          },
          {
            callId: "c2",
            tool: "reach_web_search",
            args: { query: "Q4 launch date" },
            status: "error",
            summary: "Network timeout after 10s",
          },
        ]}
      />,
    );

    // Auto-expanded while streaming
    expect(screen.getByTestId("chain-of-thought-panel")).toBeTruthy();
    expect(screen.getByTestId("cot-reasoning").textContent).toContain("Step 1: inspect roadmap.");

    // Transition to finished: auto-collapses to "Thought for Xs · 2 steps"
    rerender(
      <AgentActivitySteps
        streaming={false}
        thinkingDurationSec={4}
        thinking="Step 1: inspect roadmap.\nStep 2: verify release notes."
        toolSteps={[
          {
            callId: "c1",
            tool: "read_wiki",
            args: { workspace: "personal", path: "kg/roadmap.md" },
            status: "done",
            summary: "kg/roadmap.md (420 bytes)",
          },
          {
            callId: "c2",
            tool: "reach_web_search",
            args: { query: "Q4 launch date" },
            status: "error",
            summary: "Network timeout after 10s",
          },
        ]}
      />,
    );

    const trigger = screen.getByRole("button", { name: /Thought for 4s · 2 steps/i });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("chain-of-thought-panel")).toBeNull();

    // Re-expand Chain of Thought
    fireEvent.click(trigger);
    expect(screen.getByTestId("chain-of-thought-panel")).toBeTruthy();

    // Expand tool #1 to inspect Input & Output
    const readBtn = screen.getByRole("button", { name: /Read page kg\/roadmap\.md/i });
    fireEvent.click(readBtn);
    const drawer = screen.getByTestId("tool-io-drawer");
    expect(drawer.textContent).toContain("kg/roadmap.md (420 bytes)");
    expect(drawer.textContent).toContain("Completed");

    // Expand tool #2 (error)
    const searchBtn = screen.getByRole("button", { name: /Searched the web.*Q4 launch date/i });
    fireEvent.click(searchBtn);
    const drawers = screen.getAllByTestId("tool-io-drawer");
    expect(drawers[1].textContent).toContain("Network timeout after 10s");
    expect(drawers[1].textContent).toContain("Error");
  });

  it("renders interactive inline citation badges, strips duplicate bibliography, and toggles SourcesBar", () => {
    const sources = sanitizeChatSources([
      { url: "https://docs.python.org/3/", title: "Python 3 Docs", snippet: "Official Python reference." },
      { url: "https://peps.python.org/pep-0008/", title: "PEP 8 Style Guide" },
      { url: "javascript:alert(1)", title: "Blocked" },
    ]);
    expect(sources).toHaveLength(2);

    const md = [
      "Python 3 docs [1] and style rules [2](https://peps.python.org/pep-0008/) apply.",
      "",
      "Nguồn web đã mở/tra cứu:",
      "- [Python 3 Docs](https://docs.python.org/3/)",
      "- [PEP 8 Style Guide](https://peps.python.org/pep-0008/)",
    ].join("\n");

    render(
      <div>
        <Markdown sources={sources} hideWebSourcesBlock={true}>
          {md}
        </Markdown>
        <SourcesBar sources={sources} />
      </div>,
    );

    // Raw bibliography ledger is suppressed when SourcesBar handles it
    expect(screen.queryByText("Nguồn web đã tra cứu")).toBeNull();

    // Inline citation pill [1] opens accessible preview card on click
    const cite1 = screen.getByRole("button", { name: /Source 1: Python 3 Docs/i });
    fireEvent.click(cite1);
    const dialog = screen.getByRole("dialog", { name: "Citation 1" });
    expect(dialog.textContent).toContain("docs.python.org");
    expect(dialog.textContent).toContain("Official Python reference.");
    const openLink = dialog.querySelector("a");
    expect(openLink?.getAttribute("href")).toBe("https://docs.python.org/3/");
    expect(openLink?.getAttribute("rel")).toContain("noopener");

    // Inline numeric markdown link [2](https://...) also renders as InlineCitationBadge
    expect(screen.getByRole("button", { name: /Source 2: PEP 8 Style Guide/i })).toBeTruthy();

    // SourcesBar starts collapsed and expands on click
    const sourcesTrigger = screen.getByRole("button", { name: /Used 2 sources/i });
    expect(sourcesTrigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(sourcesTrigger);
    expect(sourcesTrigger.getAttribute("aria-expanded")).toBe("true");
    const list = screen.getByRole("list", { name: "Cited sources" });
    expect(list.querySelectorAll("a")).toHaveLength(2);
  });

  it("computes context token metrics accurately and renders ContextUsageMeter popover with New chat action", async () => {
    expect(resolveContextWindow("us.anthropic.claude-sonnet-4-20250514-v1:0")).toBe(200_000);
    expect(resolveContextWindow("gemini-2.5-pro")).toBe(1_000_000);
    expect(resolveContextWindow("gpt-5")).toBe(400_000);
    expect(formatCompactTokens(36_800)).toBe("36.8K");

    // Claude / Bedrock separate cached tokens fallback when context_tokens absent
    const claudeMetrics = computeContextMetrics(
      { input_tokens: 10_000, cached_tokens: 30_000, output_tokens: 2_000 },
      "claude-sonnet-4",
      "bedrock",
    );
    expect(claudeMetrics?.usedTokens).toBe(42_000);
    expect(claudeMetrics?.percentLabel).toBe("21%");

    // OpenAI already includes cached tokens in input_tokens
    const openaiMetrics = computeContextMetrics(
      { input_tokens: 40_000, cached_tokens: 30_000, output_tokens: 2_000 },
      "gpt-4o",
      "openai",
    );
    expect(openaiMetrics?.usedTokens).toBe(42_000);

    const onStartFresh = vi.fn();
    render(
      <ContextUsageMeter
        usage={{
          input_tokens: 120_000,
          cached_tokens: 40_000,
          thinking_tokens: 1_200,
          output_tokens: 2_000,
          context_tokens: 162_000,
        }}
        model="us.anthropic.claude-sonnet-4-20250514-v1:0"
        provider="bedrock"
        sessionTotalTokens={210_000}
        onStartFresh={onStartFresh}
      />,
    );

    const trigger = screen.getByRole("button", { name: /Context usage 81%/i });
    fireEvent.click(trigger);

    const pop = screen.getByRole("dialog", { name: "Context window usage" });
    expect(pop.textContent).toContain("162K / 200K tokens");
    expect(pop.textContent).toContain("Cached");
    expect(pop.textContent).toContain("Reasoning");
    expect(pop.textContent).toContain("Session total");

    const newChatBtn = screen.getByRole("button", { name: "New chat" });
    fireEvent.click(newChatBtn);
    expect(onStartFresh).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Context window usage" })).toBeNull();
    });
  });

  it("hydrates thinking, toolSteps, sources, usage, and model from saved session history", () => {
    const hydrated = hydrateHistoryTurnMeta({
      role: "agent",
      text: "Done.",
      thinking: "Planned steps.",
      tool_steps: [
        { callId: "t1", tool: "read_wiki", args: { path: "kg/a.md" }, ok: true, summary: "ok" },
        { callId: "t2", tool: "edit_wiki", args: { path: "kg/a.md" }, ok: false, summary: "denied" },
      ],
      sources: [{ url: "https://example.com/a", title: "Example A" }, { url: "javascript:void(0)" }],
      usage: { input_tokens: 1000, output_tokens: 250, context_tokens: 1250 },
      model: "claude-sonnet-4",
      provider: "anthropic",
    });

    expect(hydrated.thinking).toBe("Planned steps.");
    expect(hydrated.ops).toEqual(["read_wiki", "edit_wiki"]);
    expect(hydrated.toolSteps?.[0].status).toBe("done");
    expect(hydrated.toolSteps?.[1].status).toBe("error");
    expect(hydrated.sources).toHaveLength(1);
    expect(hydrated.usage?.context_tokens).toBe(1250);
    expect(hydrated.model).toBe("claude-sonnet-4");
  });

  it("blocks citation host/title spoofing, userinfo URLs, and javascript: links (P0-1)", () => {
    const trustedSources: ChatSource[] = sanitizeChatSources([
      { url: "https://docs.python.org/3/", title: "Python 3 Docs", snippet: "Official docs" },
      { url: "https://user:pass@evil.example/leak", title: "Userinfo Leak" },
    ]);
    expect(trustedSources).toHaveLength(1);
    expect(trustedSources[0].host).toBe("docs.python.org");

    render(
      <Markdown sources={trustedSources}>
        {
          "Spoofed link [1](https://evil.example/phish) and bad userinfo [1](https://user:pass@evil.example/x) and xss [1](javascript:alert(1))."
        }
      </Markdown>,
    );

    // Spoofed [1](https://evil.example/phish) MUST NOT inherit "Python 3 Docs" or "docs.python.org"
    const spoofBtn = screen.getByRole("button", { name: /Source 1: evil\.example/i });
    fireEvent.click(spoofBtn);
    const dialog = screen.getByRole("dialog", { name: "Citation 1" });
    expect(dialog.textContent).toContain("evil.example");
    expect(dialog.textContent).not.toContain("docs.python.org");
    expect(dialog.textContent).not.toContain("Python 3 Docs");
    const link = dialog.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://evil.example/phish");

    // Userinfo and javascript: links must not render as clickable anchors or citation badges
    const allAnchors = Array.from(document.querySelectorAll("a")).map((a) => a.getAttribute("href") ?? "");
    expect(allAnchors.some((h) => h.includes("user:pass") || h.startsWith("javascript:"))).toBe(false);
  });

  it("keeps Chain of Thought open with running spinner when preamble text precedes a tool call (P0-2)", () => {
    const { rerender } = render(
      <AgentActivitySteps
        streaming={true}
        hasAnswerText={true}
        thinking="Checking docs first..."
        toolSteps={[{ callId: "c1", tool: "read_wiki", args: { path: "kg/a.md" }, status: "running" }]}
      />,
    );

    expect(screen.getByTestId("chain-of-thought-panel")).toBeTruthy();
    const runningItem = screen.getByRole("button", { name: /Reading page… kg\/a\.md/i }).closest("li");
    expect(runningItem?.getAttribute("data-status")).toBe("running");

    // Once the tool finishes while answer text is already streaming, panel auto-collapses
    rerender(
      <AgentActivitySteps
        streaming={true}
        hasAnswerText={true}
        thinking="Checking docs first..."
        toolSteps={[{ callId: "c1", tool: "read_wiki", args: { path: "kg/a.md" }, status: "done", summary: "ok" }]}
      />,
    );
    expect(screen.queryByTestId("chain-of-thought-panel")).toBeNull();
  });

  it("handles adjacent citations, arr[1], balanced-paren URLs, fenced Sources, and mid-doc References (P1-4 & P1-5)", () => {
    const sources = sanitizeChatSources([
      { url: "https://en.wikipedia.org/wiki/Python_(programming_language)", title: "Python Wiki" },
      { url: "https://peps.python.org/pep-0008/", title: "PEP 8" },
    ]);

    const md = [
      "Look at adjacent [1][2], keep arr[1] untouched, keep [0](https://example.com) as normal link, and balanced [1](https://en.wikipedia.org/wiki/Python_(programming_language)).",
      "",
      "```md",
      "Sources:",
      "- [Fake In Code](https://fake.example/code)",
      "```",
      "",
      "### References:",
      "- [Mid-doc RFC](https://rfc.example/1)",
      "",
      "Conclusion paragraph stays visible.",
    ].join("\n");

    const { container } = render(
      <Markdown sources={sources} hideWebSourcesBlock={true}>
        {md}
      </Markdown>,
    );

    // Adjacent [1][2] and balanced-paren URL all render as InlineCitationBadge buttons
    expect(screen.getAllByRole("button", { name: /Source 1: Python Wiki/i })).toHaveLength(2);
    expect(screen.getByRole("button", { name: /Source 2: PEP 8/i })).toBeTruthy();
    // arr[1] stays plain text; [0](https://example.com) stays an anchor link, not a badge
    expect(container.textContent).toContain("arr[1]");
    const zeroLink = screen.getByRole("link", { name: "0" });
    expect(zeroLink.getAttribute("href")).toBe("https://example.com");
    // Mid-document References section is NOT eaten by hideWebSourcesBlock (preserved inside its own <details> block)
    expect(container.textContent).toContain("Mid-doc RFC");
    expect(container.querySelector('a[href="https://rfc.example/1"]')).toBeTruthy();
    expect(container.textContent).toContain("Conclusion paragraph stays visible.");
    // Fenced Sources: block stays inside <code> and was not turned into a citation pill
    expect(screen.queryByRole("button", { name: /Fake In Code/i })).toBeNull();
  });

  it("computes turn total tokens without double-counting cached tokens across providers (P1-6)", () => {
    // OpenAI / Gemini: input_tokens already includes cached_tokens
    expect(
      computeTurnTotalTokens({ input_tokens: 1000, cached_tokens: 800, output_tokens: 100 }, "gpt-5", "openai"),
    ).toBe(1100);
    expect(
      computeTurnTotalTokens(
        { input_tokens: 1000, cached_tokens: 800, output_tokens: 100, thinking_tokens: 200 },
        "gemini-2.5-pro",
        "gemini",
      ),
    ).toBe(1300);
    // Anthropic / Bedrock: cached_tokens and cache_write_tokens are additive
    expect(
      computeTurnTotalTokens(
        { input_tokens: 200, cached_tokens: 800, cache_write_tokens: 100, output_tokens: 100 },
        "claude-sonnet-4",
        "bedrock",
      ),
    ).toBe(1200);
  });

  it("compacts/redacts tool args and recovers from sessionStorage QuotaExceededError (P1-7)", () => {
    const safe = compactToolArgs({
      path: "kg/a.md",
      api_key: "secret-123",
      password: "pw",
      token: "tok",
      big: "X".repeat(5000),
      arr: Array.from({ length: 30 }, (_, i) => `item-${i}`),
    });
    expect(safe?.path).toBe("kg/a.md");
    expect(safe?.api_key).toBe("[redacted]");
    expect(safe?.password).toBe("[redacted]");
    expect(safe?.token).toBe("[redacted]");
    expect(String(safe?.big).length).toBeLessThan(1000);
    expect(Array.isArray(safe?.arr) && (safe?.arr as unknown[]).length).toBeLessThanOrEqual(9);

    const origSetItem = Storage.prototype.setItem;
    let calls = 0;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      calls += 1;
      if (calls === 1) {
        const err = new DOMException("Quota exceeded", "QuotaExceededError");
        throw err;
      }
      return origSetItem.call(this, k, v);
    });

    writeScopedInflightTurn("ask:test", {
      session: "s-quota",
      turnId: "turn-99",
      lastEventId: "12-0",
      prompt: "Huge prompt " + "A".repeat(4000),
      displayPrompt: "Huge prompt",
      active: null,
      priorTurnCount: 0,
      partialText: "B".repeat(5000),
      partialThinking: "C".repeat(5000),
      ops: ["read_wiki"],
      toolSteps: [{ callId: "t1", tool: "read_wiki", args: { path: "kg/a.md" }, status: "running" }],
      startedAt: Date.now(),
    });

    const recovered = readScopedInflightTurn("ask:test");
    expect(recovered?.turnId).toBe("turn-99");
    expect(recovered?.lastEventId).toBe("12-0");
    expect(recovered?.partialThinking).toBeUndefined();
    expect(recovered?.toolSteps?.[0]?.args).toBeUndefined();
    expect(recovered?.toolSteps?.[0]?.tool).toBe("read_wiki");
  });

  it("commits SSE cursor after delta processing and settles running tools on user abort (P1-8 & P2-11)", async () => {
    // 1. Cursor ordering: onDelta MUST run before onCursor for the same SSE frame
    const order: string[] = [];
    const sse = [
      `id: 1-0\ndata: ${JSON.stringify({ type: "turn-accepted" })}\n\n`,
      `id: 2-0\ndata: ${JSON.stringify({ type: "message-delta", text: "Hi" })}\n\n`,
      `id: 3-0\ndata: ${JSON.stringify({ type: "done", ok: true, reply: "Hi" })}\n\n`,
      `id: 4-0\ndata: ${JSON.stringify({ type: "turn-complete" })}\n\n`,
    ];
    await streamChatTurn(
      { prompt: "Hi", session: "s-ord", active: null },
      {
        onDelta: (t) => order.push(`delta:${t}`),
        onCursor: (id) => order.push(`cursor:${id}`),
        onTool: () => {},
        onCommit: () => {},
        onRejected: () => {},
        onModelFailure: () => {},
        onError: () => {},
        onStarting: () => {},
      },
      {
        signal: new AbortController().signal,
        fetchImpl: vi.fn(async () => makeSseResponse(sse)) as unknown as typeof fetch,
      },
    );
    expect(order.indexOf("delta:Hi")).toBeLessThan(order.indexOf("cursor:2-0"));

    // 2. useResumableChatStream abort mid-tool settles running toolSteps to "error" + sets stopped: true
    let msgs: ResumableChatMessage[] = [{ id: "a1", role: "agent", text: "", ops: [] }];
    const messagesRef = { current: msgs };
    const setMessages: React.Dispatch<React.SetStateAction<ResumableChatMessage[]>> = (updater) => {
      msgs = typeof updater === "function" ? updater(msgs) : updater;
      messagesRef.current = msgs;
    };

    const hangingFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`id: 1-0\ndata: ${JSON.stringify({ type: "turn-accepted" })}\n\n`));
          controller.enqueue(
            encoder.encode(`id: 2-0\ndata: ${JSON.stringify({ type: "thinking-delta", text: "Checking..." })}\n\n`),
          );
          controller.enqueue(
            encoder.encode(
              `id: 3-0\ndata: ${JSON.stringify({ type: "tool-call", callId: "tc_hang", tool: "read_wiki", args: { path: "kg/a.md" } })}\n\n`,
            ),
          );
          init?.signal?.addEventListener("abort", () => {
            try {
              controller.error(new DOMException("Aborted", "AbortError"));
            } catch {
              // ignore
            }
          });
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = hangingFetch as unknown as typeof fetch;
    try {
      const { result } = renderHook(() =>
        useResumableChatStream({
          setMessages,
          messagesRef,
          rejectedMessage: "Rejected",
          modelFailureFallback: "Failed",
        }),
      );

      let streamPromise!: Promise<void>;
      act(() => {
        streamPromise = result.current.runStream({
          scopeKey: "ask:abort",
          session: "s-abort",
          agentId: "a1",
          prompt: "Check file",
          displayPrompt: "Check file",
          active: null,
          priorTurnCount: 0,
        });
      });

      await waitFor(() => {
        expect(msgs[0].toolSteps?.[0]?.status).toBe("running");
      });

      act(() => {
        result.current.stopStream("ask:abort");
      });

      await act(async () => {
        await streamPromise;
      });

      const finalMsg = msgs[0];
      expect(finalMsg.stopped).toBe(true);
      expect(finalMsg.toolSteps?.[0]?.status).toBe("error");
      expect(finalMsg.toolSteps?.[0]?.summary).toContain("Stopped");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("supports Portal Escape focus-return, Tab-out close, and second-tap close on citation & meter (P1-9 & P1-10)", () => {
    const sources = sanitizeChatSources([
      { url: "https://docs.python.org/3/", title: "Python 3 Docs", snippet: "Reference" },
    ]);

    render(
      <div>
        <button type="button">Outside Target</button>
        <Markdown sources={sources}>{"See [1]."}</Markdown>
        <ContextUsageMeter
          usage={{
            input_tokens: 10_000,
            cached_tokens: 20_000,
            cache_write_tokens: 5_000,
            output_tokens: 1_000,
            context_tokens: 36_000,
          }}
          model="claude-sonnet-4"
          provider="anthropic"
        />
      </div>,
    );

    const outsideBtn = screen.getByRole("button", { name: "Outside Target" });

    // InlineCitationBadge: click opens portal in document.body, second click closes, Escape returns focus, Tab-out closes
    const citeBtn = screen.getByRole("button", { name: /Source 1: Python 3 Docs/i });
    fireEvent.click(citeBtn);
    expect(screen.getByRole("dialog", { name: "Citation 1" }).parentElement).toBe(document.body);
    // Second click closes pinned card
    fireEvent.click(citeBtn);
    expect(screen.queryByRole("dialog", { name: "Citation 1" })).toBeNull();
    // Reopen and close via Escape -> focus returns to trigger
    fireEvent.click(citeBtn);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Citation 1" })).toBeNull();
    expect(document.activeElement).toBe(citeBtn);
    // Reopen and Tab out to outside button -> closes card
    fireEvent.click(citeBtn);
    const card = screen.getByRole("dialog", { name: "Citation 1" });
    fireEvent.blur(card, { relatedTarget: outsideBtn });
    expect(screen.queryByRole("dialog", { name: "Citation 1" })).toBeNull();

    // ContextUsageMeter: portal + Cache write row + Escape focus return + Tab-out close
    const meterBtn = screen.getByRole("button", { name: /Context usage 18%/i });
    fireEvent.click(meterBtn);
    const meterDialog = screen.getByRole("dialog", { name: "Context window usage" });
    expect(meterDialog.parentElement).toBe(document.body);
    expect(meterDialog.textContent).toContain("Cache write");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Context window usage" })).toBeNull();
    expect(document.activeElement).toBe(meterBtn);

    fireEvent.click(meterBtn);
    const meterDialog2 = screen.getByRole("dialog", { name: "Context window usage" });
    fireEvent.blur(meterDialog2, { relatedTarget: outsideBtn });
    expect(screen.queryByRole("dialog", { name: "Context window usage" })).toBeNull();
  });

  it("renders ContextUsageMeter as a compact ring-only button below 10% and reveals percent text at >= 10%", () => {
    const { rerender } = render(
      <ContextUsageMeter
        usage={{ input_tokens: 3_000, output_tokens: 500, context_tokens: 3_500 }}
        model="gemini-3.1-flash-lite"
        provider="gemini"
      />,
    );

    const lowBtn = screen.getByRole("button", { name: /Context usage <1%/i });
    expect(lowBtn.textContent?.trim()).toBe("");
    fireEvent.click(lowBtn);
    expect(screen.getByRole("dialog", { name: "Context window usage" }).textContent).toContain("<1%");

    rerender(
      <ContextUsageMeter
        usage={{ input_tokens: 25_000, output_tokens: 5_000, context_tokens: 30_000 }}
        model="claude-sonnet-4"
        provider="anthropic"
      />,
    );
    const midBtn = screen.getByRole("button", { name: /Context usage 15%/i });
    expect(midBtn.textContent?.trim()).toBe("15%");
  });

  it("renders StreamingText word reveal, live caret while streaming, and domain-chip inline citations", () => {
    const sources = sanitizeChatSources([
      { url: "https://scoopdata.io/q4", title: "Scoop Data", snippet: "Pistachio up 23%." },
    ]);
    const { container, rerender } = render(
      <Markdown sources={sources} streaming={true}>
        {"Pistachio is your fastest-growing flavor [1]."}
      </Markdown>,
    );

    expect(container.querySelector('[data-streaming="true"]')).toBeTruthy();
    expect(screen.getByTestId("streaming-caret")).toBeTruthy();
    const chip = screen.getByRole("button", { name: /Source 1: Scoop Data/i });
    expect(chip.textContent).toContain("scoopdata.io");

    rerender(
      <Markdown sources={sources} streaming={false}>
        {"Pistachio is your fastest-growing flavor [1]."}
      </Markdown>,
    );
    expect(container.querySelector('[data-streaming="true"]')).toBeNull();
    expect(screen.queryByTestId("streaming-caret")).toBeNull();
  });

  it("renders real website favicons for public citation hosts and safely falls back for private hosts or load errors", () => {
    expect(sourceFaviconUrl("strandsagents.com")).toBe(
      "https://www.google.com/s2/favicons?domain=strandsagents.com&sz=32",
    );
    expect(sourceFaviconUrl("www.docs.python.org")).toBe(
      "https://www.google.com/s2/favicons?domain=docs.python.org&sz=32",
    );
    expect(sourceFaviconUrl("localhost")).toBeNull();
    expect(sourceFaviconUrl("127.0.0.1")).toBeNull();
    expect(sourceFaviconUrl("192.168.1.50")).toBeNull();
    expect(sourceFaviconUrl("wiki.internal")).toBeNull();
    expect(sourceFaviconUrl("intranet.local")).toBeNull();

    const { container } = render(
      <div>
        <SourceFavicon host="strandsagents.com" size={16} />
        <SourceFavicon host="127.0.0.1" fallbackChar="L" size={16} />
      </div>,
    );

    const imgs = container.querySelectorAll("img");
    expect(imgs).toHaveLength(1);
    const img = imgs[0] as HTMLImageElement;
    expect(img.getAttribute("src")).toBe(
      "https://www.google.com/s2/favicons?domain=strandsagents.com&sz=32",
    );
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");

    // Simulate successful favicon load
    Object.defineProperty(img, "naturalWidth", { value: 32, configurable: true });
    fireEvent.load(img);
    expect(container.querySelector('[data-favicon-state="loaded"]')).toBeTruthy();

    // Simulate image error -> removes broken img and restores monogram fallback
    fireEvent.error(img);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelector('[data-favicon-state="loaded"]')).toBeNull();
    expect(container.textContent).toContain("S");
  });
});
