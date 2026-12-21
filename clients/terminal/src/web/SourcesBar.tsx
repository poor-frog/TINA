"use client";
/** SourcesBar — Collapsible Sources trigger + smooth grid-animated list with overlapping
 *  domain avatars and animated hover underlines (adapted from StreamingText + shadcn.io/ai Sources).
 *  Exports `SourcesBarTrigger` and `SourcesBarDrawer` so AskTinaView can merge the trigger pill
 *  directly onto the response action bar while keeping `<SourcesBar>` backwards-compatible. */
import { useId, useMemo, useState } from "react";
import { sanitizeChatSources, type ChatSource } from "../surfaces/chatMeta";
import { SourceFavicon } from "../ui-kit/SourceFavicon";
import { WebIcon } from "./Icons";
import styles from "./SourcesBar.module.css";

export function hasValidSources(sources?: ChatSource[]): boolean {
  return sanitizeChatSources(sources).length > 0;
}

function useSanitizedSources(sources?: ChatSource[]) {
  const items = useMemo(() => sanitizeChatSources(sources), [sources]);
  const hostBadges = useMemo(() => {
    const hosts: string[] = [];
    for (const item of items) {
      const h = item.host || "";
      if (h && !hosts.includes(h)) {
        hosts.push(h);
        if (hosts.length >= 4) break;
      }
    }
    return hosts;
  }, [items]);
  return { items, hostBadges };
}

export function SourcesBarTrigger({
  sources,
  open,
  listId,
  inline = false,
  compact = false,
  onToggle,
}: {
  sources?: ChatSource[];
  open: boolean;
  listId: string;
  inline?: boolean;
  compact?: boolean;
  onToggle: () => void;
}) {
  const { items, hostBadges } = useSanitizedSources(sources);
  if (items.length === 0) return null;

  return (
    <button
      type="button"
      className={`${styles.trigger} ${inline ? styles.triggerInline : ""} ${compact ? styles.triggerCompact : ""}`.trim()}
      data-testid={inline ? "sources-bar" : undefined}
      aria-label={`Used ${items.length} ${items.length === 1 ? "source" : "sources"}`}
      aria-expanded={open}
      aria-controls={listId}
      onClick={onToggle}
    >
      <span className={styles.hostStack} aria-hidden="true">
        {hostBadges.length > 0 ? (
          hostBadges.map((host) => (
            <SourceFavicon
              key={host}
              host={host}
              size={inline ? 14 : 16}
              shape="circle"
              className={`${styles.hostDot} ${inline ? styles.hostDotInline : ""}`.trim()}
              title={host}
            />
          ))
        ) : (
          <WebIcon name="globe" size={12} />
        )}
      </span>
      <span className={styles.label}>
        {items.length} {items.length === 1 ? "source" : "sources"}
      </span>
      <span className={`${styles.chevron} ${open ? styles.chevronOpen : ""}`} aria-hidden="true">
        <WebIcon name="chevronDown" size={12} />
      </span>
    </button>
  );
}

export function SourcesBarDrawer({
  sources,
  open,
  listId,
  compact = false,
}: {
  sources?: ChatSource[];
  open: boolean;
  listId: string;
  compact?: boolean;
}) {
  const { items } = useSanitizedSources(sources);
  if (items.length === 0) return null;

  return (
    <div
      className={`${styles.drawer} ${open ? styles.drawerOpen : ""} ${compact ? styles.drawerCompact : ""}`.trim()}
      data-testid="sources-bar-drawer"
      aria-hidden={!open || undefined}
      inert={!open || undefined}
    >
      <div className={styles.drawerInner}>
        <ol id={listId} className={styles.list} aria-label="Cited sources">
          {items.map((item, idx) => {
            const host = item.host || "";
            return (
              <li key={item.url} className={styles.item}>
                <a
                  href={item.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  className={styles.link}
                >
                  <SourceFavicon
                    host={host}
                    fallbackChar={String(idx + 1)}
                    size={16}
                    shape="rounded"
                    className={styles.domainAvatar}
                  />
                  <span className={styles.body}>
                    <span className={styles.title}>
                      <span className={styles.titleText}>{item.title || host || item.url}</span>
                    </span>
                    {item.snippet && <span className={styles.snippet}>{item.snippet}</span>}
                  </span>
                  {host && <span className={styles.host}>{host}</span>}
                  <span className={styles.ext} aria-hidden="true">
                    <WebIcon name="externalLink" size={12} />
                  </span>
                </a>
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}

export function SourcesBar({
  sources,
  compact = false,
  defaultOpen = false,
}: {
  sources?: ChatSource[];
  compact?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const listId = useId();
  const { items } = useSanitizedSources(sources);

  if (items.length === 0) return null;

  return (
    <div className={`${styles.root} ${compact ? styles.compact : ""}`} data-testid="sources-bar">
      <SourcesBarTrigger
        sources={items}
        open={open}
        listId={listId}
        compact={compact}
        onToggle={() => setOpen((v) => !v)}
      />
      <SourcesBarDrawer sources={items} open={open} listId={listId} compact={compact} />
    </div>
  );
}
