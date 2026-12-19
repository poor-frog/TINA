// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MotionConfig } from "motion/react";
import { TreeView, type TreeNode } from "../TreeView";

const SAMPLE_NODES: TreeNode[] = [
  {
    id: "kg",
    label: "kg",
    badge: 2,
    children: [
      {
        id: "kg/entities",
        label: "entities",
        badge: 1,
        children: [{ id: "kg/entities/alice.md", label: "alice.md", title: "kg/entities/alice.md" }],
      },
      { id: "kg/index.md", label: "index.md" },
    ],
  },
  { id: "README.md", label: "README.md" },
];

describe("TreeView (uiarc)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("exposes WAI-ARIA tree semantics, roving tabindex, and initial defaultExpandedIds", () => {
    render(<TreeView nodes={SAMPLE_NODES} defaultExpandedIds={["kg"]} aria-label="Workspace tree" />);

    const tree = screen.getByRole("tree", { name: "Workspace tree" });
    expect(tree).toBeTruthy();

    const kg = screen.getByRole("treeitem", { name: "kg" });
    const entities = screen.getByRole("treeitem", { name: "entities" });
    const indexMd = screen.getByRole("treeitem", { name: "index.md" });
    const readme = screen.getByRole("treeitem", { name: "README.md" });

    expect(kg.getAttribute("aria-level")).toBe("1");
    expect(kg.getAttribute("aria-posinset")).toBe("1");
    expect(kg.getAttribute("aria-setsize")).toBe("2");
    expect(kg.getAttribute("aria-expanded")).toBe("true");
    expect(kg.getAttribute("tabindex")).toBe("0");

    expect(entities.getAttribute("aria-level")).toBe("2");
    expect(entities.getAttribute("aria-posinset")).toBe("1");
    expect(entities.getAttribute("aria-setsize")).toBe("2");
    expect(entities.getAttribute("aria-expanded")).toBe("false");
    expect(entities.getAttribute("tabindex")).toBe("-1");

    expect(indexMd.getAttribute("aria-level")).toBe("2");
    expect(indexMd.getAttribute("aria-posinset")).toBe("2");
    expect(indexMd.getAttribute("aria-expanded")).toBeNull();
    expect(indexMd.getAttribute("tabindex")).toBe("-1");

    expect(readme.getAttribute("aria-level")).toBe("1");
    expect(readme.getAttribute("aria-posinset")).toBe("2");
    expect(readme.getAttribute("tabindex")).toBe("-1");

    // Closed subfolder children are not rendered
    expect(screen.queryByRole("treeitem", { name: "alice.md" })).toBeNull();
  });

  it("supports full keyboard navigation (ArrowDown, ArrowUp, ArrowRight, ArrowLeft, Home, End, Enter, Space)", async () => {
    const onSelect = vi.fn();
    render(<TreeView nodes={SAMPLE_NODES} onSelect={onSelect} />);

    const kg = screen.getByRole("treeitem", { name: "kg" });
    const readme = screen.getByRole("treeitem", { name: "README.md" });
    kg.focus();

    // ArrowDown -> README.md, ArrowUp -> back to kg
    fireEvent.keyDown(kg, { key: "ArrowDown" });
    expect(document.activeElement).toBe(readme);
    expect(readme.getAttribute("tabindex")).toBe("0");
    expect(kg.getAttribute("tabindex")).toBe("-1");

    fireEvent.keyDown(readme, { key: "ArrowUp" });
    expect(document.activeElement).toBe(kg);

    // ArrowRight on closed folder opens it; second ArrowRight moves to first child
    fireEvent.keyDown(kg, { key: "ArrowRight" });
    const entities = await screen.findByRole("treeitem", { name: "entities" });
    expect(kg.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(kg);

    fireEvent.keyDown(kg, { key: "ArrowRight" });
    expect(document.activeElement).toBe(entities);

    // Enter selects & opens nested folder -> alice.md appears
    fireEvent.keyDown(entities, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "kg/entities" }));
    const alice = await screen.findByRole("treeitem", { name: "alice.md" });

    // End jumps to last visible row (README.md); Home jumps back to first (kg)
    fireEvent.keyDown(entities, { key: "End" });
    expect(document.activeElement).toBe(readme);
    fireEvent.keyDown(readme, { key: "Home" });
    expect(document.activeElement).toBe(kg);

    // Space on alice.md selects it
    alice.focus();
    fireEvent.keyDown(alice, { key: " " });
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "kg/entities/alice.md" }));
    expect(alice.getAttribute("aria-selected")).toBe("true");

    // ArrowLeft on leaf moves focus to its parent folder (entities); second ArrowLeft collapses entities
    fireEvent.keyDown(alice, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(entities);
    fireEvent.keyDown(entities, { key: "ArrowLeft" });
    expect(entities.getAttribute("aria-expanded")).toBe("false");
    await waitFor(() => {
      expect(screen.queryByRole("treeitem", { name: "alice.md" })).toBeNull();
    });
  });

  it("supports controlled expandedIds and selectedId while keeping selection synced across external updates", () => {
    const onExpandedChange = vi.fn();
    const onSelect = vi.fn();
    const { rerender } = render(
      <TreeView
        nodes={SAMPLE_NODES}
        expandedIds={["kg", "kg/entities"]}
        selectedId="kg/entities/alice.md"
        onExpandedChange={onExpandedChange}
        onSelect={onSelect}
        embedded
        compact
      />,
    );

    expect(screen.getByRole("treeitem", { name: "alice.md" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("treeitem", { name: "README.md" }).getAttribute("aria-selected")).toBe("false");

    // Clicking folder notifies parent without clearing externally controlled selectedId
    fireEvent.click(screen.getByRole("treeitem", { name: "kg" }));
    expect(onExpandedChange).toHaveBeenCalledWith(["kg/entities"]);
    expect(screen.getByRole("treeitem", { name: "alice.md" }).getAttribute("aria-selected")).toBe("true");

    // External selectedId update shifts aria-selected cleanly
    rerender(
      <TreeView
        nodes={SAMPLE_NODES}
        expandedIds={["kg", "kg/entities"]}
        selectedId="README.md"
        onExpandedChange={onExpandedChange}
        onSelect={onSelect}
        embedded
        compact
      />,
    );
    expect(screen.getByRole("treeitem", { name: "README.md" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("treeitem", { name: "alice.md" }).getAttribute("aria-selected")).toBe("false");
  });

  it("collapses and expands rows immediately under reduced motion", () => {
    render(
      <MotionConfig reducedMotion="always">
        <TreeView nodes={SAMPLE_NODES} defaultExpandedIds={["kg"]} />
      </MotionConfig>,
    );
    expect(screen.getByRole("treeitem", { name: "index.md" })).toBeTruthy();

    fireEvent.click(screen.getByRole("treeitem", { name: "kg" }));
    // Under reduced motion there is no exit animation delay
    expect(screen.queryByRole("treeitem", { name: "index.md" })).toBeNull();

    fireEvent.click(screen.getByRole("treeitem", { name: "kg" }));
    expect(screen.getByRole("treeitem", { name: "index.md" })).toBeTruthy();
  });
});
