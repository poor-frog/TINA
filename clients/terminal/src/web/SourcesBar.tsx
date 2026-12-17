"use client";
/** SourcesBar — Collapsible Sources trigger + list inspired by shadcn.io/ai Sources.
 *  Sanitizes URLs to HTTP(S) only and shows unique domain pills in the collapsed trigger. */
import { useId, useMemo, useState } from "react";
import { sanitizeChatSources, type ChatSource } from "../surfaces/chatMeta";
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
        if (hosts.length >= 3) break;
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
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.hostStack} aria-hidden="true">
          {hostBadges.length > 0 ? (
            hostBadges.map((host) => (
              <span key={host} className={styles.hostDot} title={host}>
                {host.charAt(0).toUpperCase()}
              </span>
            ))
          ) : (
            <WebIcon name="globe" size={12} />
          )}
        </span>
        <span className={styles.label}>
          Used {items.length} {items.length === 1 ? "source" : "sources"}
        </span>
        <span className={`${styles.chevron} ${open ? styles.chevronOpen : ""}`} aria-hidden="true">
          <WebIcon name="chevronDown" size={12} />
        </span>
      </button>

      {open && (
        <ol id={listId} className={styles.list} aria-label="Cited sources">
          {items.map((item, idx) => (
            <li key={item.url} className={styles.item}>
              <a
                href={item.url}
                target="_blank"
                rel="noreferrer noopener"
                className={styles.link}
              >
                <span className={styles.idx} aria-hidden="true">{idx + 1}</span>
                <span className={styles.body}>
                  <span className={styles.title}>{item.title || item.host || item.url}</span>
                  {item.snippet && <span className={styles.snippet}>{item.snippet}</span>}
                </span>
                {item.host && <span className={styles.host}>{item.host}</span>}
                <span className={styles.ext} aria-hidden="true">
                  <WebIcon name="externalLink" size={12} />
                </span>
              </a>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
