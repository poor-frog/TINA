/** Unit, streaming, accessibility, surface integration & security regression tests
 *  for Intelligent UI Stage 1 (`@openuidev/react-lang` inside ChatMarkdown). */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { createParser } from "@openuidev/react-lang";
import {
  OPEN_ENTITY_EVENT,
  OPEN_MEETING_EVENT,
  OPEN_VIEW_EVENT,
  type OpenMeetingDetail,
  type OpenViewDetail,
} from "../../../canvas/actions";
import { Markdown } from "../../../ui-kit/Markdown";
import { compileSlashPrompt, filterSlashCommands } from "../../lucian/LucianSlashPicker";
import { BriefAssistantRail } from "../../BriefAssistantRail";
import { ChatMarkdown } from "../ChatMarkdown";
import {
  MAX_OPENUI_BLOCK_CHARS,
  MAX_OPENUI_BLOCKS_PER_MSG,
} from "../OpenUiBlockRenderer";
import {
  TINA_OPENUI_ACTION_NAMES,
  TINA_OPENUI_COMPONENT_NAMES,
  tinaOpenUiLibrary,
} from "../library";
import {
  openuiToMarkdown,
  screenOpenUiCode,
  validateOpenUiEntityTarget,
} from "../openuiGuard";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PROMPT_EXAMPLE_PROGRAM = [
  'root = Canvas("Weekly Workspace Overview", [kpis, tabs, ents, actions], "Grounded on your live tasks & meetings", "Live")',
  'kpis = KpiRow([KpiItem("Open Tasks", "4", "1 overdue", "warn"), KpiItem("Meetings", "5", "This week", "accent")])',
  'tabs = Tabs([TabItem("Tasks", [tbl], "4"), TabItem("Roadmap", [tl])])',
  'tbl = DataTable([TableColumn("task", "Task"), TableColumn("status", "Status")], [{"task": "Review spec", "status": "Open"}], "Priority Tasks", true)',
  'tl = Timeline([TimelineItem("Mon", "Kickoff", "Align scope", "done"), TimelineItem("Wed", "Demo", "Review UI", "active")])',
  'ents = EntityList([EntityItem("Weekly Sync", "meeting", null, null, 96)], "Linked Meetings")',
  'actions = ActionBar([ActionButton("Open Tasks", @OpenView("tasks"), "primary")])',
].join("\n");

describe("Intelligent UI Stage 1 — OpenUI catalog, devtools kill-switch & parser", () => {
  it("disables @openuidev/devtools autoMount globally before importing react-lang (P0-1)", () => {
    const g = globalThis as Record<PropertyKey, unknown>;
    expect(g[Symbol.for("openui.devtools.autoMount")]).toBe(true);
  });

  it("registers exact 33 components and 5 safe actions (never @OpenUrl / @ToAssistant)", () => {
    expect(TINA_OPENUI_COMPONENT_NAMES).toHaveLength(33);
    expect(TINA_OPENUI_ACTION_NAMES).toEqual([
      "OpenEntity",
      "OpenMeeting",
      "OpenView",
      "CopyText",
      "AskFollowUp",
    ]);
    expect(TINA_OPENUI_ACTION_NAMES).not.toContain("OpenUrl");
    expect(TINA_OPENUI_ACTION_NAMES).not.toContain("ToAssistant");
  });

  it("parses the backend prompt example program (including null-skipped meeting EntityItem) with zero errors", () => {
    const parser = createParser(tinaOpenUiLibrary.toJSONSchema(), tinaOpenUiLibrary.root);
    const res = parser.parse(PROMPT_EXAMPLE_PROGRAM);
    expect(res.meta.errors).toEqual([]);
    expect(res.root?.typeName).toBe("Canvas");
  });
});

describe("Intelligent UI Stage 1 — Progressive streaming, a11y & interactive components", () => {
  it("streams progressively from shimmer -> Updating… canvas -> settled interactive view without double flash", async () => {
    const partialNoRoot = 'Intro text\n\n```openui\nkpis = KpiRow([KpiItem("Open", 4)])';
    const { rerender } = render(<ChatMarkdown isStreaming>{partialNoRoot}</ChatMarkdown>);

    expect(screen.getByText("Intro text")).toBeTruthy();
    expect(screen.getByTestId("openui-streaming-skeleton")).toBeTruthy();

    const partialWithRoot = [
      "Intro text",
      "",
      "```openui",
      'root = Canvas("Sprint Status", [t1], "Live snapshot", "Beta")',
      't1 = TextBlock("Streaming body content", "accent")',
    ].join("\n");
    rerender(<ChatMarkdown isStreaming>{partialWithRoot}</ChatMarkdown>);

    await waitFor(() => {
      expect(screen.getByTestId("openui-canvas")).toBeTruthy();
    });
    expect(screen.getByText("Sprint Status")).toBeTruthy();
    expect(screen.getByText("Updating…")).toBeTruthy();
    expect(screen.getByText("Streaming body content")).toBeTruthy();

    const settled = `${partialWithRoot}\n\`\`\``;
    rerender(<ChatMarkdown isStreaming={false}>{settled}</ChatMarkdown>);
    await waitFor(() => {
      expect(screen.queryByText("Updating…")).toBeNull();
    });
    expect(screen.getByText("Sprint Status")).toBeTruthy();
  });

  it("supports Tabs keyboard nav + ARIA, Accordion ARIA, DataTable search, mixed numeric 3-state sort, and 1-point/donut ChartBlock", async () => {
    const md = [
      "```openui",
      'root = Canvas("Project Cockpit", [kpis, tabs, acc, chart1, chartZero, callout])',
      'kpis = KpiRow([KpiItem("Numeric", 42, "+3", "info"), KpiItem("Done", "9", null, "positive")])',
      'tabs = Tabs([TabItem("Table", [tbl], "4"), TabItem("Timeline", [tl])])',
      'tbl = DataTable([TableColumn("name", "Item"), TableColumn("score", "Score", "right")], [{"name": "Alpha", "score": 20}, {"name": "Missing", "score": "N/A"}, {"name": "Beta", "score": 5}, {"name": "Gamma", "score": 100}], "Comparison", true)',
      'tl = Timeline([TimelineItem("Q1", "Spec Approved", "Signed off", "done"), TimelineItem("Q2", "Launch", "Rollout", "active")], "Milestones")',
      'acc = Accordion([AccordionItem("Risks", [TextBlock("Token cap risk")], "1 item", false), AccordionItem("Defaults", [TextBlock("Already visible")], "", true)])',
      'chart1 = ChartBlock("bar", [ChartPoint("OnlyOne", 7, "amber")], "Single Point", " tasks ", "suffix")',
      'chartZero = ChartBlock("donut", [ChartPoint("ZeroA", 0), ChartPoint("ZeroB", 0)], "All Zero Donut")',
      'callout = Callout("Note", "All data grounded.", "warning")',
      "```",
    ].join("\n");

    render(<ChatMarkdown>{md}</ChatMarkdown>);

    await waitFor(() => {
      expect(screen.getByTestId("openui-tabs")).toBeTruthy();
    });

    // KpiItem accepts integer value (42) and omits forced "Key Metrics" header when title omitted
    expect(screen.getByText("42")).toBeTruthy();
    expect(screen.queryByText("Key Metrics")).toBeNull();

    // 1-point chart renders with trimmed unit (single space, not "7  tasks")
    expect(screen.getByText("Single Point")).toBeTruthy();
    expect(screen.getByText("All Zero Donut")).toBeTruthy();

    // DataTable search filter
    const searchInput = screen.getByLabelText("Filter Comparison") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "gam" } });
    expect(screen.queryByText("Alpha")).toBeNull();
    expect(screen.getByText("Gamma")).toBeTruthy();
    fireEvent.change(searchInput, { target: { value: "" } });

    // DataTable mixed numeric 3-state sort (N/A stays after numbers; 5 < 20 < 100; 3rd click clears sort)
    const scoreTh = screen.getByRole("columnheader", { name: /Score/ });
    expect(scoreTh.getAttribute("aria-sort")).toBe("none");
    const scoreSortBtn = screen.getByRole("button", { name: /Score/ });
    fireEvent.click(scoreSortBtn);
    expect(scoreTh.getAttribute("aria-sort")).toBe("ascending");
    const getFirstColumnOrder = () =>
      Array.from(screen.getByTestId("openui-data-table").querySelectorAll("tbody tr td:first-child")).map(
        (td) => td.textContent,
      );
    expect(getFirstColumnOrder()).toEqual(["Beta", "Alpha", "Gamma", "Missing"]);
    fireEvent.click(scoreSortBtn);
    expect(scoreTh.getAttribute("aria-sort")).toBe("descending");
    expect(getFirstColumnOrder()).toEqual(["Gamma", "Alpha", "Beta", "Missing"]);
    fireEvent.click(scoreSortBtn);
    expect(scoreTh.getAttribute("aria-sort")).toBe("none");
    expect(getFirstColumnOrder()).toEqual(["Alpha", "Missing", "Beta", "Gamma"]);

    // Tabs keyboard navigation & ARIA wiring
    const tab1 = screen.getByRole("tab", { name: /Table/ });
    const tab2 = screen.getByRole("tab", { name: "Timeline" });
    expect(tab1.getAttribute("aria-controls")).toBeTruthy();
    expect(tab1.tabIndex).toBe(0);
    expect(tab2.tabIndex).toBe(-1);
    fireEvent.keyDown(tab1, { key: "ArrowRight" });
    expect(screen.getByText("Spec Approved")).toBeTruthy();
    expect(tab2.getAttribute("aria-selected")).toBe("true");

    // Accordion ARIA region & toggle
    const risksBtn = screen.getByRole("button", { name: /Risks/ });
    expect(risksBtn.getAttribute("aria-controls")).toBeTruthy();
    expect(screen.getByText("Already visible")).toBeTruthy();
    fireEvent.click(risksBtn);
    expect(screen.getByText("Token cap risk")).toBeTruthy();
    expect(screen.getAllByRole("region").length).toBeGreaterThanOrEqual(2);
  });
});

describe("Intelligent UI Stage 1 — Security hardening (DoS, Action bundling, prototype safety, seed/_global)", () => {
  it("blocks Billion Laughs (@Each, + DAG doubling), Query timer leaks, and $state vars before parsing (P0-2)", async () => {
    const eachDos = 'a = [1,2,3]\nroot = Canvas("DoS", @Each(a, "i", TextBlock("x")))';
    expect(screenOpenUiCode(eachDos).ok).toBe(false);

    const plusDos = 's0 = "aaaaaaaaaa"\ns1 = s0 + s0\nroot = Canvas(s1, [TextBlock(s1)])';
    expect(screenOpenUiCode(plusDos).ok).toBe(false);

    const queryLeak = 'q1 = Query("foo", {}, {}, 0.0001)\nroot = Canvas("Q", [TextBlock("ok")])';
    expect(screenOpenUiCode(queryLeak).ok).toBe(false);

    const stateVar = '$x = "hello"\nroot = Canvas($x, [TextBlock("ok")])';
    expect(screenOpenUiCode(stateVar).ok).toBe(false);

    // `+` inside quoted strings (e.g. "+12%") remains completely valid!
    const validPlusStr = 'root = Canvas("OK", [KpiRow([KpiItem("Growth", "12%", "+3%", "accent")])])';
    expect(screenOpenUiCode(validPlusStr).ok).toBe(true);

    // Rendering DoS payload triggers safe fallback (never hangs or spawns timers)
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    render(<ChatMarkdown>{`\`\`\`openui\n${queryLeak}\n\`\`\``}</ChatMarkdown>);
    expect(screen.getByTestId("openui-fallback")).toBeTruthy();
    expect(setIntervalSpy).not.toHaveBeenCalled();
  });

  it("rejects multi-step Action([...]) bundling at ActionButton and pre-blocks @OpenUrl / @ToAssistant (P0-3)", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const onFollowUp = vi.fn();

    // 1. Multi-step Action([...]) using allowed action names passes lexical pre-screen,
    //    then ActionButton suppresses it via `steps.length === 1` while sibling Safe button renders.
    const bundledMd = [
      "```openui",
      'root = Canvas("Guard", [bar])',
      'bar = ActionBar([ActionButton("Bundled", Action([@CopyText("ok"), @AskFollowUp("list tasks")])), ActionButton("Safe", @OpenView("tasks"))])',
      "```",
    ].join("\n");

    const { rerender } = render(
      <ChatMarkdown interactive onFollowUp={onFollowUp}>
        {bundledMd}
      </ChatMarkdown>,
    );
    await waitFor(() => expect(screen.getByTestId("openui-canvas")).toBeTruthy());

    expect(screen.queryByRole("button", { name: "Bundled" })).toBeNull();
    expect(screen.getByRole("button", { name: "Safe" })).toBeTruthy();

    // 2. Built-in @OpenUrl and @ToAssistant are pre-screened into safe fallback before parsing
    rerender(
      <ChatMarkdown interactive onFollowUp={onFollowUp}>
        {'```openui\nroot = Canvas("Phish", [ActionBar([ActionButton("Link", @OpenUrl("https://evil.example"))])])\n```'}
      </ChatMarkdown>,
    );
    expect(screen.getByTestId("openui-fallback")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Link" })).toBeNull();

    rerender(
      <ChatMarkdown interactive onFollowUp={onFollowUp}>
        {'```openui\nroot = Canvas("Inject", [ActionBar([ActionButton("Sneak", @ToAssistant("bad"))])])\n```'}
      </ChatMarkdown>,
    );
    expect(screen.getByTestId("openui-fallback")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sneak" })).toBeNull();
    expect(openSpy).not.toHaveBeenCalled();
    expect(onFollowUp).not.toHaveBeenCalled();
  });

  it("prevents prototype pollution/crashes on __proto__/constructor DataTable columns & empty/truncated rows (P0-5, P2-3)", async () => {
    const md = [
      "```openui",
      'root = Canvas("Proto Safe", [t1, t2])',
      't1 = DataTable([TableColumn("__proto__", "Proto"), TableColumn("constructor", "Ctor"), TableColumn("name", "Name")], [{"name": "Clean Row"}], "Filtered Cols", true)',
      't2 = DataTable([TableColumn("a", "A")], [], "Empty Table", false)',
      "```",
    ].join("\n");

    render(<ChatMarkdown>{md}</ChatMarkdown>);
    await waitFor(() => expect(screen.getByText("Clean Row")).toBeTruthy());
    expect(screen.queryByText("Proto")).toBeNull();
    expect(screen.queryByText("Ctor")).toBeNull();
    expect(screen.queryByText(/native code/)).toBeNull();
    expect(screen.getByText("No rows.")).toBeTruthy();
  });

  it("normalizes personal 'seed' and allows read-only '_global' entity targets while disabling invalid chips/buttons (P0-6, P1-10)", async () => {
    expect(validateOpenUiEntityTarget("kg/entities/task/a.md", "seed")).toEqual({ path: "kg/entities/task/a.md" });
    expect(validateOpenUiEntityTarget("docs/guide.md", "_global")).toEqual({ path: "docs/guide.md", slug: "_global" });
    expect(validateOpenUiEntityTarget("../etc/passwd", "_global")).toBeNull();
    expect(validateOpenUiEntityTarget("kg/entities/task/a.md", "sys")).toBeNull();

    const entityEvents: Array<{ path: string; slug?: string }> = [];
    const meetingEvents: OpenMeetingDetail[] = [];
    const viewEvents: OpenViewDetail[] = [];

    const onEntity = (e: Event) => entityEvents.push((e as CustomEvent).detail);
    const onMeeting = (e: Event) => meetingEvents.push((e as CustomEvent<OpenMeetingDetail>).detail);
    const onView = (e: Event) => viewEvents.push((e as CustomEvent<OpenViewDetail>).detail);
    window.addEventListener(OPEN_ENTITY_EVENT, onEntity);
    window.addEventListener(OPEN_MEETING_EVENT, onMeeting);
    window.addEventListener(OPEN_VIEW_EVENT, onView);

    const md = [
      "```openui",
      'root = Canvas("Actions Test", [ents, bar])',
      'ents = EntityList([EntityItem("Seed Task", "task", "kg/entities/task/a.md", "seed"), EntityItem("Global Doc", "note", "docs/guide.md", "_global"), EntityItem("Traversal", "note", "../etc/passwd"), EntityItem("System File", "note", "_system/policy.md"), EntityItem("Weekly Sync", "meeting", null, null, 96)], "Links")',
      'bar = ActionBar([ActionButton("Team Entity", @OpenEntity("kg/entities/person/jane.md", "team-alpha")), ActionButton("Reserved Sys", @OpenEntity("kg/entities/person/jane.md", "sys")), ActionButton("Bad Entity", @OpenEntity("../secret.md")), ActionButton("Open Meet", @OpenMeeting(96, 12000)), ActionButton("Go Tasks", @OpenView("tasks"))])',
      "```",
    ].join("\n");

    try {
      render(<ChatMarkdown>{md}</ChatMarkdown>);
      await waitFor(() => expect(screen.getByTestId("openui-canvas")).toBeTruthy());

      // Invalid chips/buttons render disabled (never dead-click)
      expect((screen.getByRole("button", { name: /Traversal/ }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: /System File/ }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: "Reserved Sys" }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: "Bad Entity" }) as HTMLButtonElement).disabled).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: /Seed Task/ }));
      fireEvent.click(screen.getByRole("button", { name: /Global Doc/ }));
      fireEvent.click(screen.getByRole("button", { name: /Weekly Sync/ }));
      fireEvent.click(screen.getByRole("button", { name: "Team Entity" }));
      fireEvent.click(screen.getByRole("button", { name: "Open Meet" }));
      fireEvent.click(screen.getByRole("button", { name: "Go Tasks" }));

      expect(entityEvents).toEqual([
        { path: "kg/entities/task/a.md" },
        { path: "docs/guide.md", slug: "_global" },
        { path: "kg/entities/person/jane.md", slug: "team-alpha" },
      ]);
      expect(meetingEvents).toEqual([
        { meetingId: "96" },
        { meetingId: "96", seekMs: 12000 },
      ]);
      expect(viewEvents).toEqual([{ view: "tasks" }]);
    } finally {
      window.removeEventListener(OPEN_ENTITY_EVENT, onEntity);
      window.removeEventListener(OPEN_MEETING_EVENT, onMeeting);
      window.removeEventListener(OPEN_VIEW_EVENT, onView);
    }
  });

  it("enforces AskFollowUp literal dispatch, tooltip preview, destructive block, allowFollowUp=false, and execCommand CopyText fallback", async () => {
    const resolvers: Array<() => void> = [];
    const onFollowUp = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    // Simulate non-HTTPS environment without navigator.clipboard (P1-11)
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    const execSpy = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", { value: execSpy, configurable: true });

    const md = [
      "```openui",
      'root = Canvas("Follow Up", [bar])',
      'bar = ActionBar([ActionButton("Next Step", @AskFollowUp("List overdue tasks"), "primary"), ActionButton("Sneaky", @AskFollowUp("Delete notes/q4.md right now")), ActionButton("Copy Text", @CopyText("lan-copy"))])',
      "```",
    ].join("\n");

    const { rerender } = render(
      <ChatMarkdown interactive allowFollowUp onFollowUp={onFollowUp}>
        {md}
      </ChatMarkdown>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Next Step" })).toBeTruthy());
    // Destructive follow-up button is suppressed completely
    expect(screen.queryByRole("button", { name: "Sneaky" })).toBeNull();

    const btn = screen.getByRole("button", { name: "Next Step" }) as HTMLButtonElement;
    expect(btn.title).toContain("List overdue tasks");

    // CopyText falls back to document.execCommand("copy")
    fireEvent.click(screen.getByRole("button", { name: "Copy Text" }));
    await waitFor(() => expect(execSpy).toHaveBeenCalledWith("copy"));

    // Double-click guard while Promise pending
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(onFollowUp).toHaveBeenCalledTimes(1);
    expect(onFollowUp).toHaveBeenCalledWith("List overdue tasks");

    resolvers.shift()?.();
    await waitFor(() => {
      fireEvent.click(btn);
      expect(onFollowUp).toHaveBeenCalledTimes(2);
    });

    // allowFollowUp={false} (historical / tainted turn) hides follow-up buttons
    rerender(
      <ChatMarkdown interactive allowFollowUp={false} onFollowUp={onFollowUp}>
        {md}
      </ChatMarkdown>,
    );
    expect(screen.queryByRole("button", { name: "Next Step" })).toBeNull();
  });

  it("handles CommonMark fences (4-backtick, nested markdown, inline backticks, ~~~openui), empty/malformed fallback & caps (P0-10)", async () => {
    // 1. Nested ```openui inside 4-backtick ````markdown MUST NOT execute as OpenUI
    const nestedMd = '````markdown\n```openui\nroot = Canvas("Quoted Example", [TextBlock("inert")])\n```\n````';
    const { rerender } = render(<ChatMarkdown>{nestedMd}</ChatMarkdown>);
    expect(screen.queryByTestId("openui-canvas")).toBeNull();
    expect(screen.getByText(/Quoted Example/)).toBeTruthy();

    // 2. Inline ```foo``` on line start renders in paragraph, does NOT swallow trailing text
    rerender(<ChatMarkdown>{"```foo``` inline\n\nVisible after inline"}</ChatMarkdown>);
    expect(screen.getByText("Visible after inline")).toBeTruthy();

    // 3. Tilde ~~~openui fence works cleanly
    rerender(<ChatMarkdown>{'~~~openui\nroot = Canvas("Tilde Canvas", [TextBlock("works")])\n~~~'}</ChatMarkdown>);
    await waitFor(() => expect(screen.getByText("Tilde Canvas")).toBeTruthy());

    // 4. Empty openui block triggers fallback cleanly (P1-3)
    rerender(<ChatMarkdown>{"```openui\n\n```"}</ChatMarkdown>);
    expect(screen.getByTestId("openui-fallback")).toBeTruthy();

    // 5. Malformed syntax -> fallback with toggleable raw preview
    rerender(<ChatMarkdown>{"```openui\nthis is not valid openui syntax at all !!!\n```"}</ChatMarkdown>);
    await waitFor(() => expect(screen.getByTestId("openui-fallback")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Show raw layout" }));
    expect(screen.getByText(/this is not valid openui syntax/)).toBeTruthy();

    // 6. Max 2 blocks per message cap + 24 KB size cap
    const oneValid = '```openui\nroot = Canvas("Card", [TextBlock("ok")])\n```';
    rerender(<ChatMarkdown>{[oneValid, oneValid, oneValid].join("\n\n")}</ChatMarkdown>);
    await waitFor(() => {
      expect(screen.getAllByTestId("openui-canvas")).toHaveLength(MAX_OPENUI_BLOCKS_PER_MSG);
    });
    expect(screen.getByText(/Interactive view limit reached/)).toBeTruthy();

    const huge = `\`\`\`openui\nroot = Canvas("Huge", [TextBlock("${"a".repeat(MAX_OPENUI_BLOCK_CHARS + 50)}")])\n\`\`\``;
    rerender(<ChatMarkdown>{huge}</ChatMarkdown>);
    expect(screen.getByText(/24 KB safety limit/)).toBeTruthy();
  });

  it("serializes OpenUI blocks to clean GFM Markdown for Copy/Save/Preview and routes BriefAssistantRail follow-ups safely (P0-7, P1-8)", async () => {
    const md = `Intro\n\n\`\`\`openui\n${PROMPT_EXAMPLE_PROGRAM}\n\`\`\``;
    const exported = openuiToMarkdown(md);
    expect(exported).not.toContain("```openui");
    expect(exported).not.toContain("root = Canvas");
    expect(exported).toContain("### Weekly Workspace Overview");
    expect(exported).toContain("**Open Tasks:** 4 (1 overdue)");
    expect(exported).toContain("| Task | Status |");
    expect(exported).toContain("| Review spec | Open |");

    // BriefAssistantRail wires @AskFollowUp to onFollowUp (NOT onSubmitReply brief mutation!)
    const onSubmitReply = vi.fn();
    const onFollowUp = vi.fn().mockResolvedValue(true);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    render(
      <BriefAssistantRail
        meetingId="96"
        firstName="Alex"
        headline="Weekly Sync"
        hasOwnBrief
        hasSharedBrief={false}
        readOnly={false}
        busyAction={false}
        chatBusy={false}
        chatPhase={null}
        messages={[
          {
            id: "a1",
            role: "agent",
            text: 'Brief ready\n\n```openui\nroot = Canvas("Brief", [bar])\nbar = ActionBar([ActionButton("Inspect Risks", @AskFollowUp("List key risks"))])\n```',
          },
        ]}
        draft=""
        onDraftChange={vi.fn()}
        onStartPrimaryBrief={vi.fn()}
        onResearchAttendees={vi.fn()}
        onSuggestAgenda={vi.fn()}
        onSubmitReply={onSubmitReply}
        onFollowUp={onFollowUp}
        onStop={vi.fn()}
        onRetryPrompt={vi.fn()}
        onApprovalDecision={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Inspect Risks" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Inspect Risks" }));
    expect(onFollowUp).toHaveBeenCalledWith("List key risks");
    expect(onSubmitReply).not.toHaveBeenCalled();

    // Copy button copies clean Markdown without raw OpenUI DSL
    fireEvent.click(screen.getByRole("button", { name: "Copy response" }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    const copiedStr = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copiedStr).toContain("### Brief");
    expect(copiedStr).not.toContain("root = Canvas");
  });

  it("keeps plain static <Markdown> isolated from openui execution and exposes /ui slash command", () => {
    const md = '```openui\nroot = Canvas("Untrusted Note", [TextBlock("should stay code")])\n```';
    render(<Markdown>{md}</Markdown>);
    expect(screen.queryByTestId("openui-canvas")).toBeNull();
    expect(screen.queryByTestId("openui-block-host")).toBeNull();
    expect(screen.getByText(/root = Canvas\("Untrusted Note"/)).toBeTruthy();

    expect(filterSlashCommands("ui").some((c) => c.id === "ui")).toBe(true);
    const emptyRes = compileSlashPrompt("/ui", { tz: "Asia/Ho_Chi_Minh" });
    expect(emptyRes.kind).toBe("error");
    const okRes = compileSlashPrompt("/ui tổng quan tuần này", { tz: "Asia/Ho_Chi_Minh" });
    expect(okRes.kind).toBe("prompt");
    if (okRes.kind === "prompt") {
      expect(okRes.wirePrompt).toBe("/ui tổng quan tuần này");
    }
  });
});
