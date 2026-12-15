/** docLinks — the ONE resolver behind every doc link format (wikilinks, workspace paths,
 *  relative markdown links). Proves the two bugs that made shared-workspace links dead:
 *  slug-blind wikilink resolution and unresolved `../` relative paths. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  normalizeDocPath,
  resolveDocRef,
  entitySlug,
  extractFrontmatterTitles,
  invalidateDocLinkCaches,
} from "../docLinks";

const trees: Record<string, string[]> = {};
const files: Record<string, Record<string, string>> = {};
let active: { slug: string }[] = [];
const readWorkspaceFileMock = vi.fn(async (path: string, opts?: { slug?: string }) => {
  const bucket = files[opts?.slug ?? ""] ?? {};
  return bucket[path] ?? null;
});
vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: vi.fn(async (opts?: { slug?: string }) => trees[opts?.slug ?? ""] ?? []),
  readActiveSet: vi.fn(async () => ({ subject: "u", active })),
  readWorkspaceFile: (path: string, opts?: { slug?: string }) => readWorkspaceFileMock(path, opts),
}));

beforeEach(() => {
  invalidateDocLinkCaches();
  readWorkspaceFileMock.mockClear();
  for (const k of Object.keys(trees)) delete trees[k];
  for (const k of Object.keys(files)) delete files[k];
  active = [];
});

describe("normalizeDocPath", () => {
  it("resolves ../ against the linking doc's directory", () => {
    expect(normalizeDocPath("../entities/project/dna.md", "kg/dashboards/dna.md")).toBe("kg/entities/project/dna.md");
  });
  it("resolves ./ siblings", () => {
    expect(normalizeDocPath("./index.md", "kg/entities/person/x.md")).toBe("kg/entities/person/index.md");
  });
  it("leaves root-relative paths alone (and strips anchors)", () => {
    expect(normalizeDocPath("kg/entities/person/x.md#top", undefined)).toBe("kg/entities/person/x.md");
  });
  it("does not escape above the workspace root", () => {
    expect(normalizeDocPath("../../../../etc/passwd", "kg/a.md")).toBe("etc/passwd");
  });
});

describe("entitySlug", () => {
  it("slugifies titles the way entity files are named", () => {
    expect(entitySlug("James Spadafora")).toBe("james-spadafora");
    expect(entitySlug("Meeting 96088138284")).toBe("meeting-96088138284");
  });
  it("normalizes Vietnamese diacritics and đ/Đ into ASCII entity slugs", () => {
    expect(entitySlug("Kiến Quốc")).toBe("kien-quoc");
    expect(entitySlug("Đình Quang")).toBe("dinh-quang");
    expect(entitySlug("Thái Việt Nam")).toBe("thai-viet-nam");
    expect(entitySlug("Kim Thiềm")).toBe("kim-thiem");
    expect(entitySlug("Thanh Quang")).toBe("thanh-quang");
    expect(entitySlug("Nguyễn Văn Ước")).toBe("nguyen-van-uoc");
  });
});

describe("extractFrontmatterTitles", () => {
  it("extracts title and inline/list aliases from YAML frontmatter", () => {
    expect(
      extractFrontmatterTitles(`---\ntype: meeting\ntitle: "Weakly TINA Review"\naliases:\n  - 'Họp tuần TINA'\n  - TINA Review\n---\nBody`),
    ).toEqual(["Weakly TINA Review", "Họp tuần TINA", "TINA Review"]);
    expect(
      extractFrontmatterTitles(`---\ntitle: Weekly Sync # comment\naliases: [Sync Tuần, "Weekly"]\n---\n`),
    ).toEqual(["Weekly Sync", "Sync Tuần", "Weekly"]);
  });
});

describe("resolveDocRef — wikilinks", () => {
  it('resolves moved document path wikilinks while preserving their display aliases', async () => {
    trees['dna'] = ['notes/new plan.md'];
    expect(await resolveDocRef({ wikilink: 'notes/new%20plan.md#decision|Budget' }, { slug: 'dna' }))
      .toEqual({ path: 'notes/new plan.md', slug: 'dna' });
  });
  it("resolves inside the doc's OWN (shared) workspace first — the dead-link bug", async () => {
    trees["dna"] = ["kg/entities/person/james-spadafora.md"];
    trees[""] = [];
    const r = await resolveDocRef({ wikilink: "James Spadafora" }, { path: "README.md", slug: "dna" });
    expect(r).toEqual({ path: "kg/entities/person/james-spadafora.md", slug: "dna", type: "person" });
  });
  it("falls back to the home workspace, then the mounted active set", async () => {
    trees["dna"] = [];
    trees[""] = [];
    trees["other"] = ["kg/entities/company/tina.md"];
    active = [{ slug: "dna" }, { slug: "other" }];
    const r = await resolveDocRef({ wikilink: "TINA" }, { slug: "dna" });
    expect(r).toEqual({ path: "kg/entities/company/tina.md", slug: "other", type: "company" });
  });
  it("returns undefined when no mounted workspace has the entity (renders the muted chip)", async () => {
    expect(await resolveDocRef({ wikilink: "Nobody" }, {})).toBeUndefined();
  });
  it("resolves Vietnamese person & company wikilinks via filename fast path without reading files", async () => {
    active = [{ slug: "team" }];
    trees["team"] = [
      "kg/entities/person/kien-quoc.md",
      "kg/entities/person/dinh-quang.md",
      "kg/entities/person/thai-viet-nam.md",
      "kg/entities/company/kim-thiem.md",
    ];
    expect(await resolveDocRef({ wikilink: "Kiến Quốc" }, {})).toEqual({
      path: "kg/entities/person/kien-quoc.md", slug: "team", type: "person",
    });
    expect(await resolveDocRef({ wikilink: "Đình Quang" }, {})).toEqual({
      path: "kg/entities/person/dinh-quang.md", slug: "team", type: "person",
    });
    expect(await resolveDocRef({ wikilink: "Thái Việt Nam" }, {})).toEqual({
      path: "kg/entities/person/thai-viet-nam.md", slug: "team", type: "person",
    });
    expect(await resolveDocRef({ wikilink: "Kim Thiềm" }, {})).toEqual({
      path: "kg/entities/company/kim-thiem.md", slug: "team", type: "company",
    });
    expect(readWorkspaceFileMock).not.toHaveBeenCalled();
  });
  it("falls back to cached frontmatter title & alias matching when filename differs (e.g. brief-row-48.md)", async () => {
    active = [{ slug: "team" }];
    trees["team"] = [
      "kg/entities/meeting/index.md",
      "kg/entities/meeting/brief-row-48.md",
      "kg/entities/meeting/brief-row-60.md",
    ];
    files["team"] = {
      "kg/entities/meeting/brief-row-48.md": "---\ntype: meeting\nid: brief-row-48\ntitle: Weakly TINA Review\naliases:\n  - Đánh giá TINA\n---\nBody",
      "kg/entities/meeting/brief-row-60.md": "---\ntype: meeting\nid: brief-row-60\ntitle: Weekly TINA Review\n---\nBody",
    };
    expect(await resolveDocRef({ wikilink: "Weakly TINA Review" }, {})).toEqual({
      path: "kg/entities/meeting/brief-row-48.md", slug: "team", type: "meeting",
    });
    expect(await resolveDocRef({ wikilink: "Đánh giá TINA" }, {})).toEqual({
      path: "kg/entities/meeting/brief-row-48.md", slug: "team", type: "meeting",
    });
    expect(await resolveDocRef({ wikilink: "Weekly TINA Review" }, {})).toEqual({
      path: "kg/entities/meeting/brief-row-60.md", slug: "team", type: "meeting",
    });
    // Cached per workspace: only the 2 non-index entity files were read ONCE across all 3 lookups.
    expect(readWorkspaceFileMock).toHaveBeenCalledTimes(2);
    invalidateDocLinkCaches();
    await resolveDocRef({ wikilink: "Weakly TINA Review" }, {});
    expect(readWorkspaceFileMock).toHaveBeenCalledTimes(4);
  });
});

describe("resolveDocRef — paths", () => {
  it("normalizes relative paths against the doc and keeps its workspace", async () => {
    trees["dna"] = ["kg/entities/project/dna.md"];
    const r = await resolveDocRef({ path: "../entities/project/dna.md" }, { path: "kg/dashboards/dna.md", slug: "dna" });
    expect(r).toEqual({ path: "kg/entities/project/dna.md", slug: "dna" });
  });
  it("tries doc-relative when the root-relative path doesn't exist", async () => {
    trees[""] = ["kg/dashboards/notes.md"];
    const r = await resolveDocRef({ path: "notes.md" }, { path: "kg/dashboards/dna.md" });
    expect(r).toEqual({ path: "kg/dashboards/notes.md", slug: undefined });
  });
  it("still opens a missing path (loud '(not found)' beats a dead click)", async () => {
    const r = await resolveDocRef({ path: "kg/gone.md" }, { slug: "dna" });
    expect(r).toEqual({ path: "kg/gone.md", slug: "dna" });
  });
});

describe("resolveDocRef — active set outranks the legacy no-slug read (ADR-0028)", () => {
  it("finds a path in an ACTIVE mount before the seed-slot (no-slug) tree", async () => {
    // the seed slot holds a DEACTIVATED workspace's tree with the same file — active wins
    trees[""] = ["README.md"];
    trees["three"] = ["README.md"];
    active = [{ slug: "three" }];
    const r = await resolveDocRef({ path: "README.md" }, {});
    expect(r).toEqual({ path: "README.md", slug: "three" });
  });
  it("wikilinks search active mounts before the no-slug tree", async () => {
    trees[""] = ["kg/entities/person/jane-liu.md"];
    trees["three"] = ["kg/entities/person/jane-liu.md"];
    active = [{ slug: "three" }];
    const r = await resolveDocRef({ wikilink: "Jane Liu" }, {});
    expect(r?.slug).toBe("three");
  });
  it("still falls back to the no-slug tree when no active mount has the file", async () => {
    trees[""] = ["kg/notes.md"];
    active = [{ slug: "three" }];
    trees["three"] = [];
    const r = await resolveDocRef({ path: "kg/notes.md" }, {});
    expect(r).toEqual({ path: "kg/notes.md", slug: undefined });
  });
});

describe("resolveDocRef — worker-visible absolute paths (chat links)", () => {
  it("translates an attached-mount path to {slug, relative}", async () => {
    trees["dna"] = ["kg/entities/project/dna.md"];
    const r = await resolveDocRef(
      { path: "/workspaces/user1/.attached/user1/dna/kg/entities/project/dna.md" }, {});
    expect(r).toEqual({ path: "kg/entities/project/dna.md", slug: "dna" });
  });
  it("translates a home-mount path to its kg/ tail", async () => {
    trees[""] = ["kg/entities/person/x.md"];
    const r = await resolveDocRef({ path: "/workspaces/user1/kg/entities/person/x.md" }, {});
    expect(r).toEqual({ path: "kg/entities/person/x.md", slug: undefined });
  });
  it("falls back to home when the attached slug's tree doesn't have the file", async () => {
    trees["dna"] = [];
    trees[""] = ["kg/notes.md"];
    const r = await resolveDocRef({ path: "/w/.attached/u/dna/kg/notes.md" }, {});
    expect(r).toEqual({ path: "kg/notes.md", slug: undefined });
  });
});
