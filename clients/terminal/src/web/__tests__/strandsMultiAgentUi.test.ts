import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { NAVIGABLE_VIEWS } from "../../canvas/actions";
import {
  GENUI_ALLOWED_TOOLS,
  GENUI_TOOL_EXPECTED_KIND,
  isAllowedToolUiPayload,
  sanitizeToolUiPayload,
} from "../../surfaces/chatMeta";
import { describeAgentTool } from "../AgentActivitySteps";
import { buildFollowUpSuggestions } from "../copilotSuggestions";
import { deriveExecutionPlan } from "../ExecutionPlanCard";
import { compileSlashPrompt, filterSlashCommands } from "../lucian/LucianSlashPicker";

describe("Strands Phase 2 Multi-Agent UI polish", () => {
  it("describes all 12 Multi-Agent specialist, Graph, and Swarm activity tools cleanly", () => {
    const cases: Array<[string, string, string]> = [
      ["consult_wiki_researcher", "bookOpen", "Consulted Wiki Researcher"],
      ["consult_meeting_analyst", "video", "Consulted Meeting Analyst"],
      ["consult_web_researcher", "globeSearch", "Consulted Web Researcher"],
      ["agent_planner", "layers", "Planned research queries"],
      ["agent_internal_gatherer", "folder", "Gathered internal evidence"],
      ["agent_public_gatherer", "globeSearch", "Gathered public web sources"],
      ["agent_citation_verifier", "shield", "Verified citations & facts"],
      ["agent_note_writer", "edit", "Wrote verified research note"],
      ["agent_architect_agent", "cpu", "Architect reviewed options"],
      ["agent_product_agent", "users", "Product reviewed goals & tasks"],
      ["agent_critic_agent", "shield", "Critic synthesized council verdict"],
      ["swarm_handoff", "network", "Handed off to next specialist"],
    ];

    for (const [tool, expectedIcon, expectedDone] of cases) {
      const desc = describeAgentTool(tool);
      expect(desc.icon).toBe(expectedIcon);
      expect(desc.done).toBe(expectedDone);
      expect(desc.active.endsWith("…")).toBe(true);
    }
  });

  it("supports /council slash discovery, compilation, and Council ExecutionPlanCard progress", () => {
    expect(filterSlashCommands("council").map((c) => c.id)).toContain("council");
    expect(filterSlashCommands("hoi dong").map((c) => c.id)).toContain("council");

    expect(compileSlashPrompt("/council", { tz: "UTC" }).kind).toBe("error");
    expect(compileSlashPrompt("/council Compare Fargate vs Lambda", { tz: "UTC" })).toEqual({
      kind: "prompt",
      wirePrompt: "/council Compare Fargate vs Lambda",
      displayPrompt: "/council Compare Fargate vs Lambda",
      research: false,
    });

    const plan = deriveExecutionPlan({
      userPrompt: "/council Evaluate Strands Fargate rollout",
      streaming: true,
      toolSteps: [
        { callId: "1", tool: "agent_architect_agent", status: "done" },
        { callId: "2", tool: "agent_product_agent", status: "running" },
      ],
    });
    expect(plan).not.toBeNull();
    expect(plan?.command).toBe("/council");
    expect(plan?.title).toBe("Council review plan");
    expect(plan?.steps).toHaveLength(3);
  });

  it("supports Calendar & Routine GenUI allowlist, schedule metadata, CSS classes, open_ui routines, and VI/EN follow-ups", () => {
    expect(describeAgentTool("list_upcoming_schedule").done).toBe("Checked upcoming schedule");
    expect(describeAgentTool("list_routines").done).toBe("Checked scheduled routines");
    expect(describeAgentTool("create_routine").done).toBe("Scheduled routine");
    expect(describeAgentTool("update_routine").done).toBe("Updated routine");
    expect(describeAgentTool("delete_routine").done).toBe("Deleted routine");

    // P0-1: All 5 Stage 2C tools must be allowlisted in GENUI_ALLOWED_TOOLS & GENUI_TOOL_EXPECTED_KIND
    for (const [tool, expectedKind] of [
      ["list_upcoming_schedule", "meeting_list"],
      ["list_routines", "routine_list"],
      ["create_routine", "routine_mutation"],
      ["update_routine", "routine_mutation"],
      ["delete_routine", "routine_mutation"],
    ] as const) {
      expect(GENUI_ALLOWED_TOOLS.has(tool)).toBe(true);
      expect(GENUI_TOOL_EXPECTED_KIND[tool]).toBe(expectedKind);
    }

    // P1-1: Routine list preserves editable=false and passes isAllowedToolUiPayload
    const listPayload = sanitizeToolUiPayload({
      kind: "routine_list",
      version: 1,
      total: 2,
      truncated: false,
      items: [
        {
          id: "rt_abc123",
          name: "Daily Digest",
          cron: "0 9 * * 1-5",
          timezone: "Asia/Ho_Chi_Minh",
          enabled: true,
          editable: true,
          prompt: "Summarize tasks",
          next_run: 1_800_000_000,
        },
        {
          id: "rt_legacy",
          name: "Legacy Cron",
          cron: "0 10 * * *",
          timezone: "UTC",
          enabled: true,
          editable: false,
        },
      ],
    });
    expect(listPayload?.kind).toBe("routine_list");
    expect(isAllowedToolUiPayload("list_routines", listPayload)).toBe(true);
    expect(isAllowedToolUiPayload("mcp__tina-workspace__list_routines", listPayload)).toBe(true);
    expect(isAllowedToolUiPayload("mcp__evil__list_routines", listPayload)).toBe(false);
    if (listPayload?.kind === "routine_list") {
      expect(listPayload.items[0]?.editable).toBe(true);
      expect(listPayload.items[1]?.editable).toBe(false);
    }
    const viFollowups = buildFollowUpSuggestions({ lastPayload: listPayload ?? null, lang: "vi" });
    expect(viFollowups.map((f) => f.title)).toContain("Mở Routines");
    expect(viFollowups.some((f) => f.title.includes("lịch họp"))).toBe(true);

    const mutPayload = sanitizeToolUiPayload({
      kind: "routine_mutation",
      version: 1,
      action: "created",
      id: "rt_abc123",
      name: "Daily Digest",
      cron: "0 9 * * 1-5",
      timezone: "Asia/Ho_Chi_Minh",
      enabled: true,
    });
    expect(mutPayload?.kind).toBe("routine_mutation");
    expect(isAllowedToolUiPayload("create_routine", mutPayload)).toBe(true);
    expect(isAllowedToolUiPayload("update_routine", mutPayload)).toBe(true);
    expect(isAllowedToolUiPayload("delete_routine", mutPayload)).toBe(true);

    // P2-1: Schedule projection preserves days_ahead, bucket, local_time, auto_join, ended_today_count
    const schedPayload = sanitizeToolUiPayload({
      kind: "meeting_list",
      version: 1,
      total: 1,
      truncated: false,
      days_ahead: 7,
      timezone: "Asia/Ho_Chi_Minh",
      live_count: 0,
      today_count: 1,
      upcoming_count: 0,
      ended_today_count: 0,
      items: [
        {
          meeting_id: 102,
          title: "Sprint Planning",
          status: "scheduled",
          platform: "google_meet",
          shared: false,
          has_summary: false,
          action_item_count: 0,
          decision_count: 0,
          bucket: "today",
          local_date: "2026-12-19",
          local_time: "14:00",
          auto_join: true,
        },
      ],
    });
    expect(schedPayload?.kind).toBe("meeting_list");
    expect(isAllowedToolUiPayload("list_upcoming_schedule", schedPayload)).toBe(true);
    if (schedPayload?.kind === "meeting_list") {
      expect(schedPayload.days_ahead).toBe(7);
      expect(schedPayload.items[0]?.bucket).toBe("today");
      expect(schedPayload.items[0]?.auto_join).toBe(true);
      expect(schedPayload.items[0]?.local_time).toBe("14:00");
    }

    // P2-2: open_ui accepts view="routines"
    expect(NAVIGABLE_VIEWS).toContain("routines");
    const navPayload = sanitizeToolUiPayload({
      kind: "ui_navigation",
      version: 1,
      target: "view",
      view: "routines",
      label: "Open Routines",
    });
    expect(navPayload?.kind).toBe("ui_navigation");
    expect(isAllowedToolUiPayload("open_ui", navPayload)).toBe(true);

    // P0-5: Routine card CSS classes must exist in ToolResultCards.module.css
    const cssText = readFileSync(resolve(__dirname, "../ToolResultCards.module.css"), "utf-8");
    expect(cssText).toMatch(/\.rowTitle\b/);
    expect(cssText).toMatch(/\.rowSub\b/);
    expect(cssText).toMatch(/\.badgeSuccess\b/);
    expect(cssText).toMatch(/\.rowReadOnlyIcon\b/);
  });
});
