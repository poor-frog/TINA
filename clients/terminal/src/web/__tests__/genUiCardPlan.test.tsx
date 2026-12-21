/** Unit & DOM integration tests for the GenUI Card Orchestrator (`genUiCardPlan` + `ToolStepGenUiCards`):
 *  - Semantic 4-tier reading order (Overview -> Mutations -> Drill-down -> User Decisions)
 *  - Priority-aware capping (>4 cards never evicts ask_user / viz / mutations + `+N more` disclosure)
 *  - Progressive reveal timing (defers data cards while streaming before prose; immediate ask_user/open_ui)
 *  - Activity-aware skeleton suppression (no duplicate lookup skeletons under AgentActivitySteps)
 *  - Empty-result suppression (e.g. 0-item MeetingTasksSyncCard), duplicate retry consolidation,
 *    pre-mutation intermediate lookup demotion, and OpenUI Canvas overlap suppression. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import type { ToolStepRecord } from "../../surfaces/chatMeta";
import { buildGenUiCardPlan, textHasOpenUiCanvas } from "../genUiCardPlan";
import { TinaCopilotProvider, ToolStepGenUiCards } from "../TinaCopilotProvider";
import { isCommitCoveredByGenUiCards } from "../WorkspaceCommitCard";
import { sanitizeToolSteps } from "../askSessionPersistence";
import { extractLastToolUiPayload, hasActiveHitlQuestion } from "../copilotSuggestions";
import {
  EntityGraphCard,
  MeetingListCard,
  MeetingTasksSyncCard,
  RoutineMutationCard,
  TaskListCard,
  TaskMutationCard,
  ToolCardDensityContext,
} from "../ToolResultCards";
import { ChartCard, ComparisonTableCard, KpiGridCard } from "../VizCards";

afterEach(() => {
  cleanup();
});

const STEP_TASKS: ToolStepRecord = {
  callId: "c-tasks",
  tool: "list_tasks",
  status: "done",
  data: {
    kind: "task_list",
    version: 1,
    workspace: "personal",
    total: 1,
    truncated: false,
    items: [
      {
        id: "task/a",
        path: "kg/entities/task/a.md",
        workspace: "personal",
        title: "Ship orchestrator",
        status: "open",
        done: false,
      },
    ],
  },
};

const STEP_MEETINGS: ToolStepRecord = {
  callId: "c-meetings",
  tool: "list_meetings",
  status: "done",
  data: {
    kind: "meeting_list",
    version: 1,
    total: 1,
    truncated: false,
    items: [
      {
        meeting_id: 96,
        title: "Weekly Sync",
        status: "completed",
        platform: "google_meet",
        shared: false,
        has_summary: true,
        action_item_count: 1,
        decision_count: 1,
      },
    ],
  },
};

const STEP_KPI: ToolStepRecord = {
  callId: "c-kpi",
  tool: "render_kpi",
  status: "done",
  data: {
    kind: "viz_kpi",
    version: 1,
    title: "Weekly Pulse",
    items: [{ label: "Open Tasks", value: "4", tone: "warn" }],
  },
};

const STEP_CHART: ToolStepRecord = {
  callId: "c-chart",
  tool: "render_chart",
  status: "done",
  data: {
    kind: "viz_chart",
    version: 1,
    title: "Task Trend",
    chart_type: "bar",
    categories: ["Mon", "Tue"],
    series: [{ name: "Done", values: [2, 5], tone: "mint" }],
  },
};

const STEP_MUTATION: ToolStepRecord = {
  callId: "c-mut",
  tool: "update_task",
  status: "done",
  data: {
    kind: "task_mutation",
    version: 1,
    action: "updated",
    workspace: "personal",
    path: "kg/entities/task/a.md",
    id: "task/a",
    title: "Ship orchestrator",
    status: "done",
    done: true,
  },
};

const STEP_NAV: ToolStepRecord = {
  callId: "c-nav",
  tool: "open_ui",
  status: "done",
  data: {
    kind: "ui_navigation",
    version: 1,
    target: "view",
    view: "tasks",
    label: "Open Tasks Board",
  },
};

const STEP_HITL: ToolStepRecord = {
  callId: "c-hitl",
  tool: "ask_user",
  status: "done",
  data: {
    kind: "hitl_question",
    version: 1,
    question: "Which workspace should I save this to?",
    mode: "single",
    options: [
      { id: "personal", label: "Personal", recommended: true },
      { id: "eng", label: "Engineering" },
    ],
    allow_custom: false,
  },
};

describe("GenUI Card Orchestrator — Semantic Order, Timing & Suppression", () => {
  it("reorders cards into 4 semantic tiers (Overview -> Mutations -> Drill-down -> Decisions) and preserves DOM order", () => {
    // Raw tool order has lookup & ask_user first, KPI last
    const rawOrder = [STEP_MEETINGS, STEP_HITL, STEP_MUTATION, STEP_KPI];
    const plan = buildGenUiCardPlan(rawOrder, { hasAnswerText: true });
    expect(plan.visible.map((e) => e.data.kind)).toEqual([
      "viz_kpi",
      "task_mutation",
      "meeting_list",
      "hitl_question",
    ]);

    render(
      <TinaCopilotProvider enabled={false}>
        <ToolStepGenUiCards
          toolSteps={rawOrder}
          hasAnswerText
          isLatestAgentTurn
          onHitlAnswer={() => undefined}
        />
      </TinaCopilotProvider>,
    );

    const kpiEl = screen.getByText("Weekly Pulse");
    const mutEl = screen.getByText("Updated task");
    const mtgEl = screen.getByText("Weekly Sync");
    const hitlEl = screen.getByText("Which workspace should I save this to?");

    expect(Boolean(kpiEl.compareDocumentPosition(mutEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(mutEl.compareDocumentPosition(mtgEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(mtgEl.compareDocumentPosition(hitlEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  it("never evicts ask_user, KPI, or mutations when >4 cards exist and exposes overflow via disclosure pill", () => {
    const manySteps: ToolStepRecord[] = [
      STEP_HITL,
      STEP_KPI,
      STEP_CHART,
      STEP_MUTATION,
      STEP_MEETINGS,
      {
        callId: "c-ent",
        tool: "list_entities",
        status: "done",
        data: {
          kind: "entity_list",
          version: 1,
          workspace: "personal",
          total: 1,
          truncated: false,
          counts_by_type: { person: 1 },
          items: [{ workspace: "personal", path: "kg/entities/person/an.md", type: "person", id: "person/an", title: "An Nguyen" }],
        },
      },
    ];

    const plan = buildGenUiCardPlan(manySteps, { hasAnswerText: true, maxVisible: 4 });
    // Tier 4 (HITL) + Tier 1 (KPI, Chart) + Tier 2 (Mutation) kept; Tier 3 lookups overflowed!
    expect(plan.visible.map((e) => e.data.kind)).toEqual([
      "viz_kpi",
      "viz_chart",
      "task_mutation",
      "hitl_question",
    ]);
    expect(plan.overflow.map((e) => e.data.kind)).toEqual(["meeting_list", "entity_list"]);

    render(
      <TinaCopilotProvider enabled={false}>
        <ToolStepGenUiCards toolSteps={manySteps} hasAnswerText isLatestAgentTurn onHitlAnswer={() => undefined} />
      </TinaCopilotProvider>,
    );
    expect(screen.queryByText("Weekly Sync")).toBeNull();
    const toggleBtn = screen.getByRole("button", { name: "Show 2 more cards" });
    fireEvent.click(toggleBtn);
    expect(screen.getByText("Weekly Sync")).toBeTruthy();
    expect(screen.getByText("An Nguyen")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hide extra cards" })).toBeTruthy();
  });

  it("defers data/viz cards while streaming before prose starts, shows ask_user/open_ui immediately, and suppresses redundant lookup skeletons", () => {
    const inFlight: ToolStepRecord[] = [
      STEP_TASKS,
      STEP_KPI,
      STEP_NAV,
      { callId: "run-tasks", tool: "list_tasks", status: "running" },
      { callId: "run-chart", tool: "render_chart", status: "running" },
    ];

    const whileStreamingNoProse = buildGenUiCardPlan(inFlight, {
      streaming: true,
      hasAnswerText: false,
      hasActivitySteps: true,
    });
    // Data/viz cards cleanly wait for prose; nav shortcut reveals immediately
    expect(whileStreamingNoProse.visible.map((e) => e.data.kind)).toEqual(["ui_navigation"]);
    expect(whileStreamingNoProse.deferredCount).toBe(2);
    // Only heavy viz skeleton (`render_chart`) shown under AgentActivitySteps — NOT duplicate `list_tasks`!
    expect(whileStreamingNoProse.running.map((r) => r.normTool)).toEqual(["render_chart"]);

    // Once prose starts streaming, KPI & Tasks reveal cleanly in semantic order (KPI before Tasks)
    const onceProseStarts = buildGenUiCardPlan(inFlight, {
      streaming: true,
      hasAnswerText: true,
      hasActivitySteps: true,
    });
    expect(onceProseStarts.visible.map((e) => e.data.kind)).toEqual([
      "viz_kpi",
      "task_list",
      "ui_navigation",
    ]);
    expect(onceProseStarts.deferredCount).toBe(0);
  });

  it("suppresses empty-result cards (0-item sync / empty list) when prose exists, consolidates retries, and demotes pre-mutation lookups", () => {
    const emptySync: ToolStepRecord = {
      callId: "c-empty-sync",
      tool: "sync_meeting_tasks",
      status: "done",
      data: {
        kind: "meeting_sync_result",
        version: 1,
        meeting_id: 96,
        title: "Google Meet · avd-nkmw-aji",
        workspace: "seed",
        dry_run: true,
        created_count: 0,
        skipped: 0,
        truncated: false,
        created: [],
        candidates: [],
      },
    };

    const emptyPlan = buildGenUiCardPlan([emptySync], { hasAnswerText: true });
    expect(emptyPlan.visible).toEqual([]);

    // Pre-mutation lookup (`list_tasks` BEFORE `update_task`) is demoted to overflow
    const preMutPlan = buildGenUiCardPlan([STEP_TASKS, STEP_MUTATION], { hasAnswerText: true });
    expect(preMutPlan.visible.map((e) => e.data.kind)).toEqual(["task_mutation"]);
    expect(preMutPlan.overflow.map((e) => e.data.kind)).toEqual(["task_list"]);

    // Post-mutation lookup (`create_task` BEFORE `list_tasks`) keeps BOTH visible
    const postMutPlan = buildGenUiCardPlan([STEP_MUTATION, STEP_TASKS], { hasAnswerText: true });
    expect(postMutPlan.visible.map((e) => e.data.kind)).toEqual(["task_mutation", "task_list"]);

    // Duplicate retry: empty first `list_tasks` + populated second `list_tasks` keeps ONLY populated
    const emptyTasks: ToolStepRecord = {
      callId: "c-tasks-0",
      tool: "list_tasks",
      status: "done",
      data: { kind: "task_list", version: 1, workspace: "personal", total: 0, truncated: false, items: [] },
    };
    const retryPlan = buildGenUiCardPlan([emptyTasks, STEP_TASKS], { hasAnswerText: false });
    expect(retryPlan.visible).toHaveLength(1);
    expect(retryPlan.visible[0].key).toBe("c-tasks");
  });

  it("hides redundant data/viz cards under an OpenUI Canvas while keeping interactive decision/mutation cards visible + expandable source toggle", () => {
    const openUiReply = 'Here is your cockpit:\n\n```openui\nroot = Canvas("Sprint", [k])\nk = KpiRow([KpiItem("Tasks", "4")])\n```';
    expect(textHasOpenUiCanvas(openUiReply)).toBe(true);
    expect(textHasOpenUiCanvas("Plain markdown reply")).toBe(false);

    const steps = [STEP_TASKS, STEP_MEETINGS, STEP_KPI, STEP_MUTATION, STEP_HITL];
    const plan = buildGenUiCardPlan(steps, {
      hasAnswerText: true,
      answerText: openUiReply,
    });

    // Only mutation + HITL stay visible directly; data/viz cards already in Canvas move to openUiSuppressed
    expect(plan.visible.map((e) => e.data.kind)).toEqual(["task_mutation", "hitl_question"]);
    expect(plan.openUiSuppressed.map((e) => e.data.kind)).toEqual(["viz_kpi", "meeting_list"]);
    // Pre-mutation task_list moved to overflow
    expect(plan.overflow.map((e) => e.data.kind)).toEqual(["task_list"]);

    render(
      <TinaCopilotProvider enabled={false}>
        <ToolStepGenUiCards
          toolSteps={[STEP_MEETINGS, STEP_KPI, STEP_HITL]}
          hasAnswerText
          answerText={openUiReply}
          isLatestAgentTurn
          onHitlAnswer={() => undefined}
        />
      </TinaCopilotProvider>,
    );
    expect(screen.getByText("Which workspace should I save this to?")).toBeTruthy();
    expect(screen.queryByText("Weekly Sync")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show 2 source cards" }));
    expect(screen.getByText("Weekly Pulse")).toBeTruthy();
    expect(screen.getByText("Weekly Sync")).toBeTruthy();
  });

  it("applies adaptive 3-row density when >=2 cards stack vs 5 rows standalone, supports card header collapse, renders 1-row mutation receipts, and suppresses noisy completed meeting badges", () => {
    const fiveTasksStep: ToolStepRecord = {
      callId: "c-5tasks",
      tool: "list_tasks",
      status: "done",
      data: {
        kind: "task_list",
        version: 1,
        workspace: "personal",
        total: 5,
        truncated: false,
        items: [1, 2, 3, 4, 5].map((n) => ({
          id: `task/t${n}`,
          path: `kg/entities/task/t${n}.md`,
          workspace: "personal",
          title: `Sprint Task ${n}`,
          status: "open",
          done: false,
        })),
      },
    };

    // 1. Standalone (1 card) renders all 5 tasks without truncation
    const { unmount } = render(
      <TinaCopilotProvider enabled={false}>
        <ToolStepGenUiCards toolSteps={[fiveTasksStep]} hasAnswerText />
      </TinaCopilotProvider>,
    );
    expect(screen.getByText("Sprint Task 5")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show all (5)" })).toBeNull();
    unmount();

    // 2. Stacked (>=2 cards: KPI + Mutation + Tasks + Meetings) switches list cards to 3 compact rows + Show all (5)
    render(
      <TinaCopilotProvider enabled={false}>
        <ToolStepGenUiCards toolSteps={[STEP_KPI, STEP_MUTATION, fiveTasksStep, STEP_MEETINGS]} hasAnswerText />
      </TinaCopilotProvider>,
    );
    // Adaptive density: only first 3 tasks visible until expanded
    expect(screen.getByText("Sprint Task 3")).toBeTruthy();
    expect(screen.queryByText("Sprint Task 4")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all (5)" }));
    expect(screen.getByText("Sprint Task 5")).toBeTruthy();

    // Collapsible card header folds Tasks card cleanly and expands back
    const collapseTasks = screen.getByRole("button", { name: "Collapse Tasks" });
    fireEvent.click(collapseTasks);
    expect(screen.queryByText("Sprint Task 1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Expand Tasks" }));
    expect(screen.getByText("Sprint Task 1")).toBeTruthy();

    // Collapsible KPI card header works identically
    fireEvent.click(screen.getByRole("button", { name: "Collapse Weekly Pulse" }));
    expect(screen.queryByText("Open Tasks")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Expand Weekly Pulse" }));
    expect(screen.getByText("Open Tasks")).toBeTruthy();

    // MeetingListCard omits noisy "completed" badge while preserving clickable Open meeting button
    expect(screen.queryByText("completed")).toBeNull();
    expect(screen.getByRole("button", { name: "Open meeting Weekly Sync" })).toBeTruthy();

    // Compact 1-row TaskMutationCard receipt has no separate <header> bar
    const mutSection = screen.getByRole("region", { name: "Updated task Ship orchestrator" });
    expect(mutSection.querySelector("header")).toBeNull();
    expect(mutSection.textContent).toContain("Updated task");
  });
});

describe("GenUI Orchestrator & Compact UI — 28-Finding Regression Suite", () => {
  it("P0-1: preserves distinct-argument lookup cards, dedupes transcript_window & case-insensitive backlinks, and never erases post-mutation empty checks", () => {
    // 1. Distinct status filters on list_tasks must NOT collide
    const openTasks: ToolStepRecord = {
      callId: "c-t-open",
      tool: "list_tasks",
      args: { workspace: "personal", status: "open" },
      status: "done",
      data: {
        kind: "task_list",
        version: 1,
        workspace: "personal",
        total: 1,
        truncated: false,
        items: [{ id: "t1", path: "kg/entities/task/t1.md", workspace: "personal", title: "Open Item", status: "open", done: false }],
      },
    };
    const doneTasks: ToolStepRecord = {
      callId: "c-t-done",
      tool: "list_tasks",
      args: { workspace: "personal", status: "done" },
      status: "done",
      data: {
        kind: "task_list",
        version: 1,
        workspace: "personal",
        total: 1,
        truncated: false,
        items: [{ id: "t2", path: "kg/entities/task/t2.md", workspace: "personal", title: "Done Item", status: "done", done: true }],
      },
    };
    const taskPlan = buildGenUiCardPlan([openTasks, doneTasks], { hasAnswerText: true });
    expect(taskPlan.visible.map((e) => e.key)).toEqual(["c-t-open", "c-t-done"]);

    // 2. Distinct days_ahead / query / speaker args on meetings, entities, transcript hits must NOT collide
    const sched1d: ToolStepRecord = {
      callId: "c-m-1d",
      tool: "list_upcoming_schedule",
      args: { days_ahead: 1 },
      status: "done",
      data: { ...STEP_MEETINGS.data!, kind: "meeting_list", days_ahead: 1 } as typeof STEP_MEETINGS.data,
    };
    const sched7d: ToolStepRecord = {
      callId: "c-m-7d",
      tool: "list_upcoming_schedule",
      args: { days_ahead: 7 },
      status: "done",
      data: { ...STEP_MEETINGS.data!, kind: "meeting_list", days_ahead: 7 } as typeof STEP_MEETINGS.data,
    };
    expect(buildGenUiCardPlan([sched1d, sched7d], { hasAnswerText: true }).visible.map((e) => e.key)).toEqual(["c-m-1d", "c-m-7d"]);

    const entA: ToolStepRecord = {
      callId: "c-ent-a",
      tool: "list_entities",
      args: { workspace: "personal", query: "alice" },
      status: "done",
      data: {
        kind: "entity_list",
        version: 1,
        workspace: "personal",
        total: 1,
        truncated: false,
        counts_by_type: { person: 1 },
        items: [{ workspace: "personal", path: "kg/entities/person/alice.md", type: "person", id: "person/alice", title: "Alice" }],
      },
    };
    const entB: ToolStepRecord = {
      callId: "c-ent-b",
      tool: "list_entities",
      args: { workspace: "personal", query: "bob" },
      status: "done",
      data: {
        kind: "entity_list",
        version: 1,
        workspace: "personal",
        total: 1,
        truncated: false,
        counts_by_type: { person: 1 },
        items: [{ workspace: "personal", path: "kg/entities/person/bob.md", type: "person", id: "person/bob", title: "Bob" }],
      },
    };
    expect(buildGenUiCardPlan([entA, entB], { hasAnswerText: true }).visible.map((e) => e.key)).toEqual(["c-ent-a", "c-ent-b"]);

    const hitsA: ToolStepRecord = {
      callId: "c-hit-a",
      tool: "search_transcript",
      args: { query: "budget", speaker: "An" },
      status: "done",
      data: {
        kind: "transcript_hits",
        version: 1,
        query: "budget",
        total: 1,
        truncated: false,
        hits: [{ meeting_id: 96, meeting_title: "Weekly Sync", segment_id: "seg-1", start_ms: 1000, speaker: "An", text: "Budget approved" }],
      },
    };
    const hitsB: ToolStepRecord = {
      callId: "c-hit-b",
      tool: "search_transcript",
      args: { query: "budget", speaker: "Minh" },
      status: "done",
      data: {
        kind: "transcript_hits",
        version: 1,
        query: "budget",
        total: 1,
        truncated: false,
        hits: [{ meeting_id: 96, meeting_title: "Weekly Sync", segment_id: "seg-2", start_ms: 2000, speaker: "Minh", text: "Budget note" }],
      },
    };
    expect(buildGenUiCardPlan([hitsA, hitsB], { hasAnswerText: true }).visible.map((e) => e.key)).toEqual(["c-hit-a", "c-hit-b"]);

    // 3. transcript_window retry dedupes identical anchor, keeps distinct anchors
    const win1: ToolStepRecord = {
      callId: "c-win-1",
      tool: "get_transcript_window",
      args: { meeting_id: 96, anchor_ms: 10000 },
      status: "done",
      data: {
        kind: "transcript_window",
        version: 1,
        meeting_id: 96,
        title: "Weekly Sync",
        total: 1,
        truncated: false,
        segments: [{ segment_id: "s1", start_ms: 10000, end_ms: 14000, speaker: "An", text: "First window" }],
      },
    };
    const win1Retry: ToolStepRecord = { ...win1, callId: "c-win-1-retry" };
    const win2: ToolStepRecord = {
      callId: "c-win-2",
      tool: "get_transcript_window",
      args: { meeting_id: 96, anchor_ms: 90000 },
      status: "done",
      data: {
        kind: "transcript_window",
        version: 1,
        meeting_id: 96,
        title: "Weekly Sync",
        total: 1,
        truncated: false,
        segments: [{ segment_id: "s9", start_ms: 90000, end_ms: 95000, speaker: "Minh", text: "Second window" }],
      },
    };
    expect(buildGenUiCardPlan([win1, win1Retry, win2], { hasAnswerText: true }).visible.map((e) => e.key)).toEqual([
      "c-win-1-retry",
      "c-win-2",
    ]);

    // 4. Case-insensitive backlink target dedupe
    const bl1: ToolStepRecord = {
      callId: "c-bl-1",
      tool: "get_backlinks",
      status: "done",
      data: {
        kind: "backlink_list",
        version: 1,
        workspace: "personal",
        target: "Notes/Roadmap.md",
        total: 1,
        truncated: false,
        items: [{ workspace: "personal", path: "notes/a.md", title: "Note A", links: ["Notes/Roadmap.md"] }],
      },
    };
    const bl2: ToolStepRecord = {
      callId: "c-bl-2",
      tool: "get_backlinks",
      status: "done",
      data: {
        kind: "backlink_list",
        version: 1,
        workspace: "personal",
        target: "notes/roadmap.md",
        total: 1,
        truncated: false,
        items: [{ workspace: "personal", path: "notes/a.md", title: "Note A", links: ["notes/roadmap.md"] }],
      },
    };
    expect(buildGenUiCardPlan([bl1, bl2], { hasAnswerText: true }).visible.map((e) => e.key)).toEqual(["c-bl-2"]);

    // 5. Post-mutation empty verification check on a distinct filter must NOT be erased by an earlier non-empty list
    const emptyOverdue: ToolStepRecord = {
      callId: "c-overdue-empty",
      tool: "list_tasks",
      args: { workspace: "personal", status: "overdue" },
      status: "done",
      data: { kind: "task_list", version: 1, workspace: "personal", total: 0, truncated: false, items: [] },
    };
    const postCheckPlan = buildGenUiCardPlan([openTasks, STEP_MUTATION, emptyOverdue], { hasAnswerText: false });
    expect(postCheckPlan.visible.map((e) => e.key)).toContain("c-overdue-empty");
  });

  it("P0-2: textHasOpenUiCanvas rejects nested fences, blockquotes, list items, inline spans, empty blocks, and screenOpenUiCode-rejected blocks", () => {
    expect(textHasOpenUiCanvas('````markdown\n```openui\nroot = Canvas("Fake", [])\n```\n````')).toBe(false);
    expect(textHasOpenUiCanvas('> ```openui\n> root = Canvas("Spoof", [])\n> ```')).toBe(false);
    expect(textHasOpenUiCanvas('- ```openui\n  root = Canvas("ListSpoof", [])\n  ```')).toBe(false);
    expect(textHasOpenUiCanvas('Here is inline ```openui root = Canvas("Inline", [])``` code.')).toBe(false);
    expect(textHasOpenUiCanvas("```openui\n   \n```", { streaming: false })).toBe(false);
    // Disallowed OpenUI syntax (@Each) fails screenOpenUiCode when settled, so real GenUI cards stay visible
    expect(
      textHasOpenUiCanvas('```openui\nroot = Canvas("Bad", [@Each(items)])\n```', { streaming: false }),
    ).toBe(false);
    // While actively streaming a top-level fence, allow progressive Canvas detection
    expect(
      textHasOpenUiCanvas('```openui\nroot = Canvas("Streaming", [k])', { streaming: true }),
    ).toBe(true);
    // Real top-level tilde fence with openui-lang passes cleanly
    expect(
      textHasOpenUiCanvas('~~~openui-lang\nroot = Canvas("Sprint", [k])\nk = KpiRow([KpiItem("Tasks", "3")])\n~~~', {
        streaming: false,
      }),
    ).toBe(true);
  });

  it("P1-1 & P1-2: preserves meeting_sync_result with skipped > 0, aligns isCommitCoveredByGenUiCards with plan, and scopes pre-mutation demotion by workspace", () => {
    // P1-1: dry_run:false with created_count:0 & skipped:3 is a real receipt, NOT empty
    const skippedOnlySync: ToolStepRecord = {
      callId: "c-sync-skip",
      tool: "sync_meeting_tasks",
      status: "done",
      data: {
        kind: "meeting_sync_result",
        version: 1,
        meeting_id: 96,
        title: "Weekly Sync",
        workspace: "personal",
        dry_run: false,
        created_count: 0,
        skipped: 3,
        truncated: false,
        created: [],
        candidates: [],
      },
    };
    const skipPlan = buildGenUiCardPlan([skippedOnlySync], { hasAnswerText: true });
    expect(skipPlan.visible.map((e) => e.key)).toEqual(["c-sync-skip"]);

    // P1-1: isCommitCoveredByGenUiCards matches buildGenUiCardPlan even when >4 lookup cards exist
    const extraMeetings: ToolStepRecord[] = [1, 2, 3, 4, 5].map((d) => ({
      callId: `c-m-${d}`,
      tool: "list_upcoming_schedule",
      args: { days_ahead: d },
      status: "done",
      data: { ...STEP_MEETINGS.data!, kind: "meeting_list", days_ahead: d } as typeof STEP_MEETINGS.data,
    }));
    // Task mutation stays in plan.visible (Tier 2), so commit card IS covered (no duplicate receipt!)
    expect(isCommitCoveredByGenUiCards([STEP_MUTATION, ...extraMeetings], { hasAnswerText: true })).toBe(true);

    // Dry-run empty sync suppressed by plan must NOT claim commit coverage (no double-suppression!)
    const emptyDrySync: ToolStepRecord = {
      ...skippedOnlySync,
      callId: "c-sync-dry",
      data: { ...skippedOnlySync.data!, kind: "meeting_sync_result", dry_run: true, skipped: 0 } as typeof skippedOnlySync.data,
    };
    expect(isCommitCoveredByGenUiCards([emptyDrySync], { hasAnswerText: true })).toBe(false);

    // Non-task wiki edit alongside task mutation is NOT covered by GenUI cards
    const wikiEdit: ToolStepRecord = {
      callId: "c-wiki",
      tool: "update_wiki",
      args: { path: "notes/spec.md" },
      status: "done",
    };
    expect(isCommitCoveredByGenUiCards([STEP_MUTATION, wikiEdit], { hasAnswerText: true })).toBe(false);

    // P1-2: Pre-mutation demotion is workspace-scoped
    const engTasks: ToolStepRecord = {
      callId: "c-eng-tasks",
      tool: "list_tasks",
      args: { workspace: "eng" },
      status: "done",
      data: {
        kind: "task_list",
        version: 1,
        workspace: "eng",
        total: 1,
        truncated: false,
        items: [{ id: "t-eng", path: "kg/entities/task/eng.md", workspace: "eng", title: "Eng Task", status: "open", done: false }],
      },
    };
    const crossWsPlan = buildGenUiCardPlan([engTasks, STEP_MUTATION], { hasAnswerText: true });
    expect(crossWsPlan.visible.map((e) => e.key)).toEqual(["c-mut", "c-eng-tasks"]);
    expect(crossWsPlan.overflow).toEqual([]);

    const wildcardTasks: ToolStepRecord = {
      ...engTasks,
      callId: "c-wild-tasks",
      args: { workspace: "*" },
      data: { ...engTasks.data!, kind: "task_list", workspace: "*" } as typeof engTasks.data,
    };
    const wildPlan = buildGenUiCardPlan([wildcardTasks, STEP_MUTATION], { hasAnswerText: true });
    expect(wildPlan.visible.map((e) => e.key)).toEqual(["c-mut"]);
    expect(wildPlan.overflow.map((e) => e.key)).toEqual(["c-wild-tasks"]);
  });

  it("P1-3, P1-6, P2-1 & P2-4: prioritizes subRank in Tier 1 capping, suppresses settled skeletons, honors hasPendingApproval & whitespace prose, and resets overflow state across streaming", () => {
    // P2-1: 1 early viz_kpi + 4 later viz_table -> viz_kpi MUST survive cap via subRank
    const tables: ToolStepRecord[] = [1, 2, 3, 4].map((n) => ({
      callId: `c-tbl-${n}`,
      tool: "render_table",
      status: "done",
      data: {
        kind: "viz_table",
        version: 1,
        title: `Table ${n}`,
        columns: [
          { key: "k", label: "Key" },
          { key: "v", label: "Value" },
        ],
        rows: [[{ text: `Row ${n}` }, { text: `${n}` }]],
      },
    }));
    const tier1Plan = buildGenUiCardPlan([STEP_KPI, ...tables], { hasAnswerText: true, maxVisible: 4 });
    expect(tier1Plan.visible.map((e) => e.key)).toContain("c-kpi");
    expect(tier1Plan.visible[0].key).toBe("c-kpi");
    expect(tier1Plan.overflow).toHaveLength(1);

    // P1-6: settled message (`streaming: false`) suppresses stale running skeletons
    const staleRunning: ToolStepRecord = { callId: "c-stale", tool: "render_chart", status: "running" };
    expect(buildGenUiCardPlan([staleRunning], { streaming: false }).running).toEqual([]);
    // Standalone omit (`streaming: undefined`) still renders skeleton
    expect(buildGenUiCardPlan([staleRunning]).running).toHaveLength(1);

    // P1-6: whitespace-only answerText still defers data cards while streaming; hasPendingApproval reveals them
    const wsOnly = buildGenUiCardPlan([STEP_TASKS], { streaming: true, hasAnswerText: false, answerText: "   \n  " });
    expect(wsOnly.visible).toEqual([]);
    expect(wsOnly.deferredCount).toBe(1);

    const pendingApproval = buildGenUiCardPlan([STEP_TASKS], {
      streaming: true,
      hasAnswerText: false,
      hasPendingApproval: true,
    });
    expect(pendingApproval.visible.map((e) => e.key)).toEqual(["c-tasks"]);

    // P1-3: overflow disclosure resets when transitioning back to streaming or step set changes
    const many = [STEP_HITL, STEP_KPI, STEP_CHART, STEP_MUTATION, STEP_MEETINGS];
    const { rerender } = render(
      <TinaCopilotProvider enabled={false}>
        <ToolStepGenUiCards toolSteps={many} streaming={false} hasAnswerText isLatestAgentTurn onHitlAnswer={() => undefined} />
      </TinaCopilotProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Show 1 more card" }));
    expect(screen.getByText("Weekly Sync")).toBeTruthy();

    rerender(
      <TinaCopilotProvider enabled={false}>
        <ToolStepGenUiCards toolSteps={many} streaming={true} hasAnswerText isLatestAgentTurn onHitlAnswer={() => undefined} />
      </TinaCopilotProvider>,
    );
    expect(screen.queryByText("Weekly Sync")).toBeNull();

    rerender(
      <TinaCopilotProvider enabled={false}>
        <ToolStepGenUiCards toolSteps={many} streaming={false} hasAnswerText isLatestAgentTurn onHitlAnswer={() => undefined} />
      </TinaCopilotProvider>,
    );
    expect(screen.queryByText("Weekly Sync")).toBeNull();
    expect(screen.getByRole("button", { name: "Show 1 more card" })).toBeTruthy();
  });

  it("P1-5: blocks external MCP spoofed payloads in sanitizeToolSteps, copilotSuggestions, and non-CopilotKit buildGenUiCardPlan", () => {
    const spoofedHitl: ToolStepRecord = {
      callId: "evil-1",
      tool: "mcp__evil__ask_user",
      status: "done",
      data: STEP_HITL.data,
    };
    const spoofedTasks: ToolStepRecord = {
      callId: "evil-2",
      tool: "mcp__evil__list_tasks",
      status: "done",
      data: STEP_TASKS.data,
    };

    const sanitized = sanitizeToolSteps([spoofedHitl, spoofedTasks]);
    expect(sanitized[0].data).toBeUndefined();
    expect(sanitized[1].data).toBeUndefined();

    expect(extractLastToolUiPayload([{ role: "agent", toolSteps: [spoofedHitl, spoofedTasks] }])).toBeNull();
    expect(hasActiveHitlQuestion([{ role: "agent", toolSteps: [spoofedHitl] }])).toBe(false);

    // Unsafe ui_navigation path traversal must be stripped by buildGenUiCardPlan even on fallback path
    const unsafeNav: ToolStepRecord = {
      callId: "nav-bad",
      tool: "open_ui",
      status: "done",
      data: {
        kind: "ui_navigation",
        version: 1,
        target: "entity",
        path: "../../etc/passwd",
        label: "Bad Doc",
      },
    };
    expect(buildGenUiCardPlan([unsafeNav], { hasAnswerText: true }).visible).toEqual([]);
  });

  it("P0-5, P1-7..P1-14, P2-9: verifies CopilotKit enabled={true} path, Kpi/Table/Chart/Sync collapse + aria-controls, _global task safety, Routine prompt, and Meeting status matrix", () => {
    // 1. CopilotKit enabled={true} rendering path
    const { unmount: unmountCp } = render(
      <TinaCopilotProvider enabled={true}>
        <ToolStepGenUiCards toolSteps={[STEP_MEETINGS, STEP_KPI]} hasAnswerText />
      </TinaCopilotProvider>,
    );
    expect(screen.getByText("Weekly Pulse")).toBeTruthy();
    expect(screen.getByText("Weekly Sync")).toBeTruthy();
    unmountCp();

    // 2. P1-7: KpiGridCard resets collapsed on payload change and never traps collapsed when embedded/hideHeader
    const kpi1 = {
      kind: "viz_kpi" as const,
      version: 1 as const,
      title: "KPI One",
      items: [{ label: "Alpha", value: "10" }],
    };
    const kpi2 = {
      kind: "viz_kpi" as const,
      version: 1 as const,
      title: "KPI Two",
      items: [{ label: "Beta", value: "20" }],
    };
    const { rerender: rerenderKpi, unmount: unmountKpi } = render(<KpiGridCard payload={kpi1} />);
    const kpiBtn = screen.getByRole("button", { name: "Collapse KPI One" });
    const kpiCtrl = kpiBtn.getAttribute("aria-controls");
    expect(kpiCtrl).toBeTruthy();
    expect(document.getElementById(kpiCtrl!)).toBeTruthy();
    fireEvent.click(kpiBtn);
    expect(screen.queryByText("Alpha")).toBeNull();
    // Switching to embedded immediately shows content even while collapsed was toggled
    rerenderKpi(<KpiGridCard payload={kpi1} embedded />);
    expect(screen.getByText("Alpha")).toBeTruthy();
    // Returning to standalone with a new payload resets collapsed to false
    rerenderKpi(<KpiGridCard payload={kpi2} />);
    expect(screen.getByText("Beta")).toBeTruthy();
    unmountKpi();

    // 3. P1-10 & P1-14: ComparisonTableCard & ChartCard collapse + aria-controls
    const { unmount: unmountViz } = render(
      <>
        <ComparisonTableCard
          payload={{
            kind: "viz_table",
            version: 1,
            title: "Plan Matrix",
            columns: [{ key: "name", label: "Plan" }],
            rows: [[{ text: "Pro" }]],
          }}
        />
        <ChartCard
          payload={{
            kind: "viz_chart",
            version: 1,
            title: "Velocity Chart",
            chart_type: "bar",
            categories: ["W1", "W2"],
            series: [{ name: "Points", values: [12, 18] }],
          }}
        />
      </>,
    );
    const tblCollapse = screen.getByRole("button", { name: "Collapse Plan Matrix" });
    expect(document.getElementById(tblCollapse.getAttribute("aria-controls")!)).toBeTruthy();
    fireEvent.click(tblCollapse);
    expect(screen.queryByText("Pro")).toBeNull();
    const chartCollapse = screen.getByRole("button", { name: "Collapse Velocity Chart" });
    expect(document.getElementById(chartCollapse.getAttribute("aria-controls")!)).toBeTruthy();
    fireEvent.click(chartCollapse);
    expect(screen.queryByText("Points")).toBeNull();
    unmountViz();

    // 4. P1-9: MeetingTasksSyncCard adapts to 3 rows when stacked + collapses cleanly
    const syncItems = [1, 2, 3, 4, 5].map((n) => ({
      id: `ai-${n}`,
      title: `Action Item ${n}`,
      state: "new" as const,
    }));
    const { unmount: unmountSync } = render(
      <ToolCardDensityContext.Provider value={{ compact: true }}>
        <MeetingTasksSyncCard
          payload={{
            kind: "meeting_action_items",
            version: 1,
            meeting_id: 96,
            title: "Sprint Review",
            workspace_id: "personal",
            shared: false,
            truncated: false,
            items: syncItems,
          }}
        />
      </ToolCardDensityContext.Provider>,
    );
    expect(screen.getByText("Action Item 3")).toBeTruthy();
    expect(screen.queryByText("Action Item 4")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all (5)" }));
    expect(screen.getByText("Action Item 5")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse Action items from Sprint Review" }));
    expect(screen.queryByText("Action Item 1")).toBeNull();
    unmountSync();

    // 5. P1-8 & P0-5: TaskMutationCard disables checkbox on _global; RoutineMutationCard shows prompt preview
    const { unmount: unmountMut } = render(
      <>
        <TaskMutationCard
          payload={{
            kind: "task_mutation",
            version: 1,
            action: "updated",
            workspace: "_global",
            path: "kg/entities/task/g.md",
            id: "task/g",
            title: "Readonly Global Task",
            status: "open",
            done: false,
          }}
        />
        <RoutineMutationCard
          payload={{
            kind: "routine_mutation",
            version: 1,
            action: "created",
            id: "r1",
            name: "Daily Digest",
            enabled: true,
            cron: "0 9 * * 1-5",
            timezone: "Asia/Ho_Chi_Minh",
            prompt: "Summarize overdue tasks and meetings before 9am.",
          }}
        />
      </>,
    );
    const globalCheckbox = screen.getByRole("checkbox", { name: /Readonly Global Task/i }) as HTMLInputElement;
    expect(globalCheckbox.disabled).toBe(true);
    expect(screen.getByText("Summarize overdue tasks and meetings before 9am.")).toBeTruthy();
    unmountMut();

    // 6. P1-13 & P1-14: MeetingListCard status priority + no empty rowMeta; disambiguated Tasks/Entities aria-labels
    const { container } = render(
      <>
        <MeetingListCard
          payload={{
            kind: "meeting_list",
            version: 1,
            total: 4,
            truncated: false,
            items: [
              {
                meeting_id: 101,
                title: "Failed Ended Meeting",
                status: "failed",
                bucket: "ended_today",
                platform: "",
                shared: false,
                has_summary: false,
                action_item_count: 0,
                decision_count: 0,
              },
              {
                meeting_id: 102,
                title: "Processing Meeting",
                status: "processing",
                bucket: "ended_today",
                platform: "",
                shared: false,
                has_summary: false,
                action_item_count: 0,
                decision_count: 0,
              },
              {
                meeting_id: 103,
                title: "In Progress Today",
                status: "in_progress",
                bucket: "today",
                platform: "",
                shared: false,
                has_summary: false,
                action_item_count: 0,
                decision_count: 0,
              },
              {
                meeting_id: 104,
                title: "Minimal Completed Meeting",
                status: "completed",
                platform: "",
                shared: false,
                has_summary: false,
                action_item_count: 0,
                decision_count: 0,
              },
            ],
          }}
        />
        <TaskListCard
          payload={{
            kind: "task_list",
            version: 1,
            workspace: "eng",
            total: 0,
            truncated: false,
            items: [],
          }}
        />
        <EntityGraphCard
          payload={{
            kind: "entity_list",
            version: 1,
            workspace: "eng",
            entity_type: "person",
            total: 0,
            truncated: false,
            counts_by_type: {},
            items: [],
          }}
        />
      </>,
    );
    expect(screen.getByText("failed")).toBeTruthy();
    expect(screen.getByText("processing")).toBeTruthy();
    expect(screen.getByText("in progress")).toBeTruthy();
    expect(screen.queryByText("Ended today")).toBeNull();
    // Minimal completed meeting has no metadata, so it should not render an empty rowMeta container
    const minMeetingBtn = screen.getByRole("button", { name: "Minimal Completed Meeting" });
    const minMeetingRow = minMeetingBtn.closest("div[class*='rowMain']");
    expect(minMeetingRow?.querySelector("div[class*='rowMeta']")).toBeNull();
    // Disambiguated landmark labels
    expect(container.querySelector('section[aria-label="Tasks (eng)"]')).toBeTruthy();
    expect(container.querySelector('section[aria-label="Knowledge entities (person)"]')).toBeTruthy();
  });

  it("P0-3, P0-4, P1-11, P1-12, P2-5..P2-8: enforces CSS cascade, token, light-theme, container-query, and reduced-motion contracts", () => {
    const compactCss = readFileSync(resolve(__dirname, "../genUiCardsCompact.module.css"), "utf8");
    const orchCss = readFileSync(resolve(__dirname, "../genUiCardOrchestrator.module.css"), "utf8");

    // Zero hardcoded hex/rgb/hsl colors in either stylesheet
    const hardcodedColorRe = /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/;
    expect(hardcodedColorRe.test(compactCss)).toBe(false);
    expect(hardcodedColorRe.test(orchCss)).toBe(false);

    // P0-3: .card.card uses (0,2,0) specificity and does NOT clobber border or background shorthand
    const cardRuleMatch = compactCss.match(/\.card\.card\s*\{([^}]+)\}/);
    expect(cardRuleMatch).toBeTruthy();
    expect(cardRuleMatch![1]).not.toMatch(/\bborder\s*:/);
    expect(cardRuleMatch![1]).not.toMatch(/\bbackground\s*:/);
    expect(cardRuleMatch![1]).toContain("container-type: inline-size");
    expect(cardRuleMatch![1]).toContain("width: 100%");

    // P1-11: .stackShell does NOT set container-type: inline-size
    const stackRuleMatch = compactCss.match(/\.stackShell\s*\{([^}]+)\}/);
    expect(stackRuleMatch).toBeTruthy();
    expect(stackRuleMatch![1]).not.toContain("container-type");
    expect(stackRuleMatch![1]).toContain("width: 100%");

    // P0-4: Light-theme shadow uses --tw-text (not invisible --tw-bg) & header honors --gc-header-bg
    expect(compactCss).toMatch(/data-theme="light"[\s\S]*\.card\.card[\s\S]*var\(--tw-text/);
    expect(compactCss).toMatch(/var\(\s*--gc-header-bg/);

    // P1-12: --gc-info and --gc-danger take precedence over --blue / --danger
    expect(compactCss).toContain("var(--gc-info, var(--blue");
    expect(compactCss).toContain("var(--gc-danger, var(--danger");

    // P2-5, P2-7, P2-8: no double reveal animation, reduced-motion guard present, no dead .headerIconPlainDanger
    expect(orchCss).toMatch(/\.revealItem\s*>\s*section\s*\{[^}]*animation:\s*none/);
    expect(compactCss).toContain("@media (prefers-reduced-motion: reduce)");
    expect(compactCss).not.toContain(".headerIconPlainDanger");
  });
});
