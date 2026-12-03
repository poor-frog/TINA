import { describe, expect, it } from "vitest";
import { parseWordListInput, planBatchReplace } from "../transcript-batch-replace";

describe("transcript batch replace & word list parsing", () => {
  it("matches Vietnamese Unicode whole-word boundaries without touching partial words", () => {
    const segments = [
      { segment_id: "s1", speaker: "Lan", text: "Ti na đang chạy thử ti na trên server.", revision: 0 },
      { segment_id: "s2", speaker: "Nam", text: "Không đụng tới tina hay ti năng.", revision: 1 },
      { segment_id: "s3", speaker: "Lan", text: "Hỏi ti na, rồi chốt luôn.", revision: 2 },
    ];
    const plan = planBatchReplace(segments, "ti na", "TINA", { wholeWord: true, matchCase: false });
    expect(plan.totalOccurrences).toBe(3);
    expect(plan.matches.map((m) => m.segment_id)).toEqual(["s1", "s3"]);
    expect(plan.matches[0].after).toBe("TINA đang chạy thử TINA trên server.");
    expect(plan.matches[1].after).toBe("Hỏi TINA, rồi chốt luôn.");
  });

  it("supports matchCase, substring mode, punctuation terms, and literal $ replacement safely", () => {
    const segments = [
      { segment_id: "s1", speaker: "Nam", text: "Dùng C++ và c++ giá 100.", revision: 0 },
      { segment_id: "s2", speaker: "Lan", text: "TiNaCloud đang bật.", revision: 0 },
    ];
    const cppPlan = planBatchReplace(segments, "C++", "Rust $& $1", { wholeWord: true, matchCase: true });
    expect(cppPlan.totalOccurrences).toBe(1);
    expect(cppPlan.matches[0].after).toBe("Dùng Rust $& $1 và c++ giá 100.");

    const subPlan = planBatchReplace(segments, "tina", "TINA", { wholeWord: false, matchCase: false });
    expect(subPlan.matches).toHaveLength(1);
    expect(subPlan.matches[0].after).toBe("TINACloud đang bật.");
  });

  it("parses multiline/comma Word List input, deduplicates case-insensitively, and enforces bounds", () => {
    const parsed = parseWordListInput("TINA, tina\nECS Fargate; Ti na -> TINA\na\n  Minh   Anh  ");
    expect(parsed).toEqual(["TINA", "ECS Fargate", "Ti na -> TINA", "Minh Anh"]);
  });

  it("normalizes Vietnamese NFD/NFC forms and counts matches without deleting when replace is empty", () => {
    const nfdText = "Bản ghi tiếng Việt".normalize("NFD");
    const nfcQuery = "tiếng".normalize("NFC");
    const segments = [{ segment_id: "s1", speaker: "Lan", text: nfdText, revision: 0 }];

    const countOnly = planBatchReplace(segments, nfcQuery, "", { wholeWord: true });
    expect(countOnly.totalOccurrences).toBe(1);
    expect(countOnly.matches[0].after).toBe(nfdText.normalize("NFC"));

    const replaced = planBatchReplace(segments, nfcQuery, "Tiếng", { wholeWord: true });
    expect(replaced.matches[0].after).toBe("Bản ghi Tiếng Việt");
  });
});
