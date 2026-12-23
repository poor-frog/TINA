import { describe, it, expect, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { ScrollFade, computeScrollFadeProgress, useScrollFade } from "../../ui-kit/ScrollFade";
import { AgentActivitySteps } from "../AgentActivitySteps";
import { ComposerAttachmentsStrip } from "../ComposerAttachmentsStrip";
import { ExecutionPlanCard, deriveExecutionPlan, extractMultiAgentRoster } from "../ExecutionPlanCard";
import { extractWebSearchTrail } from "../WebSearchTrail";
import { attachmentTypeMeta, formatAttachmentSize } from "../chatComposerUtils";

function ScrollFadeHarness({ resetKey = "s1" }: { resetKey?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const { progress, syncScrollFade } = useScrollFade(ref, resetKey);
  return (
    <div style={{ position: "relative" }}>
      <ScrollFade progress={progress} />
      <div
        ref={ref}
        data-testid="scroll-region"
        onScroll={syncScrollFade}
        style={{ height: 200, overflowY: "auto" }}
      >
        <div style={{ height: 800 }}>Scrollable messages</div>
      </div>
    </div>
  );
}

describe("BoardUI Chat Agent upgrades (#1 ScrollFade & #2 Web Search Trail)", () => {
  afterEach(() => {
    cleanup();
  });

  it("ramps ScrollFade layer opacities over the first 24px without setting opacity on the overlay parent", () => {
    expect(computeScrollFadeProgress(-5)).toBe(0);
    expect(computeScrollFadeProgress(0)).toBe(0);
    expect(computeScrollFadeProgress(12)).toBe(0.5);
    expect(computeScrollFadeProgress(24)).toBe(1);
    expect(computeScrollFadeProgress(120)).toBe(1);

    const { rerender } = render(<ScrollFadeHarness resetKey="s1" />);
    const overlay = screen.getByTestId("scroll-fade-overlay");
    const scroller = screen.getByTestId("scroll-region");

    // Invisible at scrollTop 0, and overlay parent itself MUST NOT carry an opacity style
    expect(overlay.getAttribute("aria-hidden")).toBe("true");
    expect(overlay.getAttribute("data-fade-active")).toBe("false");
    expect(overlay.style.opacity).toBe("");
    const layers = Array.from(overlay.children) as HTMLElement[];
    expect(layers).toHaveLength(3);
    expect(layers.every((el) => el.style.opacity === "0")).toBe(true);

    // Mid-ramp (12px -> 0.5)
    Object.defineProperty(scroller, "scrollTop", { value: 12, configurable: true, writable: true });
    fireEvent.scroll(scroller);
    expect(overlay.getAttribute("data-fade-active")).toBe("true");
    expect(overlay.style.opacity).toBe("");
    expect(layers.every((el) => el.style.opacity === "0.5")).toBe(true);

    // Full ramp (48px -> 1)
    scroller.scrollTop = 48;
    fireEvent.scroll(scroller);
    expect(layers.every((el) => el.style.opacity === "1")).toBe(true);

    // Reset on session change when scrollTop returns to 0
    scroller.scrollTop = 0;
    rerender(<ScrollFadeHarness resetKey="s2" />);
    expect(overlay.getAttribute("data-fade-active")).toBe("false");
    expect(layers.every((el) => el.style.opacity === "0")).toBe(true);
  });

  it("renders WebSearchTrail query chips and live favicon site pills under AgentActivitySteps for web tools only", () => {
    // Non-web tools produce no web search trail
    expect(
      extractWebSearchTrail([
        { callId: "1", tool: "list_tasks", args: { status: "open" }, status: "done" },
        { callId: "2", tool: "read_wiki", args: { path: "notes/roadmap.md" }, status: "done" },
      ]),
    ).toBeNull();

    // Web tools extract queries, filter unsafe URLs, deduplicate domains, and merge sources
    const { rerender } = render(
      <AgentActivitySteps
        streaming={true}
        toolSteps={[
          {
            callId: "w1",
            tool: "reach_web_search",
            args: { query: "strands agents changelog" },
            status: "done",
            summary: "Found https://strandsagents.com/changelog and javascript:alert(1)",
          },
          {
            callId: "w2",
            tool: "reach_web_read",
            args: { url: "https://docs.python.org/3/whatsnew/" },
            status: "running",
          },
          {
            callId: "w3",
            tool: "reach_github_search",
            args: { query: "strands-agents", repo: "strands-agents/sdk-python" },
            status: "done",
          },
        ]}
        sources={[
          { url: "https://strandsagents.com/changelog", title: "Changelog | Strands Agents", host: "strandsagents.com" },
          { url: "https://aws.amazon.com/bedrock/", title: "Amazon Bedrock", host: "aws.amazon.com" },
        ]}
      />,
    );

    const trail = screen.getByTestId("web-search-trail");
    expect(trail.textContent).toContain("strands agents changelog");
    expect(trail.textContent).toContain("Reading");
    expect(trail.textContent).toContain("strandsagents.com");
    expect(trail.textContent).toContain("docs.python.org");
    expect(trail.textContent).toContain("github.com");
    expect(trail.textContent).toContain("aws.amazon.com");

    const links = Array.from(trail.querySelectorAll("a"));
    expect(links.length).toBe(4);
    expect(links.every((a) => a.getAttribute("rel")?.includes("noopener"))).toBe(true);
    expect(links.some((a) => (a.getAttribute("href") || "").startsWith("javascript:"))).toBe(false);
    // Favicons rendered for public web hosts
    expect(trail.querySelectorAll("img").length).toBe(4);

    // Completed state switches label from Reading -> Reviewed and stops pulsing even if a step was aborted mid-flight
    rerender(
      <AgentActivitySteps
        streaming={false}
        toolSteps={[
          {
            callId: "w1",
            tool: "reach_web_search",
            args: { query: "strands agents changelog" },
            status: "running",
          },
          {
            callId: "w4",
            tool: "reach_github_read",
            args: { repo: "../settings" },
            status: "done",
          },
        ]}
        sources={[
          { url: "https://strandsagents.com/changelog", title: "Changelog | Strands Agents", host: "strandsagents.com" },
        ]}
      />,
    );
    const doneTrail = screen.getByTestId("web-search-trail");
    expect(doneTrail.textContent).toContain("Reviewed");
    expect(doneTrail.textContent).not.toContain("Reading");
    // Path traversal repo falls back to github.com root instead of github.com/../settings
    const ghLinks = Array.from(doneTrail.querySelectorAll("a")).map((a) => a.getAttribute("href"));
    expect(ghLinks).not.toContain("https://github.com/../settings");
    // ARIA: `role="list"` contains only `role="listitem"` direct children
    const siteList = doneTrail.querySelector('[role="list"][aria-labelledby]');
    expect(siteList).toBeTruthy();
    expect(
      Array.from(siteList?.children ?? []).every((child) => child.getAttribute("role") === "listitem"),
    ).toBe(true);
  });

  it("renders Multi-Agent specialist roster in ExecutionPlanCard for /council and auto multi-agent turns", () => {
    const roster = extractMultiAgentRoster([
      { callId: "1", tool: "agent_architect_agent", status: "done" },
      { callId: "2", tool: "agent_product_agent", status: "running" },
    ]);
    expect(roster.map((r) => `${r.label}:${r.status}`)).toEqual(["Architect:done", "Product:running"]);

    // Single-specialist non-slash turn skips ExecutionPlanCard (already covered by AgentActivitySteps + WebSearchTrail)
    const singleAgentPlan = deriveExecutionPlan({
      userPrompt: "Green SM India strategy",
      streaming: false,
      hasAnswerText: true,
      toolSteps: [{ callId: "s1", tool: "consult_web_researcher", status: "done" }],
    });
    expect(singleAgentPlan).toBeNull();

    // Auto multi-agent plan triggers when 2+ specialists collaborate without a slash command
    const autoPlan = deriveExecutionPlan({
      userPrompt: "Analyze Q4 roadmap risks across docs and web",
      streaming: true,
      toolSteps: [
        { callId: "a1", tool: "consult_wiki_researcher", status: "done" },
        { callId: "a2", tool: "consult_web_researcher", status: "running" },
      ],
    });
    expect(autoPlan?.command).toBe("Agents");
    expect(autoPlan?.title).toBe("Wiki Researcher → Web Researcher");
    expect(autoPlan?.specialists?.map((s) => s.label)).toEqual(["Wiki Researcher", "Web Researcher"]);

    render(
      <ExecutionPlanCard
        userPrompt="/council Evaluate Fargate vs Lambda"
        streaming={true}
        toolSteps={[
          { callId: "1", tool: "agent_architect_agent", status: "done" },
          { callId: "2", tool: "agent_product_agent", status: "running" },
        ]}
      />,
    );

    const rosterEl = screen.getByTestId("agent-progress-roster");
    expect(rosterEl.textContent).toContain("Architect");
    expect(rosterEl.textContent).toContain("Product");
    expect(rosterEl.textContent).toContain("Critic");
    expect(rosterEl.querySelector('[data-status="done"]')?.textContent).toContain("Architect");
    expect(rosterEl.querySelector('[data-status="running"]')?.textContent).toContain("Product");
    expect(rosterEl.querySelector('[data-status="pending"]')?.textContent).toContain("Critic");
    // Council header omits redundant liveStage pill because the specialist roster rail already highlights Product
    const planHeaderBtn = screen.getByRole("button", { name: /Council review plan/i });
    expect(planHeaderBtn.textContent).not.toContain("Product");

    // Research header also omits liveStage pill both before and after specialists arrive
    cleanup();
    render(
      <ExecutionPlanCard
        userPrompt="/research AWS Strands Agents 2026"
        streaming={true}
        toolSteps={[{ callId: "r1", tool: "consult_wiki_researcher", status: "running" }]}
      />,
    );
    const researchHeaderBtn = screen.getByRole("button", { name: /Research plan/i });
    expect(researchHeaderBtn.textContent).not.toContain("Wiki Researcher");
    expect(researchHeaderBtn.textContent).not.toContain("Search Workspace");

    // Completed collapsed card shrinks to 1-row borderless Claude summary (steps hidden until user expands),
    // and each council specialist renders ONCE (zero triple-name repetition) with clickable real summaries
    cleanup();
    render(
      <ExecutionPlanCard
        userPrompt="/council Evaluate Fargate vs Lambda"
        streaming={false}
        hasAnswerText={true}
        toolSteps={[
          { callId: "1", tool: "agent_architect_agent", status: "done", summary: "Fargate simplifies long-running workers" },
          { callId: "2", tool: "agent_product_agent", status: "done", summary: "Aligned with Q4 cost cap" },
          { callId: "3", tool: "agent_critic_agent", status: "done", summary: "Recommend Fargate with spot fallback" },
        ]}
      />,
    );
    const compactCard = screen.getByTestId("execution-plan-card");
    expect(compactCard.getAttribute("data-compact-done")).toBe("true");
    expect(screen.queryByTestId("agent-progress-roster")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Council review plan/i }));
    expect(compactCard.getAttribute("data-compact-done")).toBeNull();
    const expandedRail = screen.getByTestId("agent-progress-roster");
    const rowTexts = Array.from(expandedRail.querySelectorAll("li")).map((li) => li.textContent ?? "");
    expect(rowTexts).toHaveLength(3);
    expect(rowTexts[0]).toContain("Fargate simplifies long-running workers");
    expect((rowTexts.join(" ").match(/\bArchitect\b/g) ?? []).length).toBe(1);
    expect((rowTexts.join(" ").match(/\bProduct\b/g) ?? []).length).toBe(1);
    expect((rowTexts.join(" ").match(/\bCritic\b/g) ?? []).length).toBe(1);

    // Boilerplate "architect_agent completed" / swarm_handoff noise is stripped cleanly (no redundant nested trace)
    cleanup();
    render(
      <ExecutionPlanCard
        userPrompt="/council Monolith vs microservices"
        streaming={false}
        hasAnswerText={true}
        toolSteps={[
          { callId: "c1", tool: "agent_architect_agent", status: "done", summary: "architect_agent completed" },
          { callId: "h1", tool: "swarm_handoff", status: "done", summary: "Handed off architect_agent -> product_agent" },
          { callId: "c2", tool: "agent_product_agent", status: "done", summary: "product_agent completed" },
          { callId: "c3", tool: "agent_critic_agent", status: "done", summary: "critic_agent completed" },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Council review plan/i }));
    const cleanRail = screen.getByTestId("agent-progress-roster");
    expect(cleanRail.textContent).not.toContain("architect_agent completed");
    expect(cleanRail.textContent).not.toContain("product_agent completed");
    expect(cleanRail.textContent).not.toContain("critic_agent completed");
    expect(screen.queryByTestId("plan-nested-activity")).toBeNull();

    // Hook-order safety: transitioning from null plan (1 specialist) -> active plan (2+ consult_* specialists)
    // must not throw Rules of Hooks errors, and consult_* tools stay filtered out of nested activity.
    cleanup();
    const { rerender } = render(
      <ExecutionPlanCard
        userPrompt="Summarize Q4 goals"
        streaming={true}
        hasAnswerText={false}
        ops={["consult_wiki_researcher"]}
        toolSteps={[
          { callId: "k1", tool: "consult_wiki_researcher", status: "done", summary: "Checked roadmap wiki" },
        ]}
      />,
    );
    expect(screen.queryByTestId("execution-plan-card")).toBeNull();
    rerender(
      <ExecutionPlanCard
        userPrompt="Summarize Q4 goals"
        streaming={false}
        hasAnswerText={true}
        ops={["consult_wiki_researcher", "consult_meeting_analyst", "consult_web_researcher"]}
        toolSteps={[
          { callId: "k1", tool: "consult_wiki_researcher", status: "done", summary: "Checked roadmap wiki" },
          { callId: "k2", tool: "consult_meeting_analyst", status: "done", summary: "Reviewed sync decisions" },
          { callId: "k3", tool: "consult_web_researcher", status: "done", summary: "Verified market stats" },
        ]}
      />,
    );
    expect(screen.getByTestId("execution-plan-card")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Wiki Researcher/i }));
    expect(screen.queryByTestId("plan-nested-activity")).toBeNull();
  });

  it("renders ComposerAttachmentsStrip with file badges, sizes, SVG upload loader ring, and error states", () => {
    expect(formatAttachmentSize(512)).toBe("512 B");
    expect(formatAttachmentSize(2560)).toBe("2.5 KB");
    expect(formatAttachmentSize(1_572_864)).toBe("1.5 MB");

    const pdf = new File([new Uint8Array(2048)], "q4-spec.pdf", { type: "application/pdf" });
    const csv = new File([new Uint8Array(500)], "metrics.csv", { type: "text/csv" });
    const dotfile = new File([new Uint8Array(32)], ".env", { type: "text/plain" });
    expect(attachmentTypeMeta(pdf)).toEqual({ label: "PDF", tone: "pdf" });
    expect(attachmentTypeMeta(csv)).toEqual({ label: "CSV", tone: "sheet" });
    expect(attachmentTypeMeta(dotfile)).toEqual({ label: "FILE", tone: "doc" });

    const onRemove = vi.fn();
    const { rerender } = render(
      <ComposerAttachmentsStrip
        attachments={[
          { id: "a1", file: pdf, isImage: false, status: "ready" },
          { id: "a2", file: csv, isImage: false, status: "uploading" },
        ]}
        uploading={true}
        onRemove={onRemove}
      />,
    );

    const cards = screen.getAllByTestId("composer-attachment-card");
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain("PDF · 2.0 KB");
    expect(cards[1].textContent).toContain("Uploading…");
    expect(screen.getAllByTestId("composer-attachment-loader")).toHaveLength(1);

    // Ready attachment can be removed; uploading attachment remove button is disabled
    const removeReady = screen.getByRole("button", { name: "Remove attachment q4-spec.pdf" }) as HTMLButtonElement;
    const removeBusy = screen.getByRole("button", { name: "Remove attachment metrics.csv" }) as HTMLButtonElement;
    expect(removeReady.disabled).toBe(false);
    expect(removeBusy.disabled).toBe(true);
    fireEvent.click(removeReady);
    expect(onRemove).toHaveBeenCalledWith("a1");

    // Error state displays error label cleanly
    rerender(
      <ComposerAttachmentsStrip
        attachments={[{ id: "a1", file: pdf, isImage: false, status: "error", error: "Upload rejected" }]}
        onRemove={onRemove}
      />,
    );
    expect(screen.getByTestId("composer-attachment-card").getAttribute("data-upload-status")).toBe("error");
    expect(screen.getByText("Upload rejected")).toBeTruthy();
  });
});
