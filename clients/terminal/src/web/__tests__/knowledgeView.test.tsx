import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import { KnowledgeView } from "../KnowledgeView";
import { LucianGlidingTooltipGroup } from "../lucian/LucianGlidingTooltip";
import { LucianScrollToc } from "../lucian/LucianScrollToc";
import {
  buildNewPageTemplate,
  categorizePath,
  ensureEntityFrontmatterForPath,
  formatYamlScalar,
  friendlyPageTitle,
  parseDocumentClean,
  slugifyTitle,
  stripUploadHash,
  updateCleanDocumentBody,
  updateCleanDocumentTitle,
  visibleHumanMetadata,
} from "../knowledgeFriendly";
import { describeAgentTool, extractToolArgPreview, normalizeAgentToolName } from "../AgentActivitySteps";
import { deriveExecutionPlan } from "../ExecutionPlanCard";
import { extractCommittedFiles } from "../WorkspaceCommitCard";
import {
  buildConstellationGraph,
  computeFitCamera,
  createInitialSimulation,
  hitTestSimNode,
  prewarmSimulation,
} from "../constellationGraph";
import type { ChatStreamCallbacks } from "../../surfaces/chatStream";

const mockStreamChatTurn = vi.fn();

vi.mock("../../ui-kit/MdxDoc", () => ({
  MdxDoc: ({ children }: { children: string }) => <div data-testid="mdx-doc">{children}</div>,
}));

vi.mock("../../surfaces/MeetingKnowledge", () => ({
  MeetingWikiSourceStatus: () => null,
}));

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: (...args: unknown[]) => mockStreamChatTurn(...args),
}));

function mockFetchRoutes(onSaveDocument?: (payload: Record<string, unknown>) => void) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || "GET").toUpperCase();
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

    if (url.includes("/api/workspace/document") && (method === "PUT" || method === "POST")) {
      const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      onSaveDocument?.(payload);
      return json({ path: payload.path, sha256: "f".repeat(64), commit: "1234567890" });
    }
    if (url.includes("/api/workspace/attached")) {
      return json({ active: "seed", slots: { seed: { repo: null, ref: null, name: "Personal" } } });
    }
    if (url.includes("/api/workspace/active")) {
      return json({
        subject: "42",
        active: [{ slug: "seed", repo: null, ref: null, role: "private", path: "/workspaces/42", write: true, primary: true, name: "Personal" }],
      });
    }
    if (url.includes("/api/workspace/shared")) {
      return json({ memberships: [{ workspace_id: "team-alpha", role: "owner" }] });
    }
    if (url.includes("/api/workspace/tree?slug=_global")) {
      return json({ files: ["README.md", "CLAUDE.md", "docs/tina-handbook.md", "mail/follow-up.md"] });
    }
    if (url.includes("/api/workspace/tree?slug=team-alpha")) {
      return json({ files: ["README.md", "wiki/team-notes.md"] });
    }
    if (url.includes("/api/workspace/tree")) {
      return json({
        files: [
          "README.md",
          "CLAUDE.md",
          "kg/entities/person/alice.md",
          "kg/entities/project/tina.md",
          "kg/entities/topic/orphan-topic.md",
          "uploads/0123456789abcdef-Q4-Report.pdf",
        ],
      });
    }
    if (url.includes("/api/workspace/purpose")) {
      return json({ purpose: "Personal notes and meeting decisions" });
    }
    if (url.includes("/api/workspace/document") && url.includes("slug=_global")) {
      return json({
        content: "# TINA Global Knowledge\n\n## Overview\nShared platform guide.\n\n### Architecture\nThree-tier mounts.",
        sha256: "a".repeat(64),
        writable: false,
      });
    }
    if (url.includes("/api/workspace/document") && url.includes("slug=team-alpha")) {
      return json({
        content: "# Team Alpha\n\nShared notes editable by owners and contributors.",
        sha256: "e".repeat(64),
        writable: true,
      });
    }
    if (url.includes("/api/workspace/document") && url.includes("alice.md")) {
      return json({
        content: "---\nid: person/alice\ntype: person\ntitle: Alice Nguyen\ntags:\n  - design\n  - q4\n---\n\n## Role\nWorks on [[TINA]].",
        sha256: "b".repeat(64),
        writable: true,
      });
    }
    if (url.includes("/api/workspace/document")) {
      return json({
        content: "# Personal Wiki\n\n## Architecture\nWelcome to TINA Knowledge Hub.\n\n### Next Steps\nReview [[Alice Nguyen]].",
        sha256: "c".repeat(64),
        writable: true,
      });
    }
    if (url.includes("/api/workspace/file") && url.includes("alice.md")) {
      return json({
        content: "---\nid: person/alice\ntype: person\ntitle: Alice Nguyen\ntags:\n  - design\n---\n\nWorks on [[TINA]].",
      });
    }
    if (url.includes("/api/workspace/file") && url.includes("tina.md")) {
      return json({
        content: "---\nid: project/tina\ntype: project\ntitle: TINA\ntags:\n  - design\n---\n\nLed by [[Alice Nguyen]].",
      });
    }
    if (url.includes("/api/workspace/file") && url.includes("orphan-topic.md")) {
      return json({
        content: "---\nid: topic/orphan\ntype: topic\ntitle: Standalone Topic\n---\n\nNo links yet.",
      });
    }
    if (url.includes("/api/workspace/file") && url.includes("tina-handbook.md")) {
      return json({
        content: "# TINA Handbook\n\nOfficial guide referencing [[TINA]].",
      });
    }
    if (url.includes("/api/workspace/file") && url.includes("team-notes.md")) {
      return json({
        content: "# Team Notes\n\nWeekly sync with [[Alice Nguyen]].",
      });
    }
    if (url.includes("/api/workspace/file")) {
      return json({
        content: "# Personal Wiki\n\nWelcome to TINA Knowledge Hub. Review [[Alice Nguyen]].",
      });
    }
    if (url.includes("/api/workspace/search")) {
      if (url.includes("slug=_global")) {
        return json({
          hits: [{ path: "docs/tina-handbook.md", line: 3, text: "TINA platform handbook" }],
          bounded: false,
        });
      }
      return json({
        hits: [{ path: "kg/entities/person/alice.md", line: 7, text: "Works on [[TINA]]." }],
        bounded: false,
      });
    }
    if (url.includes("/api/workspace/git-remote-status")) {
      return json({
        has_home: true,
        remote: "origin",
        url: "https://github.com/org/tina-wiki.git",
        branch: "main",
        tracked: true,
        ahead: 1,
        behind: 0,
      });
    }
    if (url.includes("/api/workspace/git-token")) {
      return json({ set: true, masked: "••••9f2a" });
    }
    if (url.includes("/api/workspace/git/show")) {
      return json({ sha: "abc1234", diff: "@@ -1 +1 @@\n-old\n+new" });
    }
    if (url.includes("/api/workspace/git")) {
      return json({
        branch: "main",
        changes: [],
        commits: [{ sha: "abc1234567", msg: "Add Alice entity", when: "2m ago", kind: "you", files: ["kg/entities/person/alice.md"] }],
      });
    }
    return json({});
  });
}

describe("knowledgeFriendly helpers", () => {
  it("normalizes Vietnamese diacritics into clean slugs and strips upload hashes", () => {
    expect(slugifyTitle("Kế hoạch Quý 4 & Đánh giá")).toBe("ke-hoach-quy-4-danh-gia");
    expect(stripUploadHash("0123456789abcdef-Q4-Report.pdf")).toBe("Q4-Report.pdf");
    expect(friendlyPageTitle("uploads/0123456789abcdef-Q4-Report.pdf")).toBe("Q4-Report.pdf");
    expect(friendlyPageTitle("kg/entities/person/alice-nguyen.md")).toBe("Alice Nguyen");
  });

  it("hides entity index/log files and agents/views seed scaffolding as system while keeping user pages visible", () => {
    expect(categorizePath("kg/entities/person/index.md")).toBe("system");
    expect(categorizePath("kg/entities/meeting/index.md")).toBe("system");
    expect(categorizePath("kg/entities/project/log.md")).toBe("system");
    expect(categorizePath("kg/entities/task/index.md")).toBe("system");
    expect(categorizePath("agents/meeting.md")).toBe("system");
    expect(categorizePath("agents/README.md")).toBe("system");
    expect(categorizePath("views/README.md")).toBe("system");

    expect(categorizePath("kg/entities/person/jane-liu.md")).toBe("people");
    expect(categorizePath("kg/entities/meeting/2026-06-12-acme-intro.md")).toBe("meetings");
    expect(categorizePath("onboarding.md")).toBe("pages");
    expect(categorizePath("README.md")).toBe("pages");
  });

  it("normalizes prefixed tina-workspace and tina-reach MCP tool names to human-friendly activity labels", () => {
    expect(normalizeAgentToolName("mcp__tina-workspace__search_wiki")).toBe("search_wiki");
    expect(normalizeAgentToolName("mcp__tina_workspace__create_wiki")).toBe("create_wiki");
    expect(normalizeAgentToolName("mcp__tina-reach__reach_web_search")).toBe("reach_web_search");
    expect(describeAgentTool("mcp__tina-workspace__search_wiki").done).toBe("Searched Knowledge");
    expect(describeAgentTool("mcp__tina-workspace__read_wiki").done).toBe("Read page");
    expect(describeAgentTool("mcp__tina-workspace__update_wiki").kind).toBe("write");
    expect(describeAgentTool("mcp__tina-workspace__patch_wiki").kind).toBe("write");
    expect(describeAgentTool("patch_wiki").done).toBe("Updated page");
    expect(describeAgentTool("list_entities")).toMatchObject({ kind: "read", done: "Listed Knowledge entities" });
    expect(describeAgentTool("get_backlinks")).toMatchObject({ kind: "read", done: "Found linked references" });
    expect(describeAgentTool("list_tasks")).toMatchObject({ kind: "read", done: "Checked tasks" });
    expect(describeAgentTool("create_task")).toMatchObject({ kind: "write", done: "Created task" });
    expect(describeAgentTool("mcp__tina-workspace__update_task")).toMatchObject({ kind: "write", done: "Updated task" });
    expect(describeAgentTool("list_meetings")).toMatchObject({ kind: "read", done: "Checked meetings" });
    expect(describeAgentTool("get_meeting_summary")).toMatchObject({ kind: "read", done: "Read meeting summary" });
    expect(describeAgentTool("search_transcript")).toMatchObject({ kind: "read", done: "Searched transcripts" });
    expect(describeAgentTool("get_transcript_window")).toMatchObject({ kind: "read", done: "Read transcript" });
    expect(describeAgentTool("mcp__tina-workspace__sync_meeting_tasks")).toMatchObject({ kind: "write", done: "Synced meeting tasks" });
    expect(describeAgentTool("calculate")).toMatchObject({ kind: "tool", done: "Calculated" });
    expect(describeAgentTool("current_datetime")).toMatchObject({ kind: "tool", done: "Checked date & time" });
    expect(describeAgentTool("FileChange").kind).toBe("write");
    expect(describeAgentTool("FileChange").done).toBe("Updated page");
    expect(describeAgentTool("mcp__tina-reach__reach_web_read").done).toBe("Read web page");

    // Stage 2B arg previews, execution plan classification, and commit card extraction
    expect(extractToolArgPreview({ meeting_id: 60 })).toBe("#60");
    expect(extractToolArgPreview({ meeting_id: "60" })).toBe("#60");
    expect(extractToolArgPreview({ speaker: "Alice" })).toBe("Alice");
    expect(extractToolArgPreview({ segment_id: "seg-42" })).toBe("seg-42");
    const recapPlan = deriveExecutionPlan({
      userPrompt: "/recap",
      streaming: true,
      toolSteps: [
        { tool: "list_meetings", status: "done" },
        { tool: "get_meeting_summary", status: "running" },
      ],
    });
    expect(recapPlan?.steps.map((s) => s.status)).toEqual(["running", "pending", "pending"]);
    const syncedPlan = deriveExecutionPlan({
      userPrompt: "/recap",
      streaming: true,
      toolSteps: [
        { tool: "search_transcript", status: "done" },
        { tool: "get_transcript_window", status: "done" },
        { tool: "sync_meeting_tasks", status: "running" },
      ],
    });
    expect(syncedPlan?.steps.map((s) => s.status)).toEqual(["done", "running", "running"]);
    const committed = extractCommittedFiles([
      { tool: "sync_meeting_tasks", args: { meeting_id: 60 }, status: "done" },
    ]);
    expect(committed).toEqual([
      expect.objectContaining({
        kind: "task",
        openable: false,
        path: "Synced tasks from meeting #60",
      }),
    ]);
  });

  it("edits title and body cleanly while preserving multi-line YAML frontmatter", () => {
    const raw = "---\nid: person/alice\ntype: person\ntitle: Alice Nguyen\ntags:\n  - design\n  - q4\n---\n\n## Role\nOriginal body.";
    const parsed = parseDocumentClean(raw, "kg/entities/person/alice.md");
    expect(parsed.displayTitle).toBe("Alice Nguyen");
    expect(parsed.bodyWithoutLeadingH1).toBe("## Role\nOriginal body.");

    const withNewTitle = updateCleanDocumentTitle(raw, "kg/entities/person/alice.md", "Alice T. Nguyen");
    const withNewBody = updateCleanDocumentBody(withNewTitle, "kg/entities/person/alice.md", "## Role\nUpdated body.");
    expect(withNewBody).toContain("id: person/alice");
    expect(withNewBody).toContain("type: person");
    expect(withNewBody).toContain("title: Alice T. Nguyen");
    expect(withNewBody).toContain("tags:\n  - design\n  - q4");
    expect(withNewBody).toContain("Updated body.");
  });

  it("quotes YAML dates, numbers, and YAML 1.1 scalars in entity templates, title edits, and moves", () => {
    expect(formatYamlScalar("2026")).toBe('"2026"');
    expect(formatYamlScalar("3.14")).toBe('"3.14"');
    expect(formatYamlScalar("2026-11-28")).toBe('"2026-11-28"');
    expect(formatYamlScalar("2026-11-28T05:07:03.000Z")).toBe('"2026-11-28T05:07:03.000Z"');
    expect(formatYamlScalar("y")).toBe('"y"');
    expect(formatYamlScalar("~")).toBe('"~"');
    expect(formatYamlScalar("TQuang")).toBe("TQuang");

    // Person, Project, and Task templates emit quoted ISO date-time for `updated`
    for (const kind of ["person", "project", "task"] as const) {
      const tpl = buildNewPageTemplate(kind, "TQuang");
      expect(tpl.path).toBe(`kg/entities/${kind}/tquang.md`);
      expect(tpl.content).toMatch(/^updated: "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"$/m);
    }

    // Numeric page title is quoted so PyYAML keeps it as a string
    const numericPerson = buildNewPageTemplate("person", "2026");
    expect(numericPerson.content).toContain('title: "2026"');

    // Editing title keeps `updated` quoted as ISO date-time
    const edited = updateCleanDocumentTitle(numericPerson.content, numericPerson.path, "2027");
    expect(edited).toContain('title: "2027"');
    expect(edited).toMatch(/^updated: "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"$/m);

    // visibleHumanMetadata displays clean YYYY-MM-DD even when `updated` is a full ISO timestamp
    expect(visibleHumanMetadata({ updated: "2026-11-28T05:07:03.000Z" })).toEqual([
      { label: "Updated", value: "2026-11-28" },
    ]);

    // Moving a plain wiki page without frontmatter into kg/entities/person/ synthesizes valid frontmatter
    const upgraded = ensureEntityFrontmatterForPath("# TQuang\n\nProfile notes.", "kg/entities/person/tquang.md", "TQuang");
    expect(upgraded).toContain("id: person/tquang");
    expect(upgraded).toContain("type: person");
    expect(upgraded).toContain("title: TQuang");
    expect(upgraded).toMatch(/^updated: "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"$/m);
    expect(upgraded).toContain("Profile notes.");

    // Moving a plain page to another non-entity folder leaves content untouched
    expect(ensureEntityFrontmatterForPath("# Plain", "notes/plain.md")).toBe("# Plain");
  });

  it("builds Constellation graph with pages, markdown links, #tags (ignoring hex colors), and deterministic physics", () => {
    const graph = buildConstellationGraph(
      [
        {
          wsId: "personal",
          wsName: "My Space",
          path: "wiki/launch.md",
          content: "# Launch Plan\n\nSee [Alice](../kg/entities/person/alice.md) #launch #fff\n```css\n#notatag\n```",
        },
        {
          wsId: "personal",
          wsName: "My Space",
          path: "kg/entities/person/alice.md",
          content: "---\nid: person/alice\ntype: person\ntitle: Alice Nguyen\ntags: [launch]\n---\n\nOwner of [[Launch Plan]].",
        },
      ],
      { includePages: true, includeTags: true },
    );

    expect(graph.nodes.map((n) => n.title)).toContain("Launch Plan");
    expect(graph.nodes.map((n) => n.title)).toContain("Alice Nguyen");
    expect(graph.nodes.map((n) => n.title)).toContain("#launch");
    expect(graph.nodes.map((n) => n.title)).not.toContain("#fff");
    expect(graph.nodes.map((n) => n.title)).not.toContain("#notatag");
    expect(graph.edges.some((e) => e.kind === "markdown")).toBe(true);
    expect(graph.edges.some((e) => e.kind === "tag")).toBe(true);

    const sim = createInitialSimulation(graph.nodes);
    prewarmSimulation(sim, graph.edges, { repulsion: 2200, linkDistance: 96 }, 40);
    const cam = computeFitCamera(sim, 800, 500);
    const hub = sim.get(graph.nodes[0].id)!;
    const hit = hitTestSimNode(sim, cam, hub.x * cam.scale + cam.tx, hub.y * cam.scale + cam.ty);
    expect(hit).toBe(hub.id);
  });
});

describe("KnowledgeView v3 (Notion-Style Non-Tech Knowledge Hub)", () => {
  beforeEach(() => {
    window.localStorage.removeItem("tina.knowledge.devView");
    window.history.replaceState({}, "", "/?nav=knowledge");
    mockStreamChatTurn.mockReset();
    mockFetchRoutes();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it("opens on the clean Library Overview hiding technical paths, and switches spaces via the Space Picker", async () => {
    render(<KnowledgeView onAskTina={vi.fn()} />);

    // Friendly Library Overview home screen loads with clean titles & stripped upload hash
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "New page" })).toBeTruthy();
      expect(screen.getAllByText("Q4-Report.pdf").length).toBeGreaterThan(0);
    });

    // Technical plumbing files & raw extensions are hidden by default
    expect(screen.queryByText("CLAUDE.md")).toBeNull();
    expect(screen.queryByText("kg/entities/person/alice.md")).toBeNull();

    // Open Space Picker dropdown & switch to Team Alpha (editable)
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Team Alpha/i }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Team Alpha" })).toBeTruthy();
    });
    // Open a page in Team Alpha and verify Edit is enabled for Owner
    fireEvent.click(screen.getAllByRole("button", { name: /Team Notes/i })[0]);
    await waitFor(() => {
      expect(screen.getByTestId("mdx-doc").textContent).toContain("Shared notes editable");
      expect(screen.getByRole("button", { name: /^Edit$/i })).toBeTruthy();
    });

    // Switch to Templates & Guides (_global) — view-only with no Edit button
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Templates & Guides/i }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Templates & Guides" })).toBeTruthy();
    });
    fireEvent.click(screen.getAllByRole("button", { name: /TINA Handbook/i })[0]);
    await waitFor(() => {
      expect(screen.getByTestId("mdx-doc").textContent).toContain("Shared platform guide.");
    });
    expect(screen.queryByRole("button", { name: /^Edit$/i })).toBeNull();
  });

  it("keeps the active library when an upload to the previous workspace finishes", async () => {
    const fallback = vi.mocked(fetch).getMockImplementation()!;
    let resolveUpload!: (response: Response) => void;
    const upload = new Promise<Response>((resolve) => { resolveUpload = resolve; });
    vi.mocked(fetch).mockImplementation((input, init) => String(input).startsWith("/api/workspace/upload")
      ? upload : fallback(input, init));
    render(<KnowledgeView onAskTina={vi.fn()} />);
    const library = screen.getByRole("region", { name: "Documents" });
    await within(library).findByRole("button", { name: "Q4-Report.pdf" });
    fireEvent.change(screen.getByLabelText("Upload files"), {
      target: { files: [new File(["Fixture"], "upload.txt")] },
    });
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Team Alpha/i }));
    await within(library).findByRole("button", { name: "Team Notes" });
    resolveUpload(Response.json({ files: [{ name: "upload.txt", path: "uploads/upload.txt" }] }));
    await screen.findByText("Uploaded 1 file(s) to My Space.");
    expect(within(library).queryByText("Loading library…")).toBeNull();
    expect(within(library).getByRole("button", { name: "Team Notes" })).toBeTruthy();
  });

  it("shows full-text matches in the library and opens a result from another workspace", async () => {
    render(<KnowledgeView onAskTina={vi.fn()} />);
    const library = screen.getByRole("region", { name: "Documents" });
    await within(library).findByRole("button", { name: "Q4-Report.pdf" });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search knowledge" }), {
      target: { value: "Works on" },
    });
    expect(within(library).queryByText("No documents match your search.")).toBeNull();
    await within(library).findByRole("button", { name: "Alice" });
    fireEvent.click(screen.getByRole("checkbox", { name: "Search all spaces" }));
    fireEvent.click(await within(library).findByRole("button", { name: "TINA Handbook in Templates & Guides" }));
    expect(await screen.findByText(/Shared platform guide/)).toBeTruthy();
  });

  it("ignores older full-text results when the search query changes", async () => {
    const fallback = vi.mocked(fetch).getMockImplementation()!;
    let resolveFirst!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => { resolveFirst = resolve; });
    const oldResult = vi.fn(() => first);
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === "/api/workspace/search") {
        return url.searchParams.get("q") === "old query"
          ? oldResult()
          : Promise.resolve(Response.json({ hits: [], bounded: false }));
      }
      return fallback(input, init);
    });
    render(<KnowledgeView onAskTina={vi.fn()} />);
    const library = screen.getByRole("region", { name: "Documents" });
    await within(library).findByRole("button", { name: "Q4-Report.pdf" });
    const search = screen.getByRole("searchbox", { name: "Search knowledge" });
    fireEvent.change(search, { target: { value: "old query" } });
    await waitFor(() => expect(oldResult).toHaveBeenCalled());
    fireEvent.change(search, { target: { value: "new query" } });
    await within(library).findByText("No documents match your search.");
    await act(async () => {
      resolveFirst(Response.json({ hits: [{ path: "README.md", line: 1, text: "old query" }] }));
    });
    expect(within(library).getByText("No documents match your search.")).toBeTruthy();
    expect(within(library).queryByRole("button", { name: "Space Home" })).toBeNull();
  });

  it("hides verified excerpts and audio while updated meeting sources are rechecked", async () => {
    const answer = "a".repeat(32);
    const path = `wiki/meetings/17/${answer}.md`;
    const fallback = vi.mocked(fetch).getMockImplementation()!;
    let resolveCheck!: (response: Response) => void;
    const pendingCheck = new Promise<Response>((resolve) => { resolveCheck = resolve; });
    let rechecking = false;
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = String(input);
      if (url.startsWith("/api/workspace/tree") && !url.includes("slug=")) {
        return Promise.resolve(Response.json({ files: [path, "README.md"] }));
      }
      if (url.startsWith("/api/workspace/document") && url.includes(answer)) {
        return Promise.resolve(Response.json({
          content: "# Launch decisions\n\n## Kickoff\nWe agreed on Thursday.",
          sha256: "c".repeat(64), writable: true,
        }));
      }
      if (url === `/api/workspace/meeting-knowledge/17/answers/${answer}`) {
        if (rechecking) return pendingCheck;
        return Promise.resolve(Response.json({
          stale: false,
          sources: [{
            id: "s0", kind: "transcript", quote: "Let's start on Thursday.", speaker_name: "Linh",
            start_ms: 12000, segment_id: "segment-3", audio_available: true,
          }],
        }));
      }
      return fallback(input, init);
    });
    render(<KnowledgeView onAskTina={vi.fn()} meetings={[{ id: "17", title: "Launch sync" }]} />);
    await screen.findByRole("heading", { name: "Launch decisions" });
    const library = screen.getByRole("region", { name: "Documents" });
    fireEvent.click(within(library).getByRole("button", { name: "Meeting notes" }));
    expect(within(library).queryByRole("button", { name: "Space Home" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open meeting note" }));
    const sourceLink = await screen.findByRole("link", { name: "Open source meeting" });
    expect(sourceLink.getAttribute("href")).toBe(`/meetings/17?answer=${answer}`);
    fireEvent.click(screen.getByRole("button", { name: "View sources" }));
    const context = screen.getByRole("complementary", { name: "Page context" });
    fireEvent.click(await within(context).findByRole("button", { name: /0:12/ }));
    expect(within(context).getByLabelText("Play source audio at 0:12").getAttribute("src"))
      .toBe("/api/transcripts/by-id/17/segments/segment-3/audio");
    rechecking = true;
    act(() => { window.dispatchEvent(new CustomEvent("tina:transcript-corrected", { detail: { meetingId: "17" } })); });
    expect(screen.getByText("Checking meeting sources…")).toBeTruthy();
    expect(within(context).queryByText("Let's start on Thursday.")).toBeNull();
    expect(within(context).queryByLabelText("Play source audio at 0:12")).toBeNull();
    resolveCheck(Response.json({}, { status: 403 }));
    await screen.findByText("Could not verify the meeting sources.");
    expect(within(context).queryByText("Let's start on Thursday.")).toBeNull();
    expect(within(context).queryByLabelText("Play source audio at 0:12")).toBeNull();
  });

  it("hides YAML frontmatter in Clean Editor while preserving entity metadata transparently on save", async () => {
    const savedPayloads: Array<Record<string, unknown>> = [];
    vi.restoreAllMocks();
    mockFetchRoutes((p) => savedPayloads.push(p));

    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /Alice/i }).length).toBeGreaterThan(0);
    });

    // Open Alice page from sidebar
    fireEvent.click(screen.getAllByRole("button", { name: /Alice/i })[0]);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Alice Nguyen" })).toBeTruthy();
      expect(screen.getByText("On this page")).toBeTruthy();
    });
    // Raw YAML developer metadata bar is hidden when Developer view is OFF
    expect(screen.queryByLabelText("Developer metadata")).toBeNull();

    // Enter Clean Editor
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    const bodyEditor = screen.getByLabelText(/Page content editor/i) as HTMLTextAreaElement;
    expect(bodyEditor.value).not.toContain("---");
    expect(bodyEditor.value).not.toContain("id: person/alice");

    // Edit title + body with [[ autocomplete & save
    fireEvent.change(screen.getByLabelText(/^Page title$/i), { target: { value: "Alice T. Nguyen" } });
    const nextBody = `${bodyEditor.value}\nSee [[ti`;
    fireEvent.change(bodyEditor, { target: { value: nextBody, selectionStart: nextBody.length } });
    expect(screen.getByText(/● Unsaved/i)).toBeTruthy();
    // #250 Unsaved changes bar slides open with accurate count
    const unsavedBar = screen.getByTestId("lucian-unsaved-bar");
    expect(unsavedBar.className).toContain("is-open");
    expect(unsavedBar.textContent).toContain("Unsaved changes: 2");
    await waitFor(() => {
      expect(screen.getByRole("listbox", { name: /Page link suggestions/i })).toBeTruthy();
    });

    // #140 Selection formatting bar activates when text is selected, survives blur into its buttons, and hides on outside blur
    bodyEditor.setSelectionRange(0, 5);
    fireEvent.select(bodyEditor);
    const fmtBar = screen.getByTestId("lucian-selection-formatting");
    expect(fmtBar.className).toContain("is-on");
    const boldBtn = screen.getByRole("button", { name: "Bold selected text" });
    fireEvent.blur(bodyEditor, { relatedTarget: boldBtn });
    expect(fmtBar.className).toContain("is-on");
    fireEvent.click(boldBtn);
    expect(bodyEditor.value).toContain("**");
    fireEvent.blur(bodyEditor, { relatedTarget: screen.getByLabelText(/^Page title$/i) });
    expect(fmtBar.className).not.toContain("is-on");

    fireEvent.click(screen.getByRole("button", { name: /Save changes/i }));
    await waitFor(() => {
      expect(savedPayloads.length).toBe(1);
    });
    const content = String(savedPayloads[0].content);
    expect(content).toContain("id: person/alice");
    expect(content).toContain("type: person");
    expect(content).toContain("title: Alice T. Nguyen");
    expect(content).toContain("tags:\n  - design\n  - q4");
  });

  it("supports inline Ask Tina drawer with friendly wording and auto-refresh on update", async () => {
    mockStreamChatTurn.mockImplementation(async (_req: unknown, cbs: ChatStreamCallbacks) => {
      cbs.onDelta("Clear executive summary.");
      cbs.onCommit("deadbeef1234");
      return { sawVisibleOutput: true, terminal: true, aborted: false };
    });

    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /^Ask Tina$/i }));
    expect(screen.getByLabelText(/Ask Tina assistant/i)).toBeTruthy();

    // Empty state renders tactile starter cards, then collapses to compact follow-up pills once active
    expect(screen.getByRole("group", { name: /Suggested prompts/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Summarize space/i }));
    await waitFor(() => {
      expect(screen.getByText(/Clear executive summary/i)).toBeTruthy();
      expect(screen.getByText(/Updated space · refreshed/i)).toBeTruthy();
    });
    expect(screen.getByRole("group", { name: /Quick follow-up prompts/i })).toBeTruthy();

    // Copy response action writes markdown text to clipboard
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    fireEvent.click(screen.getByRole("button", { name: /Copy response/i }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("Clear executive summary.");
    });

    // Start a new chat returns to the clean starter state
    fireEvent.click(screen.getByRole("button", { name: /Start a new chat/i }));
    expect(screen.getByRole("group", { name: /Suggested prompts/i })).toBeTruthy();

    // Regression guard: agent-api ChatContextBody requires context.surface to be an object dict, never a string
    const chatReq = mockStreamChatTurn.mock.calls[0]?.[0] as { context?: { surface?: unknown } };
    expect(typeof chatReq?.context?.surface).toBe("object");
    expect(chatReq?.context?.surface).not.toBeNull();

    // Regression guard: denied/uncommitted write tool-call must NOT fabricate a green "Updated space" badge,
    // and prefixed mcp__tina-workspace__ tools render human-friendly labels rather than raw MCP strings.
    mockStreamChatTurn.mockImplementationOnce(async (_req: unknown, cbs: ChatStreamCallbacks) => {
      cbs.onTool?.("mcp__tina-workspace__create_wiki");
      cbs.onDelta("Write was denied in this space.");
      return { sawVisibleOutput: true, terminal: true, aborted: false };
    });
    fireEvent.click(screen.getByRole("button", { name: /Summarize space/i }));
    await waitFor(() => {
      expect(screen.getByText(/Write was denied in this space\./i)).toBeTruthy();
    });
    expect(screen.queryByText(/Updated space · refreshed/i)).toBeNull();

    // delete_wiki / patch_wiki / move_wiki also trigger workspace refresh when finished without explicit commit event
    const countTreeFetches = () =>
      (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((call) =>
        String(call[0]).includes("/api/workspace/tree"),
      ).length;
    const treeCallsBeforeDelete = countTreeFetches();
    mockStreamChatTurn.mockImplementationOnce(async (_req: unknown, cbs: ChatStreamCallbacks) => {
      cbs.onTool?.("delete_wiki");
      cbs.onDelta("Đã xóa hồ sơ mẫu.");
      return { sawVisibleOutput: true, terminal: true, aborted: false };
    });
    fireEvent.click(screen.getByRole("button", { name: /Summarize space/i }));
    await waitFor(() => {
      expect(screen.getByText(/Đã xóa hồ sơ mẫu\./i)).toBeTruthy();
      expect(countTreeFetches()).toBeGreaterThan(treeCallsBeforeDelete);
    });

    const treeCallsBeforePatch = countTreeFetches();
    mockStreamChatTurn.mockImplementationOnce(async (_req: unknown, cbs: ChatStreamCallbacks) => {
      cbs.onTool?.("mcp__tina-workspace__patch_wiki");
      cbs.onDelta("Đã cập nhật đoạn nội dung.");
      return { sawVisibleOutput: true, terminal: true, aborted: false };
    });
    fireEvent.click(screen.getByRole("button", { name: /Summarize space/i }));
    await waitFor(() => {
      expect(screen.getByText(/Đã cập nhật đoạn nội dung\./i)).toBeTruthy();
      expect(countTreeFetches()).toBeGreaterThan(treeCallsBeforePatch);
    });

    // Stage 2A task write tools (create_task / update_task) also refresh workspace & dispatch tina:tasks-changed
    let tasksChangedEvents = 0;
    const onTasksChanged = () => { tasksChangedEvents += 1; };
    window.addEventListener("tina:tasks-changed", onTasksChanged);
    try {
      const treeCallsBeforeTask = countTreeFetches();
      mockStreamChatTurn.mockImplementationOnce(async (_req: unknown, cbs: ChatStreamCallbacks) => {
        cbs.onTool?.("create_task");
        cbs.onDelta("Đã tạo task mới.");
        return { sawVisibleOutput: true, terminal: true, aborted: false };
      });
      fireEvent.click(screen.getByRole("button", { name: /Summarize space/i }));
      await waitFor(() => {
        expect(screen.getByText(/Đã tạo task mới\./i)).toBeTruthy();
        expect(countTreeFetches()).toBeGreaterThan(treeCallsBeforeTask);
        expect(tasksChangedEvents).toBeGreaterThanOrEqual(1);
      });

      const treeCallsBeforeSync = countTreeFetches();
      const tasksEventsBeforeSync = tasksChangedEvents;
      mockStreamChatTurn.mockImplementationOnce(async (_req: unknown, cbs: ChatStreamCallbacks) => {
        cbs.onTool?.("sync_meeting_tasks");
        cbs.onDelta("Đã đồng bộ task từ cuộc họp.");
        return { sawVisibleOutput: true, terminal: true, aborted: false };
      });
      fireEvent.click(screen.getByRole("button", { name: /Summarize space/i }));
      await waitFor(() => {
        expect(screen.getByText(/Đã đồng bộ task từ cuộc họp\./i)).toBeTruthy();
        expect(countTreeFetches()).toBeGreaterThan(treeCallsBeforeSync);
        expect(tasksChangedEvents).toBeGreaterThan(tasksEventsBeforeSync);
      });
    } finally {
      window.removeEventListener("tina:tasks-changed", onTasksChanged);
    }

    // Timeout surfaces error + Retry instead of sticking on Thinking, and Stop before first token shows "Response stopped."
    mockStreamChatTurn
      .mockImplementationOnce(async () => ({ sawVisibleOutput: false, terminal: false, aborted: false, lastHttpStatus: 502 }))
      .mockImplementationOnce((_req: unknown, _cbs: ChatStreamCallbacks, opts?: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          opts?.signal.addEventListener("abort", () => resolve({ sawVisibleOutput: false, terminal: false, aborted: true }), { once: true });
        }));

    fireEvent.click(screen.getByRole("button", { name: /Summarize space/i }));
    const timeoutAlert = await screen.findByRole("alert");
    expect(timeoutAlert.textContent).toContain("Chat service error (502)");

    fireEvent.click(within(timeoutAlert).getByRole("button", { name: /Retry/i }));
    const stopBtn = await screen.findByRole("button", { name: /^Stop$/i });
    fireEvent.click(stopBtn);
    expect(await screen.findByText("Response stopped.")).toBeTruthy();
  });

  it("renders Constellation Graph with Display popover, All Spaces, Columns toggle, and Back/Forward reading history", async () => {
    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /Space Home/i }).length).toBeGreaterThan(0);
    });

    // Open Space Home first so history has a first page
    fireEvent.click(screen.getAllByRole("button", { name: /Space Home/i })[0]);
    await waitFor(() => {
      expect(screen.getByTestId("mdx-doc").textContent).toContain("Welcome to TINA Knowledge Hub");
    });

    // Open Connections Map — defaults to Constellation mode including Pages & #tags
    fireEvent.click(screen.getByRole("button", { name: /Connections Map/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Constellation/i }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("button", { name: /Alice Nguyen \(Person\)/i })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Personal Wiki \(Page\)/i })).toBeTruthy();
      expect(screen.getByRole("button", { name: /#design \(Tag\)/i })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Standalone Topic \(Topic\)/i })).toBeTruthy();
    });

    // Display popover controls tags, pages, and All Spaces
    fireEvent.click(screen.getByRole("button", { name: /^Display$/i }));
    expect(screen.getByRole("dialog", { name: /Graph display settings/i })).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/Show all spaces/i));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /TINA Handbook \(Page\)/i })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Team Notes \(Page\)/i })).toBeTruthy();
    });

    // Toggle back to current space and test Columns layout switch
    fireEvent.click(screen.getByLabelText(/Show all spaces/i));
    fireEvent.click(screen.getByRole("button", { name: /^Columns$/i }));
    expect(await screen.findByRole("img", { name: /columns connections map/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Constellation$/i }));

    // Unlinked filter isolates standalone items
    fireEvent.click(screen.getByRole("button", { name: /Unlinked \(1\)/i }));
    expect(screen.getByRole("button", { name: /Standalone Topic \(Topic\)/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Alice Nguyen \(Person\)/i })).toBeNull();

    // Focus selected isolates Alice + connected items
    fireEvent.click(screen.getByRole("button", { name: /^All \(5\)$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Alice Nguyen \(Person\)/i }));
    fireEvent.click(screen.getByRole("button", { name: /Focus selected/i }));
    expect(screen.getByRole("button", { name: /TINA \(Project\)/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Standalone Topic \(Topic\)/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Fit to view/i }));
    fireEvent.click(screen.getByRole("button", { name: /Open page/i }));
    await waitFor(() => {
      expect(screen.getByTestId("mdx-doc").textContent).toContain("Works on [[TINA]].");
    });

    // Back returns to Space Home
    const backBtn = screen.getByRole("button", { name: /Back in reading history/i });
    expect((backBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(backBtn);
    await waitFor(() => {
      expect(screen.getByTestId("mdx-doc").textContent).toContain("Welcome to TINA Knowledge Hub");
    });
  });

  it("provides Unified Smart Search, collapses GitHub Sync by default, and reveals raw paths/diffs in Developer view", async () => {
    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });

    // Unified smart search searches titles + content across all spaces without mode toggles
    const searchInput = screen.getByLabelText(/Search knowledge/i);
    fireEvent.change(searchInput, { target: { value: "TINA" } });
    fireEvent.click(screen.getByLabelText(/Search all spaces/i));
    fireEvent.submit(searchInput.closest("form")!);

    await waitFor(() => {
      expect(screen.getByText(/TINA platform handbook/i)).toBeTruthy();
    });

    // Clear search & open Activity & Settings
    fireEvent.click(screen.getByRole("button", { name: /Clear search/i }));
    fireEvent.click(screen.getByRole("button", { name: /Activity & Settings/i }));
    await waitFor(() => {
      expect(screen.getByText(/Add Alice entity/i)).toBeTruthy();
    });

    // Advanced GitHub Sync is collapsed by default for non-tech users
    expect(screen.queryByText(/GitHub connected/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /GitHub Sync/i }));
    expect(screen.getByText(/GitHub connected \(••••9f2a\)/i)).toBeTruthy();

    // Turning ON Developer view reveals raw file tree (CLAUDE.md), commit SHA, and unified diff
    fireEvent.click(screen.getByRole("switch", { name: /Developer view/i }));
    await waitFor(() => {
      expect(screen.getByText("CLAUDE.md")).toBeTruthy();
      expect(screen.getByText("abc1234")).toBeTruthy();
    });

    fireEvent.click(screen.getByText(/Add Alice entity/i));
    await waitFor(() => {
      expect(screen.getByText(/\+new/)).toBeTruthy();
    });
  });

  it("creates a Person page with valid quoted ISO frontmatter and shows duplicate errors inside the Create Page modal", async () => {
    const savedPayloads: Array<Record<string, unknown>> = [];
    vi.restoreAllMocks();
    mockFetchRoutes((p) => savedPayloads.push(p));

    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });

    // Open #475 Morphing New menu -> pick Person -> opens "Create a new page" modal preselected to Person
    fireEvent.click(screen.getByRole("button", { name: /^New page$/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Person/i }));
    const dialog = await screen.findByRole("dialog", { name: /Create new page/i });

    // Try an already-existing person ("Alice") -> inline error INSIDE dialog
    const titleInput = within(dialog).getByLabelText("Page title");
    fireEvent.change(titleInput, { target: { value: "Alice" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create page/i }));

    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(within(dialog).getByRole("alert").textContent).toContain("already exists");

    // Change title to "TQuang" -> clears inline error and submits valid workspace.v1 frontmatter
    fireEvent.change(titleInput, { target: { value: "TQuang" } });
    expect(within(dialog).queryByRole("alert")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Create page/i }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Create new page/i })).toBeNull();
    });
    const payload = savedPayloads.find((p) => p.path === "kg/entities/person/tquang.md");
    expect(payload).toBeTruthy();
    expect(String(payload?.content)).toContain("id: person/tquang");
    expect(String(payload?.content)).toContain("type: person");
    expect(String(payload?.content)).toContain("title: TQuang");
    expect(String(payload?.content)).toMatch(/^updated: "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z"$/m);
  });

  it("manages full space lifecycle: protected My Space, Archive/Restore/Delete for Extra Space, Unshare/Leave/Delete for Team Spaces, and partial-failure recovery", async () => {
    vi.restoreAllMocks();

    type MockSlot = { repo: string | null; ref: string | null; name?: string; archived?: boolean };
    const state: {
      slots: Record<string, MockSlot>;
      active: Array<{ slug: string; repo: null; ref: null; role: string; path: string; write: boolean; primary: boolean; name?: string }>;
      memberships: Array<{ workspace_id: string; role: string }>;
      membersByWs: Record<string, Array<{ subject: string; role: string; email?: string }>>;
      failNextDeleteSlug: string | null;
      calls: Array<{ method: string; url: string; body?: unknown }>;
    } = {
      slots: {
        seed: { repo: null, ref: null, name: "Personal" },
        "project-notes": { repo: null, ref: null, name: "Project Notes", archived: false },
        "old-archive": { repo: null, ref: null, name: "Old Archive", archived: true },
      },
      active: [
        { slug: "seed", repo: null, ref: null, role: "private", path: "/workspaces/42", write: true, primary: true, name: "Personal" },
        { slug: "project-notes", repo: null, ref: null, role: "private", path: "/workspaces/.attached/42/project-notes", write: true, primary: false, name: "Project Notes" },
      ],
      memberships: [
        { workspace_id: "team-alpha", role: "owner" },
        { workspace_id: "team-beta", role: "owner" },
        { workspace_id: "team-gamma", role: "contributor" },
      ],
      membersByWs: {
        "team-alpha": [{ subject: "42", role: "owner", email: "me@acme.test" }],
        "team-beta": [
          { subject: "42", role: "owner", email: "me@acme.test" },
          { subject: "99", role: "owner", email: "coowner@acme.test" },
        ],
        "team-gamma": [
          { subject: "99", role: "owner", email: "owner@acme.test" },
          { subject: "42", role: "contributor", email: "me@acme.test" },
        ],
      },
      failNextDeleteSlug: null,
      calls: [],
    };
    let nextUnshareIdx = 1;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      state.calls.push({ method, url, body });
      const json = (payload: unknown, status = 200) =>
        new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });

      if (url.includes("/api/workspace/attached")) {
        return json({ active: "seed", slots: state.slots });
      }
      if (url.includes("/api/workspace/active")) {
        return json({ subject: "42", active: state.active });
      }
      if (url.includes("/api/workspace/shared")) {
        return json({ memberships: state.memberships });
      }
      if (url.includes("/api/workspace/members")) {
        const wsId = new URL(url, "https://meettina.test").searchParams.get("workspace_id") || "";
        return json({ members: state.membersByWs[wsId] ?? [] });
      }
      const archiveMatch = url.match(/\/api\/workspace\/([^/?]+)\/archive$/);
      if (archiveMatch && method === "POST") {
        const slug = decodeURIComponent(archiveMatch[1]);
        const archived = Boolean((body as { archived?: boolean })?.archived);
        if (state.slots[slug]) state.slots[slug] = { ...state.slots[slug], archived };
        return json({ slug, archived });
      }
      const unshareMatch = url.match(/\/api\/workspace\/([^/?]+)\/unshare$/);
      if (unshareMatch && method === "POST") {
        const wsId = decodeURIComponent(unshareMatch[1]);
        const newSlug = `workspace-${nextUnshareIdx++}`;
        state.memberships = state.memberships.filter((m) => m.workspace_id !== wsId);
        state.slots[newSlug] = { repo: null, ref: null, name: wsId, archived: false };
        return json({ slug: newSlug });
      }
      const leaveMatch = url.match(/\/api\/workspace\/([^/?]+)\/leave$/);
      if (leaveMatch && method === "POST") {
        const wsId = decodeURIComponent(leaveMatch[1]);
        state.memberships = state.memberships.filter((m) => m.workspace_id !== wsId);
        return json({ ok: true, left: wsId });
      }
      const deleteMatch = url.match(/\/api\/workspace\/([^/?]+)$/);
      if (deleteMatch && method === "DELETE") {
        const slug = decodeURIComponent(deleteMatch[1]);
        if (state.failNextDeleteSlug === slug) {
          state.failNextDeleteSlug = null;
          return json({ detail: "Temporary storage error" }, 500);
        }
        delete state.slots[slug];
        state.active = state.active.filter((a) => a.slug !== slug);
        return json({ slug, deleted: true });
      }
      if (url.includes("/api/workspace/tree")) {
        return json({ files: ["README.md"] });
      }
      if (url.includes("/api/workspace/purpose")) {
        return json({ purpose: "Notes" });
      }
      if (url.includes("/api/workspace/git-remote-status")) {
        return json({ has_home: false, remote: "origin", url: null, branch: "main", tracked: false, ahead: 0, behind: 0 });
      }
      if (url.includes("/api/workspace/git-token")) {
        return json({ set: false, masked: null });
      }
      if (url.includes("/api/workspace/git")) {
        return json({ branch: "main", changes: [], commits: [] });
      }
      return json({});
    });

    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });

    // 1. My Space: Space settings quick button on Overview opens Activity & Settings; My Space is clearly protected
    fireEvent.click(screen.getByRole("button", { name: /Space settings/i }));
    await waitFor(() => {
      expect(screen.getByText(/Default personal space cannot be deleted/i)).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /^Delete space$/i })).toBeNull();
    // Pre-existing archived space is visible and deletable from Archived Spaces card
    const archivedCard = screen.getByLabelText("Archived spaces");
    expect(within(archivedCard).getByText("Old Archive")).toBeTruthy();
    fireEvent.click(within(archivedCard).getByRole("button", { name: /^Delete$/i }));
    const deleteArchivedDialog = await screen.findByRole("dialog", { name: /Delete Old Archive/i });
    const confirmArchivedBtn = within(deleteArchivedDialog).getByRole("button", { name: /Permanently delete/i }) as HTMLButtonElement;
    expect(confirmArchivedBtn.disabled).toBe(true);
    fireEvent.change(within(deleteArchivedDialog).getByLabelText("Confirm space name"), { target: { value: "Old Archive" } });
    expect(confirmArchivedBtn.disabled).toBe(false);
    fireEvent.click(confirmArchivedBtn);
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Delete Old Archive/i })).toBeNull();
      expect(screen.queryByLabelText("Archived spaces")).toBeNull();
    });
    expect(state.calls.some((c) => c.method === "DELETE" && c.url.endsWith("/api/workspace/old-archive"))).toBe(true);

    // 2. Extra Private Space: Archive -> appears in Archived Spaces -> Restore -> Delete via Space Picker quick action
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Project Notes/i }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Project Notes" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Activity & Settings/i }));
    const extraDanger = await screen.findByLabelText("Danger Zone");
    fireEvent.click(within(extraDanger).getByRole("button", { name: /Archive space/i }));
    await waitFor(() => {
      expect(screen.getByLabelText("Archived spaces")).toBeTruthy();
      expect(within(screen.getByLabelText("Archived spaces")).getByText("Project Notes")).toBeTruthy();
    });
    // Space Picker shows Archived spaces count
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    expect(await screen.findByRole("menuitem", { name: /Archived spaces/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    // Restore brings Project Notes back
    fireEvent.click(within(screen.getByLabelText("Archived spaces")).getByRole("button", { name: /Restore/i }));
    await waitFor(() => {
      expect(screen.queryByLabelText("Archived spaces")).toBeNull();
    });
    expect(state.calls.some((c) => c.method === "POST" && c.url.endsWith("/api/workspace/project-notes/archive") && (c.body as { archived?: boolean })?.archived === false)).toBe(true);
    // Delete Project Notes directly from Space Picker quick action
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Delete this space/i }));
    const deleteExtraDialog = await screen.findByRole("dialog", { name: /Delete Project Notes/i });
    fireEvent.change(within(deleteExtraDialog).getByLabelText("Confirm space name"), { target: { value: "project notes" } });
    fireEvent.click(within(deleteExtraDialog).getByRole("button", { name: /Permanently delete/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Delete Project Notes/i })).toBeNull();
    });
    expect(state.calls.some((c) => c.method === "DELETE" && c.url.endsWith("/api/workspace/project-notes"))).toBe(true);

    // 3. Team Space (Sole Owner — Team Alpha): Leave is disabled, Delete runs unshare -> delete with partial-failure retry
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Team Alpha/i }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Team Alpha" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Activity & Settings/i }));
    const alphaDanger = await screen.findByLabelText("Danger Zone");
    expect((within(alphaDanger).getByRole("button", { name: /Leave space/i }) as HTMLButtonElement).disabled).toBe(true);
    // Trigger Delete with simulated failure on step 2 (DELETE /api/workspace/workspace-1)
    state.failNextDeleteSlug = "workspace-1";
    fireEvent.click(within(alphaDanger).getByRole("button", { name: /Delete space/i }));
    const deleteAlphaDialog = await screen.findByRole("dialog", { name: /Delete Team Alpha/i });
    expect(deleteAlphaDialog.textContent).toContain("All teammates will immediately lose access");
    fireEvent.change(within(deleteAlphaDialog).getByLabelText("Confirm space name"), { target: { value: "Team Alpha" } });
    fireEvent.click(within(deleteAlphaDialog).getByRole("button", { name: /Permanently delete/i }));
    // Modal remains open with recovery message and retries DELETE without re-unsharing
    const retryAlert = await within(deleteAlphaDialog).findByRole("alert");
    expect(retryAlert.textContent).toContain("Stopped sharing");
    expect(retryAlert.textContent).toContain("retry");
    fireEvent.click(within(deleteAlphaDialog).getByRole("button", { name: /Permanently delete/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Delete Team Alpha/i })).toBeNull();
    });
    expect(state.calls.filter((c) => c.method === "POST" && c.url.endsWith("/api/workspace/team-alpha/unshare")).length).toBe(1);
    expect(state.calls.filter((c) => c.method === "DELETE" && c.url.endsWith("/api/workspace/workspace-1")).length).toBe(2);

    // 4. Team Space (Co-Owner — Team Beta): Leave is enabled, and Stop sharing converts to private space
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Team Beta/i }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Team Beta" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Activity & Settings/i }));
    const betaDanger = await screen.findByLabelText("Danger Zone");
    await waitFor(() => {
      expect((within(betaDanger).getByRole("button", { name: /Leave space/i }) as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(within(betaDanger).getByRole("button", { name: /Stop sharing/i }));
    const unshareDialog = await screen.findByRole("dialog", { name: /Stop sharing Team Beta/i });
    fireEvent.click(within(unshareDialog).getByRole("button", { name: /Stop sharing/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Stop sharing Team Beta/i })).toBeNull();
    });
    expect(state.calls.some((c) => c.method === "POST" && c.url.endsWith("/api/workspace/team-beta/unshare"))).toBe(true);

    // 5. Team Space (Contributor — Team Gamma): no Delete/Stop sharing; Leave works via confirmation modal
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Team Gamma/i }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Team Gamma" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Activity & Settings/i }));
    const gammaDanger = await screen.findByLabelText("Danger Zone");
    expect(within(gammaDanger).queryByRole("button", { name: /Delete space/i })).toBeNull();
    expect(within(gammaDanger).queryByRole("button", { name: /Stop sharing/i })).toBeNull();
    expect(within(gammaDanger).getByText(/Only a space owner/i)).toBeTruthy();
    fireEvent.click(within(gammaDanger).getByRole("button", { name: /Leave space/i }));
    const leaveDialog = await screen.findByRole("dialog", { name: /Leave Team Gamma/i });
    fireEvent.click(within(leaveDialog).getByRole("button", { name: /Leave space/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Leave Team Gamma/i })).toBeNull();
    });
    expect(state.calls.some((c) => c.method === "POST" && c.url.endsWith("/api/workspace/team-gamma/leave"))).toBe(true);
  });

  it("delivers Lucian Package A across Knowledge Hub (#037 switcher, #415 breadcrumb fold, #275 TOC, #437 tooltips, #039 tabs, #220 quote)", async () => {
    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });

    // #037 Space Switcher keyboard navigation: open -> ArrowDown -> Escape restores trigger focus
    const switcher = screen.getByTestId("lucian-space-switcher");
    const trigger = within(switcher).getByRole("button", { name: /Switch space/i });
    fireEvent.click(trigger);
    expect(switcher.className).toContain("is-open");
    fireEvent.keyDown(switcher, { key: "ArrowDown" });
    expect(document.activeElement?.getAttribute("role")).toBe("menuitem");
    fireEvent.keyDown(switcher, { key: "Escape" });
    expect(switcher.className).not.toContain("is-open");
    expect(document.activeElement).toBe(trigger);

    // Open Space Home (2 headings: Architecture + Next Steps) -> #275 Scroll TOC + #437 tooltips + #220 quote tooltip
    fireEvent.click(screen.getAllByRole("button", { name: /Space Home/i })[0]);
    const toc = await screen.findByTestId("lucian-scroll-toc");
    expect(within(toc).getByText("On this page")).toBeTruthy();
    const archBtn = within(toc).getByRole("button", { name: "Architecture" });
    const nextBtn = within(toc).getByRole("button", { name: "Next Steps" });
    expect(archBtn.getAttribute("aria-current")).toBe("true");
    fireEvent.click(nextBtn);
    expect(nextBtn.getAttribute("aria-current")).toBe("true");

    // #437 Gliding tooltips on history & page actions
    expect(screen.getByTestId("knowledge-history-tooltips")).toBeTruthy();
    const actionTips = screen.getByTestId("knowledge-action-tooltips");
    const editBtn = within(actionTips).getByRole("button", { name: /^Edit$/i });
    expect(editBtn.getAttribute("data-u437-tip")).toBe("Edit page");
    fireEvent.pointerOver(editBtn, { pointerType: "mouse" });
    await waitFor(() => {
      const tip = within(actionTips).getByRole("tooltip", { hidden: true });
      expect(tip.className).toContain("is-on");
      expect(tip.textContent).toContain("Edit page");
    });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(within(actionTips).getByRole("tooltip", { hidden: true }).className).not.toContain("is-on");
    });

    // #220 Selection quote-share tooltip on Markdown reader -> Ask Tina opens Copilot with quote
    const mdxDoc = screen.getByTestId("mdx-doc");
    const textNode = mdxDoc.firstChild;
    expect(textNode).toBeTruthy();
    const fakeRect = { top: 220, bottom: 242, left: 160, right: 320, width: 160, height: 22, x: 160, y: 220, toJSON: () => ({}) };
    const fakeRange = {
      getClientRects: () => [fakeRect],
      getBoundingClientRect: () => fakeRect,
    };
    const selSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: textNode,
      focusNode: textNode,
      toString: () => "Welcome to TINA Knowledge Hub",
      getRangeAt: () => fakeRange,
      removeAllRanges: vi.fn(),
    } as unknown as Selection);
    fireEvent.mouseUp(mdxDoc);
    const quoteTip = await screen.findByRole("toolbar", { name: "Quote tools" });
    fireEvent.click(within(quoteTip).getByRole("button", { name: /Ask Tina/i }));
    selSpy.mockRestore();
    await waitFor(() => {
      expect(screen.getByLabelText(/Ask Tina assistant/i)).toBeTruthy();
    });
    // Close copilot to continue checking Breadcrumb & Editor tabs
    fireEvent.click(within(actionTips).getByRole("button", { name: /^Ask Tina$/i }));

    // #415 Breadcrumb folds deep Developer-view paths (>= 4 steps) behind `…` and expands on click
    fireEvent.click(screen.getAllByRole("button", { name: /Alice/i })[0]);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Alice Nguyen" })).toBeTruthy();
    });
    const crumbNav = screen.getByTestId("lucian-breadcrumb");
    expect(within(crumbNav).queryByRole("button", { name: /Show .* hidden/i })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: /Developer view/i }));
    const expandMoreBtn = await within(crumbNav).findByRole("button", { name: /Show 3 hidden steps/i });
    expect(expandMoreBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expandMoreBtn);
    expect(within(crumbNav).getByRole("button", { name: "entities" })).toBeTruthy();

    // #039 Sliding pill tabs inside KnowledgeDocEditor (Write / Split / Preview / Raw)
    fireEvent.click(within(actionTips).getByRole("button", { name: /^Edit$/i }));
    const modeTablist = screen.getByRole("tablist", { name: "Editor view mode" });
    const previewTab = within(modeTablist).getByRole("tab", { name: "Preview" });
    const rawTab = within(modeTablist).getByRole("tab", { name: "Raw" });
    expect(within(modeTablist).getByRole("tab", { name: "Write" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(previewTab);
    expect(previewTab.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(rawTab);
    expect(rawTab.getAttribute("aria-selected")).toBe("true");
  });

  it("renders #439 skeletons while loading and #440 empty state with CTAs for an empty editable space", async () => {
    const fallback = vi.mocked(fetch).getMockImplementation()!;
    let resolveTree!: (res: Response) => void;
    const pendingTree = new Promise<Response>((resolve) => {
      resolveTree = resolve;
    });
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes("/api/workspace/tree") && !url.includes("slug=")) {
        return pendingTree;
      }
      return fallback(input, init);
    });

    render(<KnowledgeView onAskTina={vi.fn()} />);
    // #439 Skeleton list appears while workspace library is loading
    const skeletons = await screen.findAllByTestId("lucian-skeleton-list");
    expect(skeletons.length).toBeGreaterThan(0);

    // Resolve with only system files -> empty editable space shows #440 LucianEmptyState
    resolveTree(Response.json({ files: ["CLAUDE.md"] }));
    const emptyState = await screen.findByTestId("knowledge-empty-state");
    expect(emptyState.textContent).toContain("This space is empty");
    expect(within(emptyState).getByRole("button", { name: "Upload a file" })).toBeTruthy();

    // Clicking primary CTA opens the Create new page dialog
    fireEvent.click(within(emptyState).getByRole("button", { name: "Create first page" }));
    expect(await screen.findByRole("dialog", { name: /Create new page/i })).toBeTruthy();
  });

  it("regression: clamps #437 tooltips inside overflow-hidden ancestor, syncs #275 marker on click/docKey, supports #037 Home/End/ArrowUp, #039 context tabs, and preserves #220 quote when Copilot is busy", async () => {
    // 1. P0 regression: #437 clamps horizontally against overflow-x: hidden ancestor (e.g. .main next to open Copilot Drawer)
    const { unmount: unmountTip } = render(
      <div data-testid="clip-parent" style={{ overflowX: "hidden" }}>
        <LucianGlidingTooltipGroup placement="bottom" testId="clip-tip-group">
          <button type="button" data-u437-tip="Page options">
            More
          </button>
        </LucianGlidingTooltipGroup>
      </div>,
    );
    const clipParent = screen.getByTestId("clip-parent");
    const tipGroup = screen.getByTestId("clip-tip-group");
    const moreBtn = within(tipGroup).getByRole("button", { name: "More" });
    const tipEl = within(tipGroup).getByRole("tooltip", { hidden: true });
    vi.spyOn(clipParent, "getBoundingClientRect").mockReturnValue({
      left: 272, right: 1060, top: 0, bottom: 800, width: 788, height: 800, x: 272, y: 0, toJSON: () => ({}),
    });
    vi.spyOn(tipGroup, "getBoundingClientRect").mockReturnValue({
      left: 860, right: 1040, top: 10, bottom: 42, width: 180, height: 32, x: 860, y: 10, toJSON: () => ({}),
    });
    vi.spyOn(moreBtn, "getBoundingClientRect").mockReturnValue({
      left: 1012, right: 1040, top: 10, bottom: 38, width: 28, height: 28, x: 1012, y: 10, toJSON: () => ({}),
    });
    Object.defineProperty(tipGroup, "offsetWidth", { value: 180, configurable: true });
    Object.defineProperty(tipEl, "offsetWidth", { value: 104, configurable: true });
    Object.defineProperty(tipEl, "offsetHeight", { value: 30, configurable: true });
    fireEvent.pointerOver(moreBtn, { pointerType: "mouse" });
    await waitFor(() => {
      expect(tipEl.className).toContain("is-on");
    });
    const clampedX = Number.parseFloat(tipEl.style.getPropertyValue("--x"));
    // 860 + clampedX + 104 must stay <= 1060 - 8 = 1052 -> clampedX <= 88
    expect(clampedX).toBeLessThanOrEqual(88.1);
    expect(860 + clampedX + 104).toBeLessThanOrEqual(1052.1);
    unmountTip();

    // 2. P1 regression: #275 immediately syncs vertical marker on click (even with zero scroll), passes heading index for duplicates, and resets on docKey change
    const onSelectHeading = vi.fn();
    const scEl = document.createElement("div");
    const contentEl = document.createElement("div");
    contentEl.innerHTML = "<h2>Overview</h2><h2>Notes</h2><h2>Notes</h2>";
    const scRef = { current: scEl };
    const contentRef = { current: contentEl };
    const dupHeadings = [
      { text: "Overview", level: 2 },
      { text: "Notes", level: 2 },
      { text: "Notes", level: 2 },
    ];
    const { rerender: rerenderToc, unmount: unmountToc } = render(
      <LucianScrollToc
        headings={dupHeadings}
        scrollContainerRef={scRef}
        contentRef={contentRef}
        docKey="doc-a.md"
        onSelectHeading={onSelectHeading}
      />,
    );
    const tocNav = screen.getByTestId("lucian-scroll-toc");
    const listItems = tocNav.querySelectorAll("li:not(.u275-mk)");
    listItems.forEach((li, idx) => {
      Object.defineProperty(li, "offsetTop", { value: idx * 30, configurable: true });
      Object.defineProperty(li, "offsetHeight", { value: 26, configurable: true });
    });
    const notesBtns = within(tocNav).getAllByRole("button", { name: "Notes" });
    fireEvent.click(notesBtns[1]);
    expect(onSelectHeading).toHaveBeenCalledWith("Notes", 2);
    expect(notesBtns[1].getAttribute("aria-current")).toBe("true");
    const marker = tocNav.querySelector<HTMLElement>(".u275-mk")!;
    expect(marker.style.transform).toBe("translateY(60px)");
    expect(marker.style.opacity).toBe("1");

    // Switching docKey with identical heading list resets active heading back to 0
    rerenderToc(
      <LucianScrollToc
        headings={dupHeadings}
        scrollContainerRef={scRef}
        contentRef={contentRef}
        docKey="doc-b.md"
        onSelectHeading={onSelectHeading}
      />,
    );
    await waitFor(() => {
      expect(within(tocNav).getByRole("button", { name: "Overview" }).getAttribute("aria-current")).toBe("true");
    });
    unmountToc();

    // 3. P1 regressions inside KnowledgeView:
    //    - #037 ArrowUp opens & focuses last item, Home/End jump cleanly
    //    - #039 Outline / Sources sliding tabs on meeting-sourced note
    //    - #415 Normal-view category crumb is static (non-button)
    //    - #220 quote preserves prompt in composer input when Copilot is busy streaming
    const answer = "b".repeat(32);
    const meetingPath = `wiki/meetings/17/${answer}.md`;
    const fallback = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = String(input);
      if (url.startsWith("/api/workspace/tree") && !url.includes("slug=")) {
        return Promise.resolve(Response.json({ files: [meetingPath, "kg/entities/person/alice.md"] }));
      }
      if (url.startsWith("/api/workspace/document") && url.includes(answer)) {
        return Promise.resolve(
          Response.json({
            content: "# Sprint sync\n\n## Decisions\nShip on Friday.",
            sha256: "d".repeat(64),
            writable: true,
          }),
        );
      }
      if (url === `/api/workspace/meeting-knowledge/17/answers/${answer}`) {
        return Promise.resolve(Response.json({ stale: false, sources: [] }));
      }
      return fallback(input, init);
    });
    // Hold Copilot turn in-flight so abortRef.current is active
    mockStreamChatTurn.mockImplementation(
      (_req: unknown, _cbs: ChatStreamCallbacks, opts?: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          opts?.signal.addEventListener(
            "abort",
            () => resolve({ sawVisibleOutput: false, terminal: false, aborted: true }),
            { once: true },
          );
        }),
    );

    render(<KnowledgeView onAskTina={vi.fn()} meetings={[{ id: "17", title: "Sprint sync" }]} />);
    await screen.findByRole("heading", { name: "Sprint sync" });

    // #037 ArrowUp -> opens and focuses last menuitem ("Create new space"); Home -> first ("My Space"); End -> last
    const switcher = screen.getByTestId("lucian-space-switcher");
    const switcherTrigger = within(switcher).getByRole("button", { name: /Switch space/i });
    fireEvent.keyDown(switcherTrigger, { key: "ArrowUp" });
    expect(switcher.className).toContain("is-open");
    await waitFor(() => {
      expect(document.activeElement?.textContent).toContain("Create new space");
    });
    fireEvent.keyDown(switcher, { key: "Home" });
    expect(document.activeElement?.textContent).toContain("My Space");
    fireEvent.keyDown(switcher, { key: "End" });
    expect(document.activeElement?.textContent).toContain("Create new space");
    fireEvent.keyDown(switcher, { key: "Escape" });

    // Open meeting-sourced note -> #039 Outline / Sources sliding tabs & #415 static category crumb
    fireEvent.click(screen.getByRole("button", { name: "Open meeting note" }));
    const contextTablist = await screen.findByRole("tablist", { name: "Page context view" });
    const sourcesTab = within(contextTablist).getByRole("tab", { name: "Sources" });
    expect(within(contextTablist).getByRole("tab", { name: "Outline" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(sourcesTab);
    expect(sourcesTab.getAttribute("aria-selected")).toBe("true");
    const crumbNav = screen.getByTestId("lucian-breadcrumb");
    expect(within(crumbNav).queryByRole("button", { name: "Meeting Notes" })).toBeNull();
    expect(within(crumbNav).getByText("Meeting Notes")).toBeTruthy();

    // Open Copilot, start an in-flight turn, then select a quote via #220 -> preserved in composer textarea
    fireEvent.click(within(screen.getByTestId("knowledge-action-tooltips")).getByRole("button", { name: /^Ask Tina$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Summarize page/i }));
    await waitFor(() => {
      expect(mockStreamChatTurn).toHaveBeenCalledTimes(1);
    });
    const mdxDoc = screen.getByTestId("mdx-doc");
    const textNode = mdxDoc.firstChild!;
    const fakeRect = { top: 220, bottom: 242, left: 160, right: 320, width: 160, height: 22, x: 160, y: 220, toJSON: () => ({}) };
    const selSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: textNode,
      focusNode: textNode,
      toString: () => "Ship on Friday",
      getRangeAt: () => ({ getClientRects: () => [fakeRect], getBoundingClientRect: () => fakeRect }),
      removeAllRanges: vi.fn(),
    } as unknown as Selection);
    fireEvent.mouseUp(mdxDoc);
    const quoteTip = await screen.findByRole("toolbar", { name: "Quote tools" });
    fireEvent.click(within(quoteTip).getByRole("button", { name: /Ask Tina/i }));
    selSpy.mockRestore();
    await waitFor(() => {
      const copilot = screen.getByLabelText(/Ask Tina assistant/i);
      const input = copilot.querySelector<HTMLTextAreaElement>("textarea");
      expect(input?.value).toContain("Ship on Friday");
    });
  });

  it("delivers Lucian Package B (#475 morphing New menu, #032 drag overlay, #075 per-file upload progress & retry, #128 editor Find & Replace)", async () => {
    const fallback = vi.mocked(fetch).getMockImplementation()!;
    let failFirstPdf = true;
    let uploadCalls = 0;
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = String(input);
      if (url.startsWith("/api/workspace/upload")) {
        uploadCalls += 1;
        const body = init?.body as FormData | undefined;
        const uploaded = body?.get("files") as File | null;
        const fname = uploaded?.name ?? "file.txt";
        if (fname.endsWith(".pdf") && failFirstPdf) {
          failFirstPdf = false;
          return Promise.resolve(Response.json({ detail: "Temporary upload error" }, { status: 500 }));
        }
        return Promise.resolve(Response.json({ files: [{ name: fname, path: `uploads/${fname}` }] }));
      }
      return fallback(input, init);
    });

    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });

    // 1. #475 Morphing New page pill opens via ArrowDown/click, highlights with keyboard, closes on Escape, and opens Project modal
    const heroMenu = screen.getByTestId("knowledge-hero-new-menu");
    const newBtn = within(heroMenu).getByRole("button", { name: /^New page$/i });
    fireEvent.click(newBtn);
    expect(heroMenu.className).toContain("is-open");
    const projectItem = await within(heroMenu).findByRole("menuitem", { name: /Project/i });
    fireEvent.keyDown(within(heroMenu).getByRole("menu"), { key: "Escape" });
    expect(heroMenu.className).not.toContain("is-open");
    expect(document.activeElement).toBe(newBtn);
    fireEvent.click(newBtn);
    fireEvent.click(projectItem);
    const projectDialog = await screen.findByRole("dialog", { name: /Create new page/i });
    expect(within(projectDialog).getByRole("button", { name: /Project/i }).className).toContain("templateCardActive");
    fireEvent.click(within(projectDialog).getByRole("button", { name: /Cancel/i }));

    // 2. #032 Marching-ants drop overlay appears on dragEnter with Files and clears on drop
    const shell = heroMenu.closest("div[class*='shell']") as HTMLElement;
    fireEvent.dragEnter(shell, { dataTransfer: { types: ["Files"] } });
    const dropOverlay = screen.getByTestId("lucian-upload-drop-overlay");
    expect(dropOverlay.textContent).toContain("Drop files into My Space");

    // 3. #075 Per-file upload progress panel shows partial success + failure with real per-file Retry, fold/unfold, and dismiss
    const okFile = new File(["hello"], "notes.md", { type: "text/markdown" });
    const badFile = new File(["pdfdata"], "roadmap.pdf", { type: "application/pdf" });
    fireEvent.drop(shell, { dataTransfer: { types: ["Files"], files: [okFile, badFile] } });
    expect(screen.queryByTestId("lucian-upload-drop-overlay")).toBeNull();

    const uploadPanel = await screen.findByTestId("lucian-upload-progress");
    await waitFor(() => {
      expect(uploadPanel.textContent).toContain("1 file failed");
      expect(within(uploadPanel).getByRole("button", { name: "Retry roadmap.pdf" })).toBeTruthy();
    });
    expect(uploadCalls).toBe(2);

    // Fold and unfold the upload panel header
    const panelHeader = within(uploadPanel).getByRole("button", { name: /1 file failed/i });
    fireEvent.click(panelHeader);
    expect(uploadPanel.className).toContain("is-fold");
    fireEvent.click(panelHeader);
    expect(uploadPanel.className).not.toContain("is-fold");

    // Retry failed file -> succeeds and turns panel to is-done, then dismiss cleanly
    fireEvent.click(within(uploadPanel).getByRole("button", { name: "Retry roadmap.pdf" }));
    await waitFor(() => {
      expect(uploadPanel.className).toContain("is-done");
      expect(uploadPanel.textContent).toContain("Uploaded 2 files");
    });
    expect(uploadCalls).toBe(3);
    fireEvent.click(within(uploadPanel).getByRole("button", { name: "Dismiss upload panel" }));
    expect(screen.queryByTestId("lucian-upload-progress")).toBeNull();

    // 4. #128 Find & Replace inside KnowledgeDocEditor (Ctrl+F, match count, <mark> preview, Match case, Replace, Replace all, Esc)
    fireEvent.click(screen.getAllByRole("button", { name: /Space Home/i })[0]);
    await screen.findByTestId("lucian-scroll-toc");
    // Left rail also exposes #475 compact New page menu when viewing a page
    expect(screen.getByTestId("knowledge-rail-new-menu")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    const editor = screen.getByLabelText(/Page content editor/i) as HTMLTextAreaElement;
    fireEvent.change(editor, {
      target: { value: "Review TINA architecture.\nShare tina notes.\nUpdate TINA roadmap." },
    });
    fireEvent.keyDown(editor, { key: "f", ctrlKey: true });
    const findBar = await screen.findByTestId("lucian-find-replace");
    const findInput = within(findBar).getByLabelText("Find");
    const replaceInput = within(findBar).getByLabelText("Replace with");

    fireEvent.change(findInput, { target: { value: "TINA" } });
    expect(findBar.textContent).toContain("1 / 3");
    expect(findBar.querySelector("mark")?.textContent).toBe("TINA");

    // Match case narrows from 3 matches to 2 uppercase matches
    fireEvent.click(within(findBar).getByRole("button", { name: "Match case" }));
    expect(findBar.textContent).toContain("1 / 2");

    // Single Replace replaces first uppercase match only
    fireEvent.change(replaceInput, { target: { value: "MeetTINA" } });
    fireEvent.click(within(findBar).getByRole("button", { name: /^Replace$/i }));
    expect(editor.value).toBe("Review MeetTINA architecture.\nShare tina notes.\nUpdate TINA roadmap.");

    // Turn Match case off and Replace all remaining matches
    fireEvent.click(within(findBar).getByRole("button", { name: "Match case" }));
    fireEvent.change(findInput, { target: { value: "tina" } });
    fireEvent.change(replaceInput, { target: { value: "Atlas" } });
    fireEvent.click(within(findBar).getByRole("button", { name: "Replace all" }));
    expect(editor.value).toBe("Review MeetAtlas architecture.\nShare Atlas notes.\nUpdate Atlas roadmap.");

    // Escape closes Find & Replace and refocuses editor
    fireEvent.keyDown(findBar, { key: "Escape" });
    expect(screen.queryByTestId("lucian-find-replace")).toBeNull();
    expect(document.activeElement).toBe(editor);
  });

  it("regression (Pkg B): keeps focus in #128 Find on Enter, advances Replace past self-containing match, preserves replaced status, caps upload concurrency <= 3 for 10 files, clears #032 on Escape/dragend, and sets inert on folded #075", async () => {
    const fallback = vi.mocked(fetch).getMockImplementation()!;
    let inFlight = 0;
    let maxInFlight = 0;
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = String(input);
      if (url.startsWith("/api/workspace/upload")) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const body = init?.body as FormData | undefined;
        const uploaded = body?.get("files") as File | null;
        const fname = uploaded?.name ?? "file.txt";
        return new Promise<Response>((resolve) => {
          window.setTimeout(() => {
            inFlight -= 1;
            resolve(Response.json({ files: [{ name: fname, path: `uploads/${fname}` }] }));
          }, 10);
        });
      }
      return fallback(input, init);
    });

    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });

    // P1 #5: Opening #475 New menu closes an open #037 Space Switcher so popovers never overlap
    const switcher = screen.getByTestId("lucian-space-switcher");
    fireEvent.click(within(switcher).getByRole("button", { name: /Switch space/i }));
    expect(switcher.className).toContain("is-open");
    const heroMenu = screen.getByTestId("knowledge-hero-new-menu");
    fireEvent.click(within(heroMenu).getByRole("button", { name: /^New page$/i }));
    expect(heroMenu.className).toContain("is-open");
    expect(switcher.className).not.toContain("is-open");
    fireEvent.keyDown(within(heroMenu).getByRole("menu"), { key: "Escape" });

    // P1 #4: #032 drop overlay clears cleanly on Escape or window dragend even if dragleave never fires
    const shell = heroMenu.closest("div[class*='shell']") as HTMLElement;
    fireEvent.dragEnter(shell, { dataTransfer: { types: ["Files"] } });
    expect(screen.getByTestId("lucian-upload-drop-overlay")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("lucian-upload-drop-overlay")).toBeNull();
    fireEvent.dragEnter(shell, { dataTransfer: { types: ["Files"] } });
    expect(screen.getByTestId("lucian-upload-drop-overlay")).toBeTruthy();
    fireEvent(window, new Event("dragend"));
    expect(screen.queryByTestId("lucian-upload-drop-overlay")).toBeNull();

    // P0 #2 + P1 #5: Dropping 10 files caps concurrency <= 3, retains all 10 tasks in #075, sets inert when folded, and auto-unfolds on next batch
    const tenFiles = Array.from({ length: 10 }, (_, idx) => new File([`body-${idx}`], `doc-${idx + 1}.txt`));
    fireEvent.drop(shell, { dataTransfer: { types: ["Files"], files: tenFiles } });
    const uploadPanel = await screen.findByTestId("lucian-upload-progress");
    await waitFor(() => {
      expect(uploadPanel.className).toContain("is-done");
      expect(uploadPanel.textContent).toContain("Uploaded 10 files");
    });
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);

    // Fold panel -> .u075-body gets aria-hidden & inert; dropping a new file auto-unfolds panel
    fireEvent.click(within(uploadPanel).getByRole("button", { name: /Uploaded 10 files/i }));
    expect(uploadPanel.className).toContain("is-fold");
    const panelBody = uploadPanel.querySelector<HTMLElement>(".u075-body")!;
    expect(panelBody.getAttribute("aria-hidden")).toBe("true");
    expect(panelBody.hasAttribute("inert")).toBe(true);
    fireEvent.drop(shell, { dataTransfer: { types: ["Files"], files: [new File(["extra"], "extra.md")] } });
    await waitFor(() => {
      expect(uploadPanel.className).not.toContain("is-fold");
    });

    // P0 #1 + P1 #3 + P2 #6: #128 Find & Replace keeps focus on Enter, does not pop #140, advances Replace past self-containing replacement, preserves status, and refocuses on 2nd Ctrl+F
    fireEvent.click(screen.getAllByRole("button", { name: /Space Home/i })[0]);
    await screen.findByTestId("lucian-scroll-toc");
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    const editor = screen.getByLabelText(/Page content editor/i) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "Review TINA plan.\nShip TINA today." } });

    fireEvent.keyDown(editor, { key: "f", ctrlKey: true });
    const findBar = await screen.findByTestId("lucian-find-replace");
    const findInput = within(findBar).getByLabelText("Find") as HTMLInputElement;
    const replaceInput = within(findBar).getByLabelText("Replace with") as HTMLInputElement;
    fireEvent.change(findInput, { target: { value: "TINA" } });
    findInput.focus();

    // Pressing Enter cycles 1/2 -> 2/2 while keeping focus on findInput and NOT triggering #140 formatting bar
    fireEvent.keyDown(findInput, { key: "Enter" });
    expect(document.activeElement).toBe(findInput);
    expect(findBar.textContent).toContain("2 / 2");
    expect(screen.getByTestId("lucian-selection-formatting").className).not.toContain("is-on");
    fireEvent.keyDown(findInput, { key: "Enter" });
    expect(findBar.textContent).toContain("1 / 2");
    expect(editor.value).toBe("Review TINA plan.\nShip TINA today.");

    // Single Replace "TINA" -> "MeetTINA" twice replaces BOTH occurrences (never "MeetMeetTINA") & preserves "1 replaced" status
    fireEvent.change(replaceInput, { target: { value: "MeetTINA" } });
    const replaceBtn = within(findBar).getByRole("button", { name: /^Replace$/i });
    fireEvent.click(replaceBtn);
    expect(editor.value).toBe("Review MeetTINA plan.\nShip TINA today.");
    expect(within(findBar).getByRole("status").textContent).toBe("1 replaced");
    fireEvent.click(replaceBtn);
    expect(editor.value).toBe("Review MeetTINA plan.\nShip MeetTINA today.");

    // P2 #6: Focusing editor then pressing Ctrl+F while Find bar is already open refocuses Find input
    editor.focus();
    expect(document.activeElement).toBe(editor);
    fireEvent.keyDown(editor, { key: "f", ctrlKey: true });
    expect(document.activeElement).toBe(findInput);
  });

  it("delivers Lucian Package C2 (#269 type-name delete confirm, #271 filterable activity changelog, #008 copy invite check, #433 stretchy switches & graph checkboxes)", async () => {
    const fallback = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes("/api/workspace/git") && !url.includes("git-remote-status") && !url.includes("git-token") && !url.includes("git/show")) {
        return Promise.resolve(
          Response.json({
            branch: "main",
            changes: [],
            commits: [
              { sha: "1111111aaa", msg: "Synthesize weekly recap", when: "1m ago", kind: "system", files: ["README.md"] },
              { sha: "2222222bbb", msg: "Update product roadmap", when: "8m ago", kind: "you", files: ["kg/entities/project/tina.md"] },
              { sha: "3333333ccc", msg: "Review design specs", when: "2h ago", kind: "member", author: "Linh", files: ["kg/entities/person/alice.md"] },
            ],
          }),
        );
      }
      if (url.includes("/api/workspace/invites") || url.includes("/invite")) {
        return Promise.resolve(Response.json({ token: "tok_abc123" }));
      }
      if (url.includes("/api/workspace/members")) {
        return Promise.resolve(Response.json({ members: [{ subject: "42", role: "owner", email: "me@acme.test" }] }));
      }
      return fallback(input, init);
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });

    // 1. Switch to Team Alpha (shared owner space) and open Activity & Settings
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Team Alpha/i }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Team Alpha" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Activity & Settings/i }));

    // 2. #433 Stretchy switches for both "Developer view" and "Let Tina read this space"
    const devSwitch = screen.getByRole("switch", { name: /Developer view/i });
    const mountSwitch = await screen.findByRole("switch", { name: "Let Tina read this space" });
    expect(devSwitch.className).toContain("u433-in");
    expect(mountSwitch.className).toContain("u433-in");

    // 3. #008 Share invite link copy turns into "Copied" check state
    fireEvent.click(screen.getByRole("button", { name: /Create share link/i }));
    const copyInviteBtn = await screen.findByRole("button", { name: /Copy invite/i });
    fireEvent.click(copyInviteBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining("?invite=tok_abc123"));
      expect(screen.getByRole("button", { name: /^Copied$/i })).toBeTruthy();
    });

    // 4. #271 Filterable activity changelog: Latest dot, All/You/Tina AI/Team radio filter + arrow key roving
    const changelog = screen.getByTestId("lucian-activity-changelog");
    expect(changelog.querySelector(".u271-dt.is-new")).toBeTruthy();
    const filterGroup = within(changelog).getByRole("radiogroup", { name: "Filter activity by author" });
    const allRadio = within(filterGroup).getByRole("radio", { name: /All/i });
    const tinaRadio = within(filterGroup).getByRole("radio", { name: /Tina AI/i });
    const teamRadio = within(filterGroup).getByRole("radio", { name: /Team/i });
    expect(allRadio.getAttribute("aria-checked")).toBe("true");

    // Click Tina AI -> folds non-matching entries (You & Team become aria-hidden + inert)
    fireEvent.click(tinaRadio);
    expect(tinaRadio.getAttribute("aria-checked")).toBe("true");
    const entries = Array.from(changelog.querySelectorAll<HTMLElement>(".u271-en"));
    expect(entries.length).toBe(3);
    expect(entries[0].className).not.toContain("is-off");
    expect(entries[1].className).toContain("is-off");
    expect(entries[2].className).toContain("is-off");

    // ArrowRight moves filter cleanly from Tina AI -> Team
    fireEvent.keyDown(tinaRadio, { key: "ArrowRight" });
    expect(teamRadio.getAttribute("aria-checked")).toBe("true");
    expect(entries[2].className).not.toContain("is-off");
    expect(entries[0].className).toContain("is-off");

    // 5. #269 Type-the-name delete confirmation: per-character prefix highlight + full-match unlock
    const dangerZone = screen.getByLabelText("Danger Zone");
    fireEvent.click(within(dangerZone).getByRole("button", { name: /Delete space/i }));
    const delDialog = await screen.findByRole("dialog", { name: /Delete Team Alpha/i });
    const typeConfirm = within(delDialog).getByTestId("lucian-type-name-confirm");
    const previewChars = () => Array.from(typeConfirm.querySelectorAll<HTMLSpanElement>(".u269-nm span"));
    const confirmInput = within(delDialog).getByLabelText("Confirm space name");
    const deleteBtn = within(delDialog).getByRole("button", { name: /Permanently delete/i }) as HTMLButtonElement;

    expect(deleteBtn.disabled).toBe(true);
    fireEvent.change(confirmInput, { target: { value: "team" } });
    expect(previewChars().filter((s) => s.className.includes("is-ok")).length).toBe(4);
    expect(deleteBtn.disabled).toBe(true);

    fireEvent.change(confirmInput, { target: { value: "team alpha" } });
    expect(previewChars().filter((s) => s.className.includes("is-ok")).length).toBe("Team Alpha".length);
    expect(deleteBtn.disabled).toBe(false);
    fireEvent.click(within(delDialog).getByRole("button", { name: /Cancel/i }));

    // 6. #433 Bouncing SVG checkboxes inside Connections Map Display popover
    fireEvent.click(screen.getByRole("button", { name: /Connections Map/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^Display$/i }));
    const displayDialog = screen.getByRole("dialog", { name: /Graph display settings/i });
    const showTagsCheckbox = within(displayDialog).getByLabelText("Show #tags");
    expect(showTagsCheckbox.className).toContain("u433-in");
    expect(displayDialog.querySelectorAll(".u433-cb").length).toBeGreaterThanOrEqual(5);
  });

  it("delivers Hallmark + Lucian Package 1 in Activity & Settings (Danger Zone at bottom, 4 Activity states, no middle-dots, #433 Private repository checkbox)", async () => {
    const fallback = vi.mocked(fetch).getMockImplementation()!;
    let gitCall = 0;
    let resolveFirstGit!: (res: Response) => void;
    const firstGitPending = new Promise<Response>((resolve) => {
      resolveFirstGit = resolve;
    });

    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes("/api/workspace/git-remote-status")) {
        return Promise.resolve(
          Response.json({ has_home: false, remote: "origin", url: null, branch: "main", tracked: false, ahead: 0, behind: 0 }),
        );
      }
      if (url.includes("/api/workspace/git") && !url.includes("git-remote-status") && !url.includes("git-token") && !url.includes("git/show")) {
        gitCall += 1;
        if (gitCall === 1) return firstGitPending; // 1st call: loading -> resolves to 500 error
        if (gitCall === 2) return Promise.resolve(Response.json({ branch: "main", changes: [], commits: [] })); // 2nd call: empty
        return Promise.resolve(
          Response.json({
            branch: "main",
            changes: [],
            commits: [{ sha: "abcdef1234", msg: "Ship Hallmark polish", when: "2m ago", kind: "you", files: ["README.md"] }],
          }),
        );
      }
      return fallback(input, init);
    });

    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });

    // Switch to Team Alpha so Danger Zone (not just protected personal notice) is rendered
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Team Alpha/i }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Team Alpha" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Activity & Settings/i }));

    // 1. IA order: Recent Activity & GitHub Sync precede Danger Zone at the bottom of the page
    const recentSection = screen.getByLabelText("Recent Activity");
    const githubSection = screen.getByLabelText("GitHub Sync");
    const dangerSection = screen.getByLabelText("Danger Zone");
    expect(Boolean(recentSection.compareDocumentPosition(githubSection) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(githubSection.compareDocumentPosition(dangerSection) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    // 2. State 1 (Loading): #439 skeleton list appears while /api/workspace/git is pending
    expect(within(recentSection).getByTestId("lucian-skeleton-list")).toBeTruthy();

    // 3. State 2 (Error): rejecting /api/workspace/git renders inline error + Retry button
    resolveFirstGit(Response.json({ detail: "Git store unreachable" }, { status: 500 }));
    const errBox = await within(recentSection).findByTestId("activity-error-state");
    expect(errBox.textContent).toContain("Unable to load activity history");

    // 4. State 3 (Empty): clicking Retry loads empty commits -> #440 LucianEmptyState with CTA
    fireEvent.click(within(errBox).getByRole("button", { name: /Retry/i }));
    const emptyBox = await within(recentSection).findByTestId("activity-empty-state");
    expect(emptyBox.textContent).toContain("No saved updates yet");
    expect(within(emptyBox).getByRole("button", { name: "Create a page" })).toBeTruthy();

    // 5. State 4 (Full): clicking Refresh loads timeline without middle-dot before timestamp
    fireEvent.click(within(recentSection).getByRole("button", { name: /^Refresh$/i }));
    await waitFor(() => {
      expect(within(recentSection).getByText("Ship Hallmark polish")).toBeTruthy();
    });
    const whenEl = recentSection.querySelector("time.u271-when");
    expect(whenEl?.textContent).toBe("2m ago");
    expect(whenEl?.textContent).not.toContain("·");

    // 6. GitHub Sync heading has no middle-dot and uses #433 LucianCheckbox for Private repository
    const syncToggleBtn = within(githubSection).getByRole("button", { name: /GitHub Sync/i });
    expect(syncToggleBtn.textContent).not.toContain("·");
    fireEvent.click(syncToggleBtn);
    const privCheckbox = within(githubSection).getByLabelText("Private repository") as HTMLInputElement;
    expect(privCheckbox.className).toContain("u433-in");
    expect(privCheckbox.checked).toBe(true);
    fireEvent.click(privCheckbox);
    expect(privCheckbox.checked).toBe(false);
  });

  it("regression (Pkg 1 review 5 P1 + 3 P2): preserves timeline on Refresh error, resets #271 filter & discards stale git response across spaces, trims pasted #269 name, honors clipboard failure, exposes valid GitHub Sync ARIA, retries failed diff, and sets is-last-vis/data-single", async () => {
    const fallback = vi.mocked(fetch).getMockImplementation()!;
    let alphaGitCalls = 0;
    let diffCalls = 0;
    let resolveSlowAlphaGit!: (res: Response) => void;

    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes("/api/workspace/git/show")) {
        diffCalls += 1;
        if (diffCalls === 1) {
          return Promise.resolve(Response.json({ detail: "Diff timeout" }, { status: 503 }));
        }
        return Promise.resolve(Response.json({ sha: "aaa1111", diff: "@@ -1 +1 @@\n+recovered line" }));
      }
      if (url.includes("/api/workspace/git") && !url.includes("git-remote-status") && !url.includes("git-token")) {
        if (url.includes("slug=team-alpha")) {
          alphaGitCalls += 1;
          if (alphaGitCalls === 1) {
            return Promise.resolve(
              Response.json({
                branch: "main",
                changes: [],
                commits: [
                  { sha: "aaa1111", msg: "Alpha team commit", when: "3m ago", kind: "member", author: "Linh", files: ["README.md"] },
                  { sha: "bbb2222", msg: "Alpha personal edit", when: "10m ago", kind: "you", files: ["README.md"] },
                ],
              }),
            );
          }
          if (alphaGitCalls === 2) {
            return Promise.resolve(Response.json({ detail: "Temporary refresh outage" }, { status: 500 }));
          }
          return new Promise<Response>((resolve) => {
            resolveSlowAlphaGit = resolve;
          });
        }
        return Promise.resolve(
          Response.json({
            branch: "main",
            changes: [],
            commits: [{ sha: "ccc3333", msg: "My Space fresh commit", when: "1m ago", kind: "you", files: ["README.md"] }],
          }),
        );
      }
      if (url.includes("/api/workspace/invites")) {
        return Promise.resolve(Response.json({ token: "tok_clipfail" }));
      }
      if (url.includes("/api/workspace/members")) {
        return Promise.resolve(Response.json({ members: [{ subject: "42", role: "owner", email: "me@acme.test" }] }));
      }
      return fallback(input, init);
    });

    // Reject clipboard API to test P1 #5 (no fake "Copied")
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("NotAllowedError")) },
      configurable: true,
    });

    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });

    // Switch to Team Alpha and open Activity & Settings
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Team Alpha/i }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Team Alpha" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Activity & Settings/i }));

    const recentSection = screen.getByLabelText("Recent Activity");
    await waitFor(() => {
      expect(within(recentSection).getByText("Alpha team commit")).toBeTruthy();
    });

    // P2 #8: Filtering to Team leaves 1 visible entry -> sets data-single="true" & is-last-vis
    const changelog = within(recentSection).getByTestId("lucian-activity-changelog");
    fireEvent.click(within(changelog).getByRole("radio", { name: /Team/i }));
    const timeline = changelog.querySelector(".u271-tl")!;
    expect(timeline.getAttribute("data-single")).toBe("true");
    const entryEls = Array.from(changelog.querySelectorAll<HTMLElement>(".u271-en"));
    expect(entryEls[0].className).toContain("is-last-vis");
    expect(entryEls[1].className).toContain("is-off");

    // P2 #7: Diff fetch failure renders Retry diff without caching error permanently, and Retry recovers
    fireEvent.click(within(recentSection).getByRole("button", { name: /Alpha team commit/i }));
    fireEvent.click(within(recentSection).getByRole("button", { name: /Show technical diff/i }));
    const diffErr = await within(recentSection).findByTestId("activity-diff-error");
    fireEvent.click(within(diffErr).getByRole("button", { name: /Retry diff/i }));
    await waitFor(() => {
      expect(within(recentSection).getByText(/\+recovered line/)).toBeTruthy();
    });

    // P1 #2: Failed Refresh keeps existing commits visible & renders inline activity-refresh-error
    fireEvent.click(within(recentSection).getByRole("button", { name: /^Refresh$/i }));
    expect(await within(recentSection).findByTestId("activity-refresh-error")).toBeTruthy();
    expect(within(recentSection).getByText("Alpha team commit")).toBeTruthy();

    // P1 #5: Clipboard failure does NOT flip #008 to "Copied" and surfaces an error alert
    fireEvent.click(screen.getByRole("button", { name: /Create share link/i }));
    const copyBtn = await screen.findByRole("button", { name: /Copy invite/i });
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(screen.getByText(/Could not copy automatically/i)).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /^Copied$/i })).toBeNull();

    // P2 #6: GitHub Sync accordion button lives inside <h3> (not wrapping heading/p) and wires aria-controls
    const githubSection = screen.getByLabelText("GitHub Sync");
    const syncBtn = within(githubSection).getByRole("button", { name: /GitHub Sync/i });
    expect(syncBtn.closest("h3")).toBeTruthy();
    expect(syncBtn.querySelector("h3, p")).toBeNull();
    expect(syncBtn.getAttribute("aria-controls")).toBe("github-sync-panel");
    fireEvent.click(syncBtn);
    expect(document.getElementById("github-sync-panel")).toBeTruthy();

    // P1 #4: Pasting " Team Alpha " (leading/trailing spaces) into #269 lights up all 10 chars & unlocks delete
    const dangerSection = screen.getByLabelText("Danger Zone");
    fireEvent.click(within(dangerSection).getByRole("button", { name: /Delete space/i }));
    const delDialog = await screen.findByRole("dialog", { name: /Delete Team Alpha/i });
    const confirmInput = within(delDialog).getByLabelText("Confirm space name");
    fireEvent.change(confirmInput, { target: { value: " Team Alpha " } });
    const okChars = delDialog.querySelectorAll(".u269-nm span.is-ok");
    expect(okChars.length).toBe("Team Alpha".length);
    expect((within(delDialog).getByRole("button", { name: /Permanently delete/i }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(within(delDialog).getByRole("button", { name: /Cancel/i }));

    // P1 #1 & #3: Trigger a slow Refresh on Team Alpha, switch to My Space and open Activity & Settings ->
    // filter resets to All, and resolving the stale Team Alpha response afterwards never overwrites My Space commits!
    fireEvent.click(within(recentSection).getByRole("button", { name: /^Refresh$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Switch space/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /My Space/i }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Activity & Settings/i }));
    await waitFor(() => {
      expect(within(screen.getByLabelText("Recent Activity")).getByText("My Space fresh commit")).toBeTruthy();
    });
    const myChangelog = within(screen.getByLabelText("Recent Activity")).getByTestId("lucian-activity-changelog");
    expect(within(myChangelog).getByRole("radio", { name: /All/i }).getAttribute("aria-checked")).toBe("true");
    resolveSlowAlphaGit(
      Response.json({
        branch: "main",
        changes: [],
        commits: [{ sha: "stale999", msg: "Stale Alpha leak", when: "9m ago", kind: "member", files: [] }],
      }),
    );
    await new Promise((r) => window.setTimeout(r, 20));
    expect(screen.queryByText("Stale Alpha leak")).toBeNull();
    expect(within(screen.getByLabelText("Recent Activity")).getByText("My Space fresh commit")).toBeTruthy();
  });

  it("renders uiarc TreeView in both Normal library mode and Developer raw file mode with keyboard nav and synced selection", async () => {
    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });

    // Normal mode: role="tree" with topic category folders and child pages
    const normalTree = screen.getByRole("tree", { name: "Knowledge library" });
    const peopleFolder = within(normalTree).getByRole("treeitem", { name: "People" });
    const aliceItem = within(normalTree).getByRole("treeitem", { name: "Alice" });
    expect(peopleFolder.getAttribute("aria-expanded")).toBe("true");
    expect(aliceItem.getAttribute("aria-level")).toBe("2");

    // Collapse People via ArrowLeft, then open Alice via Overview card -> auto-re-expands People & selects Alice
    peopleFolder.focus();
    fireEvent.keyDown(peopleFolder, { key: "ArrowLeft" });
    expect(peopleFolder.getAttribute("aria-expanded")).toBe("false");
    await waitFor(() => {
      expect(within(normalTree).queryByRole("treeitem", { name: "Alice" })).toBeNull();
    });

    const library = screen.getByRole("region", { name: "Documents" });
    fireEvent.click(within(library).getByRole("button", { name: "Alice" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Alice Nguyen" })).toBeTruthy();
      expect(within(normalTree).getByRole("treeitem", { name: "People" }).getAttribute("aria-expanded")).toBe("true");
      expect(within(normalTree).getByRole("treeitem", { name: "Alice Nguyen" }).getAttribute("aria-selected")).toBe("true");
    });

    // Keyboard ArrowDown / Enter opens another page directly from the tree
    const pagesFolder = within(normalTree).getByRole("treeitem", { name: "Pages & Notes" });
    pagesFolder.focus();
    fireEvent.keyDown(pagesFolder, { key: "ArrowDown" });
    const firstPage = document.activeElement as HTMLElement;
    expect(firstPage.getAttribute("role")).toBe("treeitem");
    fireEvent.keyDown(firstPage, { key: "Enter" });
    await waitFor(() => {
      expect(firstPage.getAttribute("aria-selected")).toBe("true");
    });

    // Developer view: swaps cleanly to nested raw file tree with auto-expanded ancestors & synced selection
    fireEvent.click(screen.getByRole("switch", { name: /Developer view/i }));
    const devTree = await screen.findByRole("tree", { name: "Raw workspace files" });
    const kgFolder = within(devTree).getByRole("treeitem", { name: "kg" });
    expect(kgFolder.getAttribute("aria-expanded")).toBe("true");
    expect(within(devTree).getByRole("treeitem", { name: "CLAUDE.md" })).toBeTruthy();

    // Selecting alice.md via keyboard in Developer tree updates selected doc and aria-selected
    const aliceRaw = within(devTree).getByRole("treeitem", { name: "alice.md" });
    aliceRaw.focus();
    fireEvent.keyDown(aliceRaw, { key: "Enter" });
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Alice Nguyen" })).toBeTruthy();
      expect(within(devTree).getByRole("treeitem", { name: "alice.md" }).getAttribute("aria-selected")).toBe("true");
    });
  });

  it("lets users collapse and reopen the Connections Map inspector and auto-collapses it when Ask Tina opens", async () => {
    render(<KnowledgeView onAskTina={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "My Space" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Connections Map/i }));
    await waitFor(() => {
      expect(screen.getByRole("complementary", { name: "Selected item details" })).toBeTruthy();
      expect(screen.getByRole("button", { name: /Alice Nguyen \(Person\)/i })).toBeTruthy();
    });

    // Select Alice Nguyen so the floating reveal pill displays her name when collapsed
    fireEvent.click(screen.getByRole("button", { name: /Alice Nguyen \(Person\)/i }));
    const inspector = screen.getByRole("complementary", { name: "Selected item details" });
    expect(within(inspector).getByRole("heading", { name: "Alice Nguyen" })).toBeTruthy();

    // Category filter lives in the bottom floating legend and surfaces a removable active chip in the compact toolbar
    const legend = screen.getByLabelText("Node categories legend");
    fireEvent.click(within(legend).getByRole("button", { name: /People/i }));
    const clearPeopleChip = screen.getByRole("button", { name: "Clear People filter" });
    expect(clearPeopleChip).toBeTruthy();
    fireEvent.click(clearPeopleChip);
    expect(screen.queryByRole("button", { name: "Clear People filter" })).toBeNull();

    // Zoom & stats live in the floating bottom-right HUD
    const zoomHud = screen.getByRole("group", { name: "Map zoom and stats" });
    expect(within(zoomHud).getByText(/stars ·/i)).toBeTruthy();

    // Close via header × button -> inspector hides, floating reveal pill shows Alice Nguyen
    fireEvent.click(within(inspector).getByRole("button", { name: "Close item details" }));
    expect(screen.queryByRole("complementary", { name: "Selected item details" })).toBeNull();
    const toolbarToggle = screen.getByRole("button", { name: "Show item details" });
    expect(toolbarToggle.getAttribute("aria-expanded")).toBe("false");
    const revealPill = screen.getByRole("button", { name: "Open details for Alice Nguyen" });
    expect(revealPill).toBeTruthy();

    // Re-open via floating reveal pill
    fireEvent.click(revealPill);
    expect(screen.getByRole("complementary", { name: "Selected item details" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Hide item details" }).getAttribute("aria-expanded")).toBe("true");

    // Opening Ask Tina drawer auto-collapses the inspector to keep the canvas uncluttered
    const headerAskBtn = screen
      .getAllByRole("button", { name: /^Ask Tina$/i })
      .find((el) => el.hasAttribute("aria-pressed"));
    expect(headerAskBtn).toBeTruthy();
    fireEvent.click(headerAskBtn!);
    await waitFor(() => {
      expect(screen.queryByRole("complementary", { name: "Selected item details" })).toBeNull();
      expect(screen.getByRole("button", { name: "Open details for Alice Nguyen" })).toBeTruthy();
    });

    // Closing Ask Tina restores the inspector automatically when user did not manually override
    fireEvent.click(headerAskBtn!);
    await waitFor(() => {
      expect(screen.getByRole("complementary", { name: "Selected item details" })).toBeTruthy();
    });

    // Clicking Ask Tina inside the inspector opens Ask Tina AND auto-collapses the inspector
    const inspectorNow = screen.getByRole("complementary", { name: "Selected item details" });
    fireEvent.click(within(inspectorNow).getByRole("button", { name: /^Ask Tina$/i }));
    await waitFor(() => {
      expect(headerAskBtn!.getAttribute("aria-pressed")).toBe("true");
      expect(screen.queryByRole("complementary", { name: "Selected item details" })).toBeNull();
    });

    // User can still manually reopen the inspector while Ask Tina is open
    fireEvent.click(screen.getByRole("button", { name: "Show item details" }));
    expect(screen.getByRole("complementary", { name: "Selected item details" })).toBeTruthy();

    // And manually closing it while Ask Tina is open keeps it closed when Ask Tina closes
    fireEvent.click(screen.getByRole("button", { name: "Hide item details" }));
    expect(screen.queryByRole("complementary", { name: "Selected item details" })).toBeNull();
    fireEvent.click(headerAskBtn!);
    await waitFor(() => {
      expect(headerAskBtn!.getAttribute("aria-pressed")).toBe("false");
    });
    expect(screen.queryByRole("complementary", { name: "Selected item details" })).toBeNull();
  });

  it("tracks scroll position in LucianScrollToc for async-mounted headings and [data-md-heading] fallbacks", async () => {
    const scEl = document.createElement("div");
    const contentEl = document.createElement("div");
    contentEl.innerHTML = "<div>rendering…</div>";
    scEl.appendChild(contentEl);
    document.body.appendChild(scEl);

    try {
      let currentScrollTop = 0;
      Object.defineProperty(scEl, "scrollTop", {
        get: () => currentScrollTop,
        set: (v: number) => {
          currentScrollTop = v;
        },
        configurable: true,
      });
      Object.defineProperty(scEl, "clientHeight", { value: 600, configurable: true });
      Object.defineProperty(scEl, "scrollHeight", { value: 2200, configurable: true });
      scEl.getBoundingClientRect = () =>
        ({ top: 100, bottom: 700, left: 0, right: 800, width: 800, height: 600, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;

      const headings = [
        { text: "Intro", level: 2 },
        { text: "Discovery loop", level: 2 },
        { text: "Done", level: 2 },
      ];
      const scRef = { current: scEl };
      const contentRef = { current: contentEl };

      const { unmount } = render(
        <LucianScrollToc
          headings={headings}
          scrollContainerRef={scRef}
          contentRef={contentRef}
          docKey="guide.md"
          onSelectHeading={vi.fn()}
        />,
      );

      const tocNav = screen.getByTestId("lucian-scroll-toc");
      const listItems = tocNav.querySelectorAll("li:not(.u275-mk)");
      listItems.forEach((li, idx) => {
        Object.defineProperty(li, "offsetTop", { value: idx * 32, configurable: true });
        Object.defineProperty(li, "offsetHeight", { value: 28, configurable: true });
      });

      // Simulate async MdxDoc / Markdown fallback finishing compilation with [data-md-heading] nodes
      contentEl.innerHTML =
        '<div data-md-heading="2">Intro</div><div data-md-heading="2">Discovery loop</div><div data-md-heading="2">Done</div>';
      const headingEls = Array.from(contentEl.querySelectorAll<HTMLElement>("[data-md-heading]"));
      const sectionTops = [0, 800, 1850];
      headingEls.forEach((el, idx) => {
        el.getBoundingClientRect = () =>
          ({
            top: 100 + sectionTops[idx] - currentScrollTop,
            bottom: 130 + sectionTops[idx] - currentScrollTop,
            left: 0,
            right: 600,
            width: 600,
            height: 30,
            x: 0,
            y: 100 + sectionTops[idx] - currentScrollTop,
            toJSON: () => ({}),
          }) as DOMRect;
      });

      // Scroll into middle section -> active button & marker move down to "Discovery loop"
      currentScrollTop = 820;
      fireEvent.scroll(scEl);
      await waitFor(() => {
        expect(within(tocNav).getByRole("button", { name: "Discovery loop" }).getAttribute("aria-current")).toBe("true");
      });
      const marker = tocNav.querySelector<HTMLElement>(".u275-mk")!;
      expect(marker.style.transform).toBe("translateY(32px)");

      // Scroll to very bottom -> active button & marker move all the way to "Done"
      currentScrollTop = 1600;
      fireEvent.scroll(scEl);
      await waitFor(() => {
        expect(within(tocNav).getByRole("button", { name: "Done" }).getAttribute("aria-current")).toBe("true");
      });
      expect(marker.style.transform).toBe("translateY(64px)");

      unmount();
    } finally {
      scEl.remove();
    }
  });
});
