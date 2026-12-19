import { describe, expect, it } from "vitest";
import { describeAgentTool } from "../AgentActivitySteps";
import { deriveExecutionPlan } from "../ExecutionPlanCard";
import { compileSlashPrompt, filterSlashCommands } from "../lucian/LucianSlashPicker";

describe("Strands Phase 2 Multi-Agent UI polish", () => {
  it("describes all 12 Multi-Agent specialist, Graph, and Swarm activity tools cleanly", () => {
    const cases: Array<[string, string, string]> = [
      ["consult_wiki_researcher", "bookOpen", "Consulted Wiki Researcher"],
      ["consult_meeting_analyst", "video", "Consulted Meeting Analyst"],
      ["consult_web_researcher", "globe", "Consulted Web Researcher"],
      ["agent_planner", "layers", "Planned research queries"],
      ["agent_internal_gatherer", "folder", "Gathered internal evidence"],
      ["agent_public_gatherer", "globe", "Gathered public web sources"],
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
});
