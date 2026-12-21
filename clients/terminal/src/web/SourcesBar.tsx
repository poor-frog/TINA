"use client";
/** SourcesBar — Collapsible Sources trigger + smooth grid-animated list with overlapping
 *  domain avatars and animated hover underlines (adapted from StreamingText + shadcn.io/ai Sources). */
import { useId, useMemo, useState } from "react";
import { sanitizeChatSources, type ChatSource } from "../surfaces/chatMeta";
import { SourceFavicon } from "../ui-kit/SourceFavicon";
import { WebIcon } from "./Icons";
import styles from "./SourcesBar.module.css";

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

  if (items.length === 0) return null;

  return (
    <div className={`${styles.root} ${compact ? styles.compact : ""}`} data-testid="sources-bar">
      <button
        type="button"
        className={styles.trigger}
        aria-label={`Used ${items.length} ${items.length === 1 ? "source" : "sources"}`}
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.hostStack} aria-hidden="true">
          {hostBadges.length > 0 ? (
            hostBadges.map((host) => (
              <SourceFavicon
                key={host}
                host={host}
                size={16}
                shape="circle"
                className={styles.hostDot}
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

      <div
        className={`${styles.drawer} ${open ? styles.drawerOpen : ""}`}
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
    </div>
  );
}
