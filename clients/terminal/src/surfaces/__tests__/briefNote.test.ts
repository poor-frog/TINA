import { describe, expect, it } from "vitest";
import {
  briefNotePath,
  extractBriefGoalAndAgenda,
  findBriefNote,
  hasPerMeetingBriefs,
  isExampleNote,
  stripYamlFrontmatter,
} from "../briefNote";

const TREE = [
  "README.md",
  "kg/entities/meeting/index.md",
  "kg/entities/meeting/2026-06-12-acme-intro.md",
  "kg/entities/meeting/2026-07-09-zenith-emerging-tech-sig.md",
  "kg/entities/person/jane-liu.md",
];

describe("findBriefNote", () => {
  it('uses the stable row-based path before guessing from titles', () => {
    const path = briefNotePath({ meetingId: '77' });
    expect(path).toBe('kg/entities/meeting/brief-row-77.md');
    expect(findBriefNote([...TREE, path], { meetingId: '77', title: 'Họp kế hoạch' })).toBe(path);
  });
  it('normalizes Vietnamese titles when locating legacy briefs', () => {
    expect(findBriefNote(['kg/entities/meeting/hop-ke-hoach.md'], { title: 'Họp kế hoạch' }))
      .toBe('kg/entities/meeting/hop-ke-hoach.md');
  });
  it('retains a row brief when a meeting link is added later', () => {
    expect(findBriefNote(['kg/entities/meeting/brief-row-77.md', 'kg/entities/meeting/brief-abc-defg-hij.md'],
      { meetingId: '77', nativeId: 'abc-defg-hij', title: 'Họp kế hoạch' }))
      .toBe('kg/entities/meeting/brief-row-77.md');
  });
  it("matches by native id in the filename first (strongest key)", () => {
    const files = [...TREE, "kg/entities/meeting/zenith-sig-91492872876.md"];
    expect(findBriefNote(files, { title: "Something else entirely", nativeId: "91492872876" }))
      .toBe("kg/entities/meeting/zenith-sig-91492872876.md");
  });

  it("falls back to prefix-tolerant title-token overlap (tech ~ technologies)", () => {
    expect(findBriefNote(TREE, { title: "Zenith - Emerging Technologies SIG", nativeId: "999" }))
      .toBe("kg/entities/meeting/2026-07-09-zenith-emerging-tech-sig.md");
  });

  it("prefers the newest occurrence on equal-score series notes", () => {
    const files = [...TREE, "kg/entities/meeting/2026-07-23-zenith-emerging-tech-sig.md"];
    expect(findBriefNote(files, { title: "Zenith - Emerging Technologies SIG" }))
      .toBe("kg/entities/meeting/2026-07-23-zenith-emerging-tech-sig.md");
  });

  it("returns null on weak overlap instead of guessing (honest empty state)", () => {
    expect(findBriefNote(TREE, { title: "Quarterly Budget Review" })).toBeNull();
    expect(findBriefNote(TREE, { title: "" })).toBeNull();
    expect(findBriefNote([], { title: "Zenith SIG" })).toBeNull();
  });

  it("never matches index.md or files outside kg/entities/meeting/", () => {
    expect(findBriefNote(["kg/entities/meeting/index.md", "notes/zenith-sig.md"], { title: "Zenith SIG" })).toBeNull();
  });
});

describe("isExampleNote", () => {
  it("flags seeded demo notes by frontmatter", () => {
    expect(isExampleNote("---\ntype: meeting\nexample: true   # demo\n---\n\n# Acme intro call\n")).toBe(true);
  });
  it("passes real notes", () => {
    expect(isExampleNote("---\ntype: meeting\ntitle: Zenith SIG\n---\n\n# Brief\n")).toBe(false);
    expect(isExampleNote("# no frontmatter at all")).toBe(false);
  });
});

describe("hasPerMeetingBriefs, stripYamlFrontmatter & wikilink stripping", () => {
  it("detects workspaces that already store per-meeting brief files", () => {
    expect(hasPerMeetingBriefs(["README.md", "kg/entities/meeting/index.md"])).toBe(false);
    expect(hasPerMeetingBriefs(["README.md", "kg/entities/meeting/brief-row-48.md"])).toBe(true);
  });

  it("strips leading YAML frontmatter for both LF and CRLF inputs", () => {
    expect(stripYamlFrontmatter("---\ntype: meeting\nid: brief-row-48\n---\n\n# Heading\nBody")).toBe("# Heading\nBody");
    expect(stripYamlFrontmatter("---\r\ntype: meeting\r\n---\r\n# Heading")).toBe("# Heading");
    expect(stripYamlFrontmatter("# Plain markdown")).toBe("# Plain markdown");
  });

  it("strips [[Wikilink]] and [[Target|Label]] syntax when extracting goal and agenda", () => {
    const md = [
      "## Objective",
      "Align [[TINA]] rollout with [[kg/entities/person/kim-thiem|Kim Thiềm]].",
      "## Suggested agenda",
      "- Review [[Live State]] with [[Kim Thiềm]]",
      "- Confirm [[docs/release|Release checklist]]",
    ].join("\n");
    expect(extractBriefGoalAndAgenda(md)).toEqual({
      goal: "Align TINA rollout with Kim Thiềm.",
      agenda: [
        "Review Live State with Kim Thiềm",
        "Confirm Release checklist",
      ],
    });
  });
});
