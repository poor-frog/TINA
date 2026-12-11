import { describe, expect, it } from "vitest";
import { buildSmartFilterMatches, buildSmartTopics } from "../meetingSmartFilters";
import type { TranscriptLine } from "../../surfaces/meetingModel";

const line = (id: string, text: string, completed = true): TranscriptLine => ({
  id, t: "00:01", speaker: "Linh", text, completed,
});

describe("meeting Smart Search source matches", () => {
  it("combines evidence and bilingual text without counting drafts or stale IDs", () => {
    const question = line("1", "Ai sẽ gửi báo cáo?");
    const unpunctuated = line("2", "When can we ship");
    const task = line("3", "Linh sẽ gửi báo cáo.");
    const metric = line("4", "Tỷ lệ lỗi 2,3% và có 300 lượt đăng ký.");
    const pricing = line("5", "Gói tiêu chuẩn 500 USD/tháng.");
    const date = line("6", "Gặp lại thứ Sáu lúc 14:00.");
    const other = line("7", "Đang xem xét mục 42 trong roadmap.");
    const draft = line("8", "Giá $200, hẹn ngày mai?", false);
    const lines = [question, unpunctuated, task, metric, pricing, date, other, draft];
    const questionIds = new Set(["1", "2", "8", "missing"]);
    const taskIds = new Set(["3", "8", "missing"]);

    const post = buildSmartFilterMatches(lines, questionIds, taskIds, true);
    expect(post).toEqual({
      questions: new Set([question, unpunctuated]),
      tasks: new Set([task]),
      metrics: new Set([metric]),
      pricing: new Set([pricing]),
      dates: new Set([date]),
    });
    const live = buildSmartFilterMatches(lines, questionIds, taskIds, false);
    expect(live.questions).toEqual(post.questions);
    expect(live.tasks).toEqual(post.tasks);
    expect(live.metrics.size + live.pricing.size + live.dates.size).toBe(0);
  });

  it("groups confirmed evidence by chapter boundaries and merges matching processed notes", () => {
    const first = line("1", "We can start the launch in May.");
    const middle = line("2", "The launch schedule still needs review.");
    const second = line("3", "The estimate is 500 USD.");
    const noteSource = line("4", "The quote includes support.");
    const draft = line("5", "Draft", false);
    const topics = buildSmartTopics(
      [first, middle, second, noteSource, draft],
      [
        { id: "launch", chapter: "LAUNCH", text: middle.text, evidence: [{ segment_id: "2" }] },
        { id: "repeat", chapter: "Pricing", text: noteSource.text, evidence: [{ segment_id: "4" }, { segment_id: "5" }] },
        { id: "generic", chapter: "Live transcript", text: first.text, evidence: [{ segment_id: "1" }] },
        { id: "withdrawn", chapter: "Old label", text: middle.text, withdrawn: true, evidence: [{ segment_id: "2" }] },
      ],
      [
        { title: "Launch", summary: "Launch schedule", segment_id: "1" },
        { title: "Pricing", summary: "Package quote", segment_id: "3" },
      ],
    );
    expect([...topics]).toEqual([
      ["launch", { title: "Launch", lines: new Set([first, middle]) }],
      ["pricing", { title: "Pricing", lines: new Set([second, noteSource]) }],
    ]);
  });
});
