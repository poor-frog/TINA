"use client";

import {
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ChevronRight, File, Folder, FolderOpen } from "lucide-react";
import {
  AnimatePresence,
  MotionConfigContext,
  motion,
  useIsPresent,
} from "motion/react";
import {
  ReducedMotionConfig,
  blur,
  scale,
  useMotionTokens,
  useShouldReduceMotion,
} from "@animate-ui/react/utils/motion";
import styles from "./treeView.module.css";

export interface TreeNode {
  id: string;
  label: string;
  children?: TreeNode[];
  icon?: ReactNode;
  /** Optional trailing metadata (e.g. item count pill on folders/categories). */
  badge?: ReactNode;
  /** Optional native tooltip (e.g. full file path in Developer view). */
  title?: string;
}

export interface TreeViewProps {
  nodes: TreeNode[];
  defaultExpandedIds?: string[];
  expandedIds?: string[];
  onExpandedChange?: (expandedIds: string[]) => void;
  onSelect?: (node: TreeNode) => void;
  /** Controlled active selection ID so external navigation syncs the gliding highlight. */
  selectedId?: string | null;
  /** Flush borderless layout for embedding inside an existing sidebar rail. */
  embedded?: boolean;
  /** Slightly tighter row height (32px) and indent (14px) for narrow sidebars. */
  compact?: boolean;
  className?: string;
  "aria-label"?: string;
}

interface FlatRow {
  node: TreeNode;
  depth: number;
  parentId: string | null;
  position: number;
  setSize: number;
}

function isFolder(node: TreeNode): boolean {
  return Array.isArray(node.children);
}

function flatten(
  nodes: TreeNode[],
  expanded: ReadonlySet<string>,
  depth = 0,
  parentId: string | null = null,
  out: FlatRow[] = [],
): FlatRow[] {
  const setSize = nodes.length;
  for (let i = 0; i < setSize; i++) {
    const node = nodes[i];
    out.push({ node, depth, parentId, position: i + 1, setSize });
    if (node.children && node.children.length > 0 && expanded.has(node.id)) {
      flatten(node.children, expanded, depth + 1, node.id, out);
    }
  }
  return out;
}

function fileToneClass(label: string): string {
  const lower = label.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".mdx")) return styles.iconMd;
  if (lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".js") || lower.endsWith(".jsx")) {
    return styles.iconTs;
  }
  if (lower.endsWith(".css") || lower.endsWith(".scss")) return styles.iconCss;
  if (lower.endsWith(".json") || lower.endsWith(".yml") || lower.endsWith(".yaml")) return styles.iconJson;
  return "";
}

function SelectionHighlight({ layoutId, reduced }: { layoutId: string; reduced: boolean }) {
  const present = useIsPresent();
  const { spring, transition } = useMotionTokens();
  if (!present) return null;
  return (
    <motion.span
      aria-hidden="true"
      className={styles.selection}
      layoutId={reduced ? undefined : layoutId}
      transition={reduced ? transition.instant : spring.selection}
    />
  );
}

function FolderSwapIcon({ open, reduced }: { open: boolean; reduced: boolean }) {
  const { transition } = useMotionTokens();
  const fromTransform = reduced ? "scale(1)" : `scale(${scale.icon})`;
  return (
    <span className={styles.iconStack}>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={open ? "open" : "closed"}
          initial={{ opacity: 0, filter: blur.icon, transform: fromTransform }}
          animate={{ opacity: 1, filter: "blur(0px)", transform: "scale(1)" }}
          exit={{
            opacity: 0,
            filter: blur.icon,
            transform: fromTransform,
            transition: transition.swap,
          }}
          transition={transition.swap}
        >
          {open ? <FolderOpen size={14} strokeWidth={1.7} /> : <Folder size={14} strokeWidth={1.7} />}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

function TreeViewInner({
  nodes,
  defaultExpandedIds = [],
  expandedIds,
  onExpandedChange,
  onSelect,
  selectedId: controlledSelectedId,
  embedded = false,
  compact = false,
  className,
  "aria-label": ariaLabel = "File tree",
}: TreeViewProps) {
  const shouldReduce = useShouldReduceMotion();
  const motionConfig = useContext(MotionConfigContext);
  const reduced = Boolean(shouldReduce || motionConfig?.reducedMotion === "always");
  const { spring, transition, stagger } = useMotionTokens();
  const selectionLayoutId = `${useId()}-selection`;

  const [uncontrolledExpanded, setUncontrolledExpanded] = useState<string[]>(defaultExpandedIds);
  const [uncontrolledSelectedId, setUncontrolledSelectedId] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [openedId, setOpenedId] = useState<string | null>(null);

  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const currentExpanded = expandedIds ?? uncontrolledExpanded;
  const expandedSet = useMemo(() => new Set(currentExpanded), [currentExpanded]);

  const activeSelectedId =
    controlledSelectedId !== undefined ? controlledSelectedId : uncontrolledSelectedId;

  const visible = useMemo(() => flatten(nodes, expandedSet), [nodes, expandedSet]);

  const activeFocusId = useMemo(() => {
    if (focusedId && visible.some((row) => row.node.id === focusedId)) return focusedId;
    if (activeSelectedId && visible.some((row) => row.node.id === activeSelectedId)) {
      return activeSelectedId;
    }
    return visible[0]?.node.id ?? null;
  }, [focusedId, activeSelectedId, visible]);

  const openedIndex = useMemo(() => {
    if (!openedId) return -1;
    return visible.findIndex((row) => row.node.id === openedId);
  }, [openedId, visible]);

  const baseRowHeight = compact ? 32 : 36;
  const rowGap = 2;
  const indentStep = compact ? 14 : 18;
  const basePad = compact ? 6 : 8;

  const updateExpanded = useCallback(
    (next: string[]) => {
      if (expandedIds === undefined) {
        setUncontrolledExpanded(next);
      }
      onExpandedChange?.(next);
    },
    [expandedIds, onExpandedChange],
  );

  const setFolderOpen = useCallback(
    (id: string, shouldOpen: boolean) => {
      const isCurrentlyOpen = expandedSet.has(id);
      if (isCurrentlyOpen === shouldOpen) return;
      const next = shouldOpen
        ? [...currentExpanded, id]
        : currentExpanded.filter((item) => item !== id);
      setOpenedId(shouldOpen ? id : null);
      updateExpanded(next);
    },
    [currentExpanded, expandedSet, updateExpanded],
  );

  const toggleFolder = useCallback(
    (id: string) => {
      setFolderOpen(id, !expandedSet.has(id));
    },
    [expandedSet, setFolderOpen],
  );

  const focusRow = useCallback((id: string) => {
    setFocusedId(id);
    rowRefs.current.get(id)?.focus();
  }, []);

  const activateRow = useCallback(
    (node: TreeNode) => {
      setFocusedId(node.id);
      if (controlledSelectedId === undefined) {
        setUncontrolledSelectedId(node.id);
      }
      onSelect?.(node);
      if (isFolder(node)) {
        toggleFolder(node.id);
      }
    },
    [controlledSelectedId, onSelect, toggleFolder],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLButtonElement>, row: FlatRow, index: number) => {
      const folder = isFolder(row.node);
      const open = folder && expandedSet.has(row.node.id);

      switch (e.key) {
        case "ArrowDown": {
          e.preventDefault();
          const next = visible[index + 1];
          if (next) focusRow(next.node.id);
          break;
        }
        case "ArrowUp": {
          e.preventDefault();
          const prev = visible[index - 1];
          if (prev) focusRow(prev.node.id);
          break;
        }
        case "Home": {
          e.preventDefault();
          const first = visible[0];
          if (first) focusRow(first.node.id);
          break;
        }
        case "End": {
          e.preventDefault();
          const last = visible[visible.length - 1];
          if (last) focusRow(last.node.id);
          break;
        }
        case "ArrowRight": {
          e.preventDefault();
          if (folder) {
            if (!open) {
              setFolderOpen(row.node.id, true);
            } else if (row.node.children && row.node.children.length > 0) {
              focusRow(row.node.children[0].id);
            }
          }
          break;
        }
        case "ArrowLeft": {
          e.preventDefault();
          if (folder && open) {
            setFolderOpen(row.node.id, false);
          } else if (row.parentId) {
            focusRow(row.parentId);
          }
          break;
        }
        case "Enter":
        case " ": {
          e.preventDefault();
          activateRow(row.node);
          break;
        }
        default:
          break;
      }
    },
    [activateRow, expandedSet, focusRow, setFolderOpen, visible],
  );

  const rootClassName = [
    styles.tree,
    embedded ? styles.treeEmbedded : "",
    compact ? styles.treeCompact : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div role="tree" aria-label={ariaLabel} className={rootClassName}>
      <AnimatePresence initial={false}>
        {visible.map((row, index) => {
          const { node, depth, position, setSize } = row;
          const folder = isFolder(node);
          const open = folder && expandedSet.has(node.id);
          const selected = activeSelectedId === node.id;
          const isFocusable = node.id === activeFocusId;

          const enterDelay =
            !reduced && openedIndex >= 0 && index > openedIndex
              ? Math.min(index - openedIndex - 1, 7) * stagger.stack
              : 0;

          const paddingLeft = basePad + depth * indentStep;
          const slotHeight = index === 0 ? baseRowHeight : baseRowHeight + rowGap;

          return (
            <motion.div
              key={node.id}
              className={styles.rowSlot}
              layout={reduced ? false : "position"}
              initial={
                reduced
                  ? false
                  : { height: 0, opacity: 0, transform: "translateY(-4px)" }
              }
              animate={{
                height: slotHeight,
                opacity: 1,
                transform: "translateY(0px)",
                transition: reduced
                  ? transition.instant
                  : {
                      height: { ...transition.disclosure, delay: enterDelay },
                      opacity: { ...transition.fade, delay: enterDelay },
                      transform: { ...transition.disclosure, delay: enterDelay },
                      layout: spring.reflow,
                    },
              }}
              exit={
                reduced
                  ? undefined
                  : {
                      height: 0,
                      opacity: 0,
                      transform: "translateY(-4px)",
                      transition: {
                        height: transition.menu,
                        opacity: transition.swap,
                        transform: transition.menu,
                      },
                    }
              }
            >
              <button
                ref={(el) => {
                  if (el) rowRefs.current.set(node.id, el);
                  else rowRefs.current.delete(node.id);
                }}
                type="button"
                role="treeitem"
                aria-level={depth + 1}
                aria-posinset={position}
                aria-setsize={setSize}
                aria-expanded={folder ? open : undefined}
                aria-selected={selected}
                tabIndex={isFocusable ? 0 : -1}
                title={node.title}
                className={[
                  styles.row,
                  folder ? styles.rowFolder : "",
                  selected ? styles.rowSelected : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                style={{ paddingLeft }}
                onClick={() => activateRow(node)}
                onFocus={() => setFocusedId(node.id)}
                onKeyDown={(e) => handleKeyDown(e, row, index)}
              >
                {selected && (
                  <SelectionHighlight layoutId={selectionLayoutId} reduced={reduced} />
                )}

                {depth > 0 &&
                  Array.from({ length: depth }, (_, level) => {
                    const left = basePad + level * indentStep + 8;
                    const isDeepest = level === depth - 1;
                    return (
                      <motion.span
                        key={level}
                        aria-hidden="true"
                        className={styles.branch}
                        style={{ left }}
                        initial={reduced || !isDeepest ? false : { transform: "scaleY(0)" }}
                        animate={{ transform: "scaleY(1)" }}
                        transition={
                          reduced || !isDeepest
                            ? transition.instant
                            : { ...transition.disclosure, delay: enterDelay }
                        }
                      />
                    );
                  })}

                {folder ? (
                  <motion.span
                    aria-hidden="true"
                    className={styles.chevron}
                    animate={{ transform: open ? "rotate(90deg)" : "rotate(0deg)" }}
                    transition={reduced ? transition.instant : spring.highlight}
                  >
                    <ChevronRight size={13} strokeWidth={2} />
                  </motion.span>
                ) : (
                  <span aria-hidden="true" className={styles.chevronSpacer} />
                )}

                <span
                  aria-hidden="true"
                  className={[
                    styles.icon,
                    !node.icon && folder ? styles.iconFolder : "",
                    !node.icon && !folder ? fileToneClass(node.label) : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                >
                  {node.icon ? (
                    node.icon
                  ) : folder ? (
                    <FolderSwapIcon open={open} reduced={reduced} />
                  ) : (
                    <File size={14} strokeWidth={1.65} />
                  )}
                </span>

                <span className={styles.label}>{node.label}</span>

                {node.badge !== undefined && node.badge !== null && (
                  <span aria-hidden="true" className={styles.badge}>
                    {node.badge}
                  </span>
                )}
              </button>
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
}

/**
 * Keyboard-navigable file/category tree with animated folder disclosure,
 * vertical branch lines, and a gliding selection highlight (uiarc.dev TreeView,
 * paced by AnimateUIProvider tokens and ReducedMotionConfig).
 */
export function TreeView(props: TreeViewProps) {
  return (
    <ReducedMotionConfig>
      <TreeViewInner {...props} />
    </ReducedMotionConfig>
  );
}

export default TreeView;
