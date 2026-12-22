import { describe, expect, it } from "vitest";
import { buildFollowUpSuggestions, buildFollowUpSuggestionsForMessages } from "../copilotSuggestions";

describe("Smart follow-up suggestions (Gói 1 + 2 + 3)", () => {
  it("uses real task_list counts and skips empty overdue loops (Gói 1)", () => {
    const overdue = buildFollowUpSuggestions({
      lang: "vi",
      lastPayload: {
        kind: "task_list",
        version: 1,
        workspace: "personal",
        total: 3,
        truncated: false,
        items: [
          { id: "1", path: "kg/entities/task/1.md", workspace: "personal", title: "A", status: "open", done: false, overdue: true },
          { id: "2", path: "kg/entities/task/2.md", workspace: "personal", title: "B", status: "open", done: false, overdue: true },
          { id: "3", path: "kg/entities/task/3.md", workspace: "personal", title: "C", status: "done", done: true },
        ],
      },
    });
    expect(overdue[0]?.title).toBe("Xử lý 2 task quá hạn");
    expect(overdue.some((s) => s.title === "Task quá hạn")).toBe(false);

    const highOnly = buildFollowUpSuggestions({
      lang: "en",
      lastPayload: {
        kind: "task_list",
        version: 1,
        workspace: "personal",
        total: 1,
        truncated: false,
        items: [
          { id: "1", path: "kg/entities/task/1.md", workspace: "personal", title: "Ship API", status: "open", done: false, priority: "high" },
        ],
      },
    });
    expect(highOnly[0]?.title).toBe("Focus 1 high-priority");
    expect(highOnly.some((s) => /overdue/i.test(s.title))).toBe(false);

    const allDone = buildFollowUpSuggestions({
      lang: "vi",
      lastPayload: {
        kind: "task_list",
        version: 1,
        workspace: "personal",
        total: 1,
        truncated: false,
        items: [
          { id: "1", path: "kg/entities/task/1.md", workspace: "personal", title: "Done", status: "done", done: true },
        ],
      },
    });
    expect(allDone[0]?.title).toBe("Tóm tắt họp gần nhất");
    expect(allDone.some((s) => /quá hạn/i.test(s.title))).toBe(false);
  });

  it("uses meeting_list action_item_count/has_summary and omits empty action sync", () => {
    const withItems = buildFollowUpSuggestions({
      lang: "vi",
      lastPayload: {
        kind: "meeting_list",
        version: 1,
        total: 1,
        truncated: false,
        items: [
          {
            meeting_id: 96,
            title: "Sprint Sync",
            status: "completed",
            platform: "google_meet",
            shared: false,
            has_summary: true,
            action_item_count: 3,
            decision_count: 2,
          },
        ],
      },
    });
    expect(withItems[0]?.title).toBe("Tóm tắt #96");
    expect(withItems[1]?.title).toBe("Đồng bộ 3 mục (#96)");

    // Read-only omits sync preview
    const readOnly = buildFollowUpSuggestions({
      lang: "vi",
      isReadOnly: true,
      lastPayload: {
        kind: "meeting_list",
        version: 1,
        total: 1,
        truncated: false,
        items: [
          {
            meeting_id: 96,
            title: "Sprint Sync",
            status: "completed",
            platform: "google_meet",
            shared: false,
            has_summary: true,
            action_item_count: 3,
            decision_count: 2,
          },
        ],
      },
    });
    expect(readOnly.some((s) => s.title.includes("Đồng bộ"))).toBe(false);

    // 0 action items -> never offers dead sync preview
    const zeroActions = buildFollowUpSuggestions({
      lang: "en",
      lastPayload: {
        kind: "meeting_action_items",
        version: 1,
        meeting_id: 96,
        title: "Empty Sync",
        shared: false,
        truncated: false,
        items: [],
      },
    });
    expect(zeroActions.some((s) => /sync/i.test(s.title))).toBe(false);
    expect(zeroActions[0]?.title).toBe("Decisions in #96");
  });

  it("filters echoes of recent user prompts", () => {
    const sugs = buildFollowUpSuggestionsForMessages({
      messages: [
        { role: "user", text: "Liệt kê các công việc đang mở của tôi." },
        {
          role: "agent",
          text: "Here are your meetings.",
          toolSteps: [
            {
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
                    title: "Sync",
                    status: "completed",
                    platform: "google_meet",
                    shared: false,
                    has_summary: false,
                    action_item_count: 0,
                    decision_count: 0,
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(sugs.some((s) => s.title === "Xem task đang mở")).toBe(false);
    expect(sugs.some((s) => s.title === "Tóm tắt #96")).toBe(true);
  });

  it("adds smart follow-ups for /research, /council, and OpenUI Canvas while respecting isReadOnly and errors (Gói 2)", () => {
    const researchVi = buildFollowUpSuggestionsForMessages({
      messages: [
        { role: "user", text: "/research So sánh OTel vs Langfuse 2026" },
        { role: "agent", text: "Đã lưu tại @file: notes/research/2026-12-22-a7462ed28e0e.md." },
      ],
    });
    expect(researchVi.map((s) => s.title)).toEqual([
      "Phản biện bằng /council",
      "Tạo checklist triển khai",
      "Lịch theo dõi cập nhật",
    ]);
    expect(researchVi[0]?.message).toContain("OTel vs Langfuse");

    const researchRo = buildFollowUpSuggestionsForMessages({
      isReadOnly: true,
      messages: [
        { role: "user", text: "/research Compare OTel vs Langfuse" },
        { role: "agent", text: "Saved at @file: notes/research/2026-12-22-a7462ed28e0e.md." },
      ],
    });
    expect(researchRo.some((s) => /checklist|routine|track/i.test(s.title))).toBe(false);
    expect(researchRo.some((s) => s.title === "Study flashcards" && s.message.startsWith("/widget "))).toBe(true);

    // Widget turns get tailored next-step pills
    const widgetVi = buildFollowUpSuggestionsForMessages({
      messages: [
        { role: "user", text: "/widget Máy tính chia tiền" },
        { role: "agent", text: "```openui-widget\nroot = Col([Title(\"Split\", \"lg\")])\n```" },
      ],
    });
    expect(widgetVi.map((s) => s.title)).toEqual([
      "Thêm điều khiển",
      "Tạo Flashcard ôn tập",
      "Tóm tắt Markdown thuần",
    ]);

    // Bare `/widget` with no valid fence, nested fence, or blocked fence must NOT trigger widget follow-ups
    expect(
      buildFollowUpSuggestionsForMessages({
        messages: [
          { role: "user", text: "/widget test" },
          { role: "agent", text: "Sorry, could not generate." },
        ],
      }),
    ).toEqual([]);
    expect(
      buildFollowUpSuggestionsForMessages({
        messages: [
          { role: "user", text: "How to write a widget?" },
          { role: "agent", text: "```markdown\n```openui-widget\nroot = Col([])\n```\n```" },
        ],
      }),
    ).toEqual([]);
    expect(
      buildFollowUpSuggestionsForMessages({
        messages: [
          { role: "user", text: "bad widget" },
          { role: "agent", text: '```openui-widget\nroot = Col([Query("x")])\n```' },
        ],
      }),
    ).toEqual([]);

    const councilEn = buildFollowUpSuggestionsForMessages({
      messages: [
        { role: "user", text: "/council Valkey vs Redis" },
        { role: "agent", text: "Recommendation ready." },
      ],
    });
    expect(councilEn[0]?.title).toBe("Save to Knowledge");

    // OpenUI Canvas already containing TaskChecklist omits duplicate checklist chip
    const canvasSugs = buildFollowUpSuggestionsForMessages({
      messages: [
        { role: "user", text: "/ui Sprint cockpit" },
        {
          role: "agent",
          text: '```openui\nroot = Canvas("Sprint", [cl])\ncl = TaskChecklist([TaskCheckItem("A", "kg/entities/task/a.md", false)])\n```',
        },
      ],
    });
    expect(canvasSugs.some((s) => /checklist/i.test(s.title))).toBe(false);
    expect(canvasSugs.some((s) => s.title.includes("/council"))).toBe(true);

    // Errored turns never show follow-ups
    expect(
      buildFollowUpSuggestionsForMessages({
        messages: [
          { role: "user", text: "/research test" },
          { role: "agent", text: "Failed", error: true },
        ],
      }),
    ).toEqual([]);
  });

  it("adapts phrasing per surface: meeting & knowledge (Gói 3)", () => {
    const meetingSugs = buildFollowUpSuggestions({
      surface: "meeting",
      lang: "vi",
      lastPayload: {
        kind: "meeting_list",
        version: 1,
        total: 1,
        truncated: false,
        items: [
          {
            meeting_id: 96,
            title: "Sync",
            status: "completed",
            platform: "google_meet",
            shared: false,
            has_summary: false,
            action_item_count: 0,
            decision_count: 0,
          },
        ],
      },
    });
    expect(meetingSugs.some((s) => s.title === "Mở Cuộc họp")).toBe(false);
    expect(meetingSugs.some((s) => s.title === "Tìm trong transcript")).toBe(true);

    const kbSugs = buildFollowUpSuggestions({
      surface: "knowledge",
      docPath: "notes/architecture.md",
      lang: "en",
      lastPayload: {
        kind: "entity_list",
        version: 1,
        workspace: "personal",
        total: 0,
        truncated: false,
        counts_by_type: {},
        items: [],
      },
    });
    expect(kbSugs.some((s) => s.title === "Open Knowledge Hub")).toBe(false);
    expect(kbSugs[0]?.title).toBe("Check backlinks");
    expect(kbSugs[0]?.message).toContain("notes/architecture.md");
  });
});
