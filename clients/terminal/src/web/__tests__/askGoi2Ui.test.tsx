import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Markdown } from "../../ui-kit/Markdown";
import { highlightCodeLines } from "../../ui-kit/codeHighlight";
import { ComposerModelSelector, formatShortModelLabel } from "../ComposerModelSelector";
import { WorkspaceCommitCard, extractCommittedFiles } from "../WorkspaceCommitCard";
import { MessageBranchNav } from "../MessageBranchNav";
import { CheckpointDivider } from "../CheckpointDivider";
import { ExecutionPlanCard, deriveExecutionPlan } from "../ExecutionPlanCard";
import { PromptQueueBar } from "../PromptQueueBar";
import { formatRelativeCountdown } from "../RoutineQueuePanel";
import { RoutinesView } from "../RoutinesView";
import { AskTinaView } from "../AskTinaView";
import type { ChatStreamCallbacks } from "../../surfaces/chatStream";

const mockStreamChatTurn = vi.fn();
const mockReadWorkspaceGit = vi.fn();
const mockReadWorkspaceGitDiff = vi.fn();
const mockListRoutines = vi.fn();
const mockSetRoutineEnabled = vi.fn();

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: (...args: unknown[]) => mockStreamChatTurn(...args),
}));

vi.mock("../../surfaces/sessionsApi", () => ({
  listSessions: vi.fn(async () => []),
  sessionHistory: vi.fn(async () => ({ turns: [] })),
  deleteSession: vi.fn(async () => undefined),
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: vi.fn(async () => ["kg/roadmap.md", "notes/plan.md"]),
  readActiveSet: vi.fn(async () => ({ subject: "u1", active: [] })),
  readWorkspaceGit: (...args: unknown[]) => mockReadWorkspaceGit(...args),
  readWorkspaceGitDiff: (...args: unknown[]) => mockReadWorkspaceGitDiff(...args),
  saveWorkspaceDocument: vi.fn(async () => ({ path: "notes/saved.md" })),
  uploadWorkspaceFiles: vi.fn(async () => []),
}));

vi.mock("../../surfaces/routinesApi", () => ({
  ROUTINES_CHANGED_EVENT: "tina:routines-changed",
  listRoutines: (...args: unknown[]) => mockListRoutines(...args),
  setRoutineEnabled: (...args: unknown[]) => mockSetRoutineEnabled(...args),
  deleteRoutine: vi.fn(async () => undefined),
  saveRoutine: vi.fn(async () => undefined),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mockStreamChatTurn.mockReset();
  mockReadWorkspaceGit.mockReset();
  mockReadWorkspaceGitDiff.mockReset();
  mockListRoutines.mockReset();
  mockSetRoutineEnabled.mockReset();
  window.sessionStorage.clear();
});

describe("Gói 2 — Model Selector, Commit Card, Message Branch & Checkpoint, Plan & Queue, Code Block", () => {
  it("highlights CodeBlock safely without XSS, supports Wrap, Collapse/Expand >28 lines, and Copy", async () => {
    const tokens = highlightCodeLines('const x = "hello"; // note\nreturn true;', "ts");
    expect(tokens[0].some((t) => t.kind === "keyword" && t.text === "const")).toBe(true);
    expect(tokens[0].some((t) => t.kind === "string" && t.text === '"hello"')).toBe(true);
    expect(tokens[0].some((t) => t.kind === "comment")).toBe(true);
    expect(tokens[1].some((t) => t.kind === "literal" && t.text === "true")).toBe(true);

    const longLines = Array.from({ length: 32 }, (_, i) => `const line${i + 1} = ${i + 1};`);
    longLines[0] = 'const xss = "<script>alert(1)</script>";';
    const md = ["```ts", ...longLines, "```"].join("\n");

    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { container } = render(<Markdown>{md}</Markdown>);
    const block = screen.getByTestId("markdown-code-block");
    expect(block.getAttribute("data-lang")).toBe("js");
    expect(block.textContent).toContain("32 lines");
    // XSS payload must stay literal text — zero <script> elements created
    expect(container.querySelector("script")).toBeNull();
    expect(block.textContent).toContain("<script>alert(1)</script>");

    // Collapsed initially for >28 lines
    const expandBtn = screen.getByRole("button", { name: /Show all 32 lines/i });
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expandBtn);
    expect(screen.getByRole("button", { name: /Collapse code/i })).toBeTruthy();

    // Wrap toggle
    const wrapBtn = screen.getByRole("button", { name: /Wrap long lines/i });
    expect(wrapBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(wrapBtn);
    expect(screen.getByRole("button", { name: /Disable line wrap/i }).getAttribute("aria-pressed")).toBe("true");

    // Copy button feedback
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("button", { name: "Copied code" })).toBeTruthy();
  });

  it("handles stateful multi-line highlighting, Rust lifetimes, YAML/Bash hashes, SQL literals, JSONC, and single-line Wrap", () => {
    // Multi-line block comment in JS
    const jsBlock = highlightCodeLines("/* line 1\nstill comment */\nconst MAX_RETRIES = UserRecord;", "ts");
    expect(jsBlock[0].every((t) => t.kind === "comment")).toBe(true);
    expect(jsBlock[1].every((t) => t.kind === "comment")).toBe(true);
    expect(jsBlock[2].some((t) => t.kind === "type" && t.text === "MAX_RETRIES")).toBe(false);
    expect(jsBlock[2].some((t) => t.kind === "plain" && t.text.includes("MAX_RETRIES"))).toBe(true);
    expect(jsBlock[2].some((t) => t.kind === "type" && t.text === "UserRecord")).toBe(true);

    // Python triple-quoted docstring across lines
    const pyDoc = highlightCodeLines('"""First line\nSecond line"""\nreturn None', "python");
    expect(pyDoc[0].every((t) => t.kind === "string")).toBe(true);
    expect(pyDoc[1].every((t) => t.kind === "string")).toBe(true);
    expect(pyDoc[2].some((t) => t.kind === "literal" && t.text === "None")).toBe(true);

    // Rust lifetime 'a is NOT swallowed as a string, char 'x' IS a string
    const rsTokens = highlightCodeLines("fn f<'a>(x: &'a str, c: char) -> char { 'x' }", "rust");
    expect(rsTokens[0].some((t) => t.kind === "string" && t.text.includes("str"))).toBe(false);
    expect(rsTokens[0].some((t) => t.kind === "string" && t.text === "'x'")).toBe(true);

    // YAML # inside quotes stays string; trailing # starts comment
    const yamlTokens = highlightCodeLines('title: "Fix #123" # real comment', "yaml");
    expect(yamlTokens[0].some((t) => t.kind === "string" && t.text === '"Fix #123"')).toBe(true);
    expect(yamlTokens[0].some((t) => t.kind === "comment" && t.text.includes("real comment"))).toBe(true);

    // Bash URL fragment & ${#arr[@]} are NOT comments
    const shTokens = highlightCodeLines("curl https://example.com/#hash && echo ${#arr[@]} # note", "bash");
    expect(shTokens[0].some((t) => t.kind === "comment" && t.text.includes("#hash"))).toBe(false);
    expect(shTokens[0].some((t) => t.kind === "comment" && t.text.includes("#arr"))).toBe(false);
    expect(shTokens[0].some((t) => t.kind === "comment" && t.text === "# note")).toBe(true);

    // SQL uppercase NULL / TRUE highlighted as literals
    const sqlTokens = highlightCodeLines("SELECT id FROM users WHERE deleted_at IS NULL AND active = TRUE;", "sql");
    expect(sqlTokens[0].some((t) => t.kind === "literal" && t.text === "NULL")).toBe(true);
    expect(sqlTokens[0].some((t) => t.kind === "literal" && t.text === "TRUE")).toBe(true);

    // JSONC comments
    const jsoncTokens = highlightCodeLines('// config comment\n{ "ok": true }', "jsonc");
    expect(jsoncTokens[0].every((t) => t.kind === "comment")).toBe(true);
    expect(jsoncTokens[1].some((t) => t.kind === "literal" && t.text === "true")).toBe(true);

    // Single-line code > 60 chars exposes Wrap toggle and avoids doubled newline text
    const singleLong = `curl -sS https://api.example.com/v1/workspaces/items?limit=100&offset=0`;
    render(<Markdown>{`\`\`\`bash\n${singleLong}\n\`\`\``}</Markdown>);
    expect(screen.getByRole("button", { name: /Wrap long lines/i })).toBeTruthy();
    expect(screen.getByTestId("markdown-code-block").querySelector("code")?.textContent).not.toContain("\n\n");
  });

  it("renders ComposerModelSelector, switches models via /api/user/models, dispatches sync event, and respects hidden", async () => {
    expect(formatShortModelLabel("", "amazon.nova-lite-v1:0")).toBe("Nova Lite");
    expect(formatShortModelLabel("", "us.anthropic.claude-sonnet-4-6")).toBe("Sonnet 4.6");
    expect(formatShortModelLabel("openai-api", "gpt-5")).toBe("GPT-5");
    expect(formatShortModelLabel("gemini", "gemini-3.1-flash-lite")).toBe("Gemini 3.1 Flash Lite");
    expect(formatShortModelLabel("deepseek", "deepseek-r1")).toBe("DeepSeek R1");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/user/models" && (!init?.method || init.method === "GET")) {
        return Response.json({ mode: "openai-api", model: "gpt-5", api_key_set: true });
      }
      if (url === "/api/models/catalog") {
        return Response.json({ models: [{ id: "gpt-5", name: "GPT-5" }, { id: "gpt-5-mini", name: "GPT-5 mini" }] });
      }
      if (url === "/api/user/models" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body || "{}")) as Record<string, string>;
        return Response.json({ mode: body.mode, model: body.model, api_key_set: true });
      }
      return Response.json({});
    });

    // Hidden mode renders nothing and performs zero fetches
    const { unmount } = render(<ComposerModelSelector hidden eagerLoad />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    unmount();

    const onOpenSettings = vi.fn();
    let changedEvents = 0;
    const onChanged = () => { changedEvents += 1; };
    window.addEventListener("tina-models-changed", onChanged);
    try {
      render(<ComposerModelSelector eagerLoad onOpenSettings={onOpenSettings} />);

      const trigger = await screen.findByRole("button", { name: /AI model: OpenAI gpt-5/i });
      fireEvent.click(trigger);

      const dialog = await screen.findByRole("dialog", { name: "Select AI model" });
      expect(dialog.parentElement).toBe(document.body);
      const listbox = within(dialog).getByRole("listbox", { name: "Available AI models" });
      expect(within(listbox).getByRole("option", { name: /Claude Sonnet 4\.6/i })).toBeTruthy();
      // Footer button lives inside dialog, NOT inside role="listbox" (ARIA listbox compliance)
      expect(within(listbox).queryByRole("button", { name: /Manage providers & API keys/i })).toBeNull();
      expect(within(dialog).getByRole("button", { name: /Manage providers & API keys/i })).toBeTruthy();

      // Switch to Built-in Claude Sonnet 4.6 -> sends PUT { mode: "", model: "us.anthropic.claude-sonnet-4-6" }
      fireEvent.click(within(listbox).getByRole("option", { name: /Claude Sonnet 4\.6/i }));
      await waitFor(() => expect(changedEvents).toBe(1));
      const putCall = fetchSpy.mock.calls.find(([u, i]) => u === "/api/user/models" && i?.method === "PUT");
      expect(putCall).toBeTruthy();
      const body = JSON.parse(String(putCall?.[1]?.body || "{}"));
      expect(body.mode).toBe("");
      expect(body.model).toBe("us.anthropic.claude-sonnet-4-6");
      expect("api_key" in body).toBe(false);

      // Reopen via ArrowDown -> auto-focuses an option; Escape closes and returns focus
      fireEvent.keyDown(trigger, { key: "ArrowDown" });
      expect(await screen.findByRole("dialog", { name: "Select AI model" })).toBeTruthy();
      await waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("option"));
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Select AI model" })).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // Manage providers link invokes settings navigation callback
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole("button", { name: /Manage providers & API keys/i }));
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("tina-models-changed", onChanged);
    }
  });

  it("guards ComposerModelSelector against silent direct-API key wipe when switching away from Gemini", async () => {
    const putCalls: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/user/models" && (!init?.method || init.method === "GET")) {
        return Response.json({ mode: "gemini", model: "gemini-2.5-pro", api_key_set: true });
      }
      if (url === "/api/models/catalog") {
        return Response.json({
          models: [
            { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
            { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
          ],
        });
      }
      if (url === "/api/user/models" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body || "{}")) as Record<string, unknown>;
        putCalls.push(body);
        const cleared = body.mode !== "gemini";
        return Response.json({ mode: body.mode, model: body.model, api_key_set: !cleared });
      }
      return Response.json({});
    });

    render(<ComposerModelSelector eagerLoad />);
    const trigger = await screen.findByRole("button", { name: /AI model: Gemini 2\.5 Pro/i });
    fireEvent.click(trigger);

    // Same-provider switch (Gemini Pro -> Gemini Flash) succeeds without clearing key
    fireEvent.click(await screen.findByRole("option", { name: /Gemini 2\.5 Flash/i }));
    await waitFor(() => expect(putCalls).toHaveLength(1));
    expect(putCalls[0]).toMatchObject({ mode: "gemini", model: "gemini-2.5-flash" });
    expect("api_key" in putCalls[0]).toBe(false);

    // Switching from Gemini -> Built-in Bedrock requires confirmation before PUT
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: /Claude Sonnet 4\.6/i }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("clear your saved Gemini API key");
    expect(putCalls).toHaveLength(1);

    // Cancel aborts switch without calling PUT
    fireEvent.click(within(alert).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(putCalls).toHaveLength(1);

    // Confirming proceeds with PUT
    fireEvent.click(screen.getByRole("option", { name: /Claude Sonnet 4\.6/i }));
    const confirmAlert = await screen.findByRole("alert");
    fireEvent.click(within(confirmAlert).getByRole("button", { name: "Switch & clear key" }));
    await waitFor(() => expect(putCalls).toHaveLength(2));
    expect(putCalls[1]).toMatchObject({ mode: "", model: "us.anthropic.claude-sonnet-4-6" });
    expect("api_key" in putCalls[1]).toBe(false);
  });

  it("extracts touched files in WorkspaceCommitCard, opens Knowledge doc, and lazy-loads commit diff", async () => {
    const extracted = extractCommittedFiles([
      { callId: "1", tool: "create_wiki", args: { workspace: "personal", path: "kg/launch.md" }, status: "done" },
      { callId: "2", tool: "patch_wiki", args: { workspace: "personal", path: "kg/launch.md" }, status: "done" },
      { callId: "3", tool: "delete_wiki", args: { workspace: "personal", path: "kg/old.md" }, status: "done" },
      { callId: "4", tool: "update_wiki", args: { workspace: "personal", path: "kg/fail.md" }, status: "error" },
      { callId: "5", tool: "create_wiki", args: { workspace: "personal", path: "../secret.md" }, status: "done" },
    ]);
    expect(extracted).toHaveLength(3);
    expect(extracted[0]).toMatchObject({ path: "kg/launch.md", kind: "added", openable: true });
    expect(extracted[1]).toMatchObject({ path: "kg/old.md", kind: "deleted", openable: false });
    expect(extracted[2]).toMatchObject({ path: "../secret.md", kind: "added", openable: false });

    mockReadWorkspaceGitDiff
      .mockRejectedValueOnce(new Error("boom-1"))
      .mockRejectedValueOnce(new Error("boom-2"))
      .mockResolvedValueOnce({
        sha: "abcdef123456",
        diff: "--- a/kg/launch.md\n+++ b/kg/launch.md\n@@ -1 +1,2 @@\n # Launch\n+Target: Dec 20",
      })
      .mockResolvedValueOnce({
        sha: "999999999999",
        diff: "+Fresh branch commit",
      });

    const onOpenDoc = vi.fn();
    const { rerender } = render(
      <WorkspaceCommitCard
        commit="abcdef123456"
        toolSteps={[
          { callId: "1", tool: "create_wiki", args: { workspace: "team-a", path: "kg/launch.md" }, status: "done" },
        ]}
        onOpenDoc={onOpenDoc}
      />,
    );

    expect(screen.getByTestId("workspace-commit-card").textContent).toContain("Updated 1 file");
    fireEvent.click(screen.getByRole("button", { name: /Open .* in Knowledge/i }));
    expect(onOpenDoc).toHaveBeenCalledWith("kg/launch.md", "team-a");

    // First Diff attempt fails (inferred slug + default fallback both fail) -> renders role="alert" + Retry diff
    fireEvent.click(screen.getByRole("button", { name: "Diff" }));
    const errAlert = await screen.findByRole("alert");
    expect(errAlert.textContent).toContain("Diff unavailable");
    fireEvent.click(within(errAlert).getByRole("button", { name: "Retry diff" }));

    const diffViewer = await screen.findByTestId("commit-diff-viewer");
    await waitFor(() => expect(diffViewer.textContent).toContain("+Target: Dec 20"));
    expect(mockReadWorkspaceGitDiff).toHaveBeenCalledWith({ sha: "abcdef123456", slug: "team-a" });

    // Switching commit prop resets cached diff state (no cross-branch diff leak)
    rerender(
      <WorkspaceCommitCard
        commit="999999999999"
        toolSteps={[
          { callId: "2", tool: "update_wiki", args: { workspace: "team-a", path: "kg/launch.md" }, status: "done" },
        ]}
        onOpenDoc={onOpenDoc}
      />,
    );
    expect(screen.queryByTestId("commit-diff-viewer")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Diff" }));
    const freshViewer = await screen.findByTestId("commit-diff-viewer");
    await waitFor(() => expect(freshViewer.textContent).toContain("+Fresh branch commit"));
  });

  it("supports Message Branching on Retry, Checkpoint actions, Execution Plan, and Prompt Queue in AskTinaView", async () => {
    // Pure unit checks for Plan, BranchNav, CheckpointDivider, and PromptQueueBar
    const researchPlan = deriveExecutionPlan({
      userPrompt: "/research Compare AWS S3 pricing",
      toolSteps: [{ callId: "t1", tool: "reach_web_search", status: "done" }],
      streaming: true,
    });
    expect(researchPlan?.command).toBe("/research");
    expect(researchPlan?.steps).toHaveLength(4);
    expect(researchPlan?.steps[0].status).toBe("done");
    expect(researchPlan?.steps[1].status).toBe("running");

    // Stopped plan must NOT mark aborted steps as "done"
    const stoppedPlan = deriveExecutionPlan({
      userPrompt: "/research Compare AWS S3 pricing",
      streaming: false,
      stopped: true,
    });
    expect(stoppedPlan?.steps.every((s) => s.status === "pending")).toBe(true);

    const onBranch = vi.fn();
    const onSendNow = vi.fn();
    const { unmount: unmountSub } = render(
      <div>
        <ExecutionPlanCard userPrompt="/prep Weekly sync" streaming={true} hasAnswerText={false} />
        <MessageBranchNav index={1} total={2} onChange={onBranch} />
        <CheckpointDivider commit="1234567890ab" onBranchFromHere={vi.fn()} onRequestRevert={vi.fn()} />
        <PromptQueueBar
          items={[{ id: "q1", text: "Second question", mentions: [] }]}
          busy={false}
          onSendNow={onSendNow}
          onRemove={vi.fn()}
          onMoveUp={vi.fn()}
          onClear={vi.fn()}
        />
      </div>,
    );
    const planCard = screen.getByTestId("execution-plan-card");
    expect(planCard.querySelector('[aria-current="step"]')).toBeTruthy();
    expect(planCard.textContent).toContain("(in progress)");
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(onSendNow).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Previous response version" }));
    expect(onBranch).toHaveBeenCalledWith(0);
    unmountSub();

    // End-to-end AskTinaView: Message Branching (1/2 <-> 2/2) + Commit Card + Checkpoint + Prompt Queue auto-dequeue
    let resolveTurn2!: () => void;
    mockStreamChatTurn
      .mockImplementationOnce(async (_req: unknown, cb: ChatStreamCallbacks) => {
        cb.onToolCall?.({ callId: "c1", tool: "create_wiki", args: { workspace: "personal", path: "kg/summary.md" } });
        cb.onToolResult?.({ callId: "c1", ok: true, summary: "created kg/summary.md" });
        cb.onDelta("First answer v1");
        cb.onCommit("a1b2c3d4e5f6");
        return { sawVisibleOutput: true, terminal: true, aborted: false };
      })
      .mockImplementationOnce(async (_req: unknown, cb: ChatStreamCallbacks) => {
        cb.onDelta("Regenerated answer v2");
        await new Promise<void>((resolve) => { resolveTurn2 = resolve; });
        return { sawVisibleOutput: true, terminal: true, aborted: false };
      })
      .mockImplementationOnce(async (_req: unknown, cb: ChatStreamCallbacks) => {
        cb.onDelta("Queued follow-up reply");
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
    fireEvent.change(input, { target: { value: "/research Summarize roadmap" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(await screen.findByText("First answer v1")).toBeTruthy();
    expect(screen.getByTestId("execution-plan-card")).toBeTruthy();
    expect(screen.getByTestId("workspace-commit-card")).toBeTruthy();
    expect(screen.getByTestId("checkpoint-divider")).toBeTruthy();

    // Retry creates branch 2/2 on the same agent slot and streams while user queues a follow-up!
    fireEvent.click(screen.getByRole("button", { name: "Retry response" }));
    expect(await screen.findByText("Regenerated answer v2")).toBeTruthy();

    // While busy on turn 2, type and queue a follow-up prompt
    fireEvent.change(input, { target: { value: "Follow-up task list?" } });
    fireEvent.click(screen.getByRole("button", { name: "Queue message" }));
    expect(await screen.findByTestId("prompt-queue-bar")).toBeTruthy();
    expect(screen.getByText("Follow-up task list?")).toBeTruthy();

    // Finish turn 2 -> queued follow-up automatically dispatches as turn 3!
    resolveTurn2();
    expect(await screen.findByText("Queued follow-up reply")).toBeTruthy();
    expect(mockStreamChatTurn).toHaveBeenCalledTimes(3);

    // Branch switcher shows "2 / 2" on the retried agent message (kept visible via .has-branches even though not latest)
    const branchNav = screen.getByTestId("message-branch-nav");
    expect(branchNav.closest(".tina-web-msg-actions")?.classList.contains("has-branches")).toBe(true);
    expect(branchNav.textContent).toContain("2 / 2");
    fireEvent.click(within(branchNav).getByRole("button", { name: "Previous response version" }));
    expect(screen.getByText("First answer v1")).toBeTruthy();
    expect(branchNav.textContent).toContain("1 / 2");

    // Checkpoint revert preserves existing composer draft instead of overwriting
    fireEvent.change(input, { target: { value: "Keep my note" } });
    fireEvent.click(screen.getByRole("button", { name: /Checkpoint · a1b2c3d/i }));
    fireEvent.click(screen.getByRole("button", { name: /Ask Tina to revert a1b2c3d/i }));
    expect((input as HTMLTextAreaElement).value).toContain("Keep my note");
    expect((input as HTMLTextAreaElement).value).toContain("revert the workspace changes from commit a1b2c3d");
  });

  it("does not create empty error branch shells on Retry and lets user resume paused PromptQueueBar with Send now", async () => {
    let resolveErrTurn!: () => void;
    mockStreamChatTurn
      .mockImplementationOnce(async (_req: unknown, cb: ChatStreamCallbacks) => {
        await new Promise<void>((resolve) => { resolveErrTurn = resolve; });
        cb.onError("Rate limit exceeded");
        return { sawVisibleOutput: false, terminal: true, aborted: false };
      })
      .mockImplementationOnce(async (_req: unknown, cb: ChatStreamCallbacks) => {
        cb.onDelta("Recovered answer");
        return { sawVisibleOutput: true, terminal: true, aborted: false };
      })
      .mockImplementationOnce(async (_req: unknown, cb: ChatStreamCallbacks) => {
        cb.onDelta("Queued prompt dispatched manually");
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
    fireEvent.change(input, { target: { value: "First question" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    // Queue a follow-up while first turn is running
    fireEvent.change(input, { target: { value: "Queued follow-up" } });
    fireEvent.click(screen.getByRole("button", { name: "Queue message" }));
    expect(await screen.findByTestId("prompt-queue-bar")).toBeTruthy();

    // Fail turn 1 -> queue stays paused and offers "Send now"
    resolveErrTurn();
    expect(await screen.findByText("Rate limit exceeded")).toBeTruthy();
    expect(screen.getByText(/Paused — click Send now/i)).toBeTruthy();

    // Retry the failed empty bubble -> should NOT create a bogus 1/2 branch switcher!
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Recovered answer")).toBeTruthy();
    expect(screen.queryByTestId("message-branch-nav")).toBeNull();

    // Clicking "Send now" dispatches the paused queued item
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    expect(await screen.findByText("Queued prompt dispatched manually")).toBeTruthy();
  });

  it("renders RoutineQueuePanel inside RoutinesBoard, pauses via routine.id, locks legacy routines, and avoids remounting", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    expect(formatRelativeCountdown(nowSec + 15 * 60, nowSec * 1000)).toBe("in 15m");
    expect(formatRelativeCountdown(nowSec + 26 * 3600, nowSec * 1000)).toBe("Tomorrow");

    const rows = [
      { id: "ws-team::morning-standup", routine_name: "morning-standup", name: "Morning standup", cron: "0 8 * * *", enabled: true, editable: true, expected_sha256: "sha-1", next_run: nowSec + 900, timezone: "UTC", workspace_label: "Team" },
      { id: "legacy-1", routine_name: "legacy", name: "Legacy sync", cron: "0 9 * * *", enabled: true, editable: false, next_run: nowSec + 1800, timezone: "UTC" },
      { id: "r3", name: "Digest 3", cron: "0 10 * * *", enabled: true, editable: true, next_run: nowSec + 3600, timezone: "UTC" },
      { id: "r4", name: "Digest 4", cron: "0 11 * * *", enabled: true, editable: true, next_run: nowSec + 5400, timezone: "UTC" },
      { id: "r5", name: "Digest 5", cron: "0 12 * * *", enabled: true, editable: true, next_run: nowSec + 7200, timezone: "UTC" },
      { id: "r6", name: "Digest 6", cron: "0 13 * * *", enabled: true, editable: true, next_run: nowSec + 9000, timezone: "UTC" },
      { id: "r7", name: "Digest 7", cron: "0 14 * * *", enabled: true, editable: true, next_run: nowSec + 10800, timezone: "UTC" },
      { id: "r8", name: "Paused sync", cron: "0 18 * * *", enabled: false, editable: true, timezone: "UTC" },
    ];
    mockListRoutines.mockResolvedValue(rows);
    mockSetRoutineEnabled.mockResolvedValue(undefined);

    render(<RoutinesView />);

    const board = await screen.findByRole("region", { name: "Routines" });
    const panel = await within(board).findByTestId("routine-queue-panel");
    expect(panel.textContent).toContain("7 scheduled");
    expect(panel.textContent).toContain("1 paused");
    expect(panel.textContent).toContain("+1 more scheduled in table below");

    // Chronological order & legacy routine Pause button is disabled
    const items = within(panel).getAllByRole("listitem");
    expect(items).toHaveLength(6);
    expect(items[0].textContent).toContain("Morning standup");
    expect(items[0].textContent).toContain("Next");
    const legacyPauseBtn = within(panel).getByRole("button", { name: "Pause Legacy sync" }) as HTMLButtonElement;
    expect(legacyPauseBtn.disabled).toBe(true);

    // Type into RoutinesBoard search input, then pause from queue -> RoutinesBoard must NOT remount/wipe search!
    const searchInput = screen.getByRole("searchbox", { name: "Search routines" }) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "Digest" } });
    expect(searchInput.value).toBe("Digest");

    // 1-click Pause MUST pass routine.id (NOT routine.routine_name!) + expected_sha256
    fireEvent.click(within(panel).getByRole("button", { name: "Pause Morning standup" }));
    await waitFor(() =>
      expect(mockSetRoutineEnabled).toHaveBeenCalledWith("ws-team::morning-standup", false, "sha-1"),
    );
    expect((screen.getByRole("searchbox", { name: "Search routines" }) as HTMLInputElement).value).toBe("Digest");
  });
});
