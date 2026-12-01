"use client";

import { useState, type ReactNode } from "react";
import styles from "./webSourcesLedger.module.css";

export interface WebSourceItem {
  title: string;
  href: string;
  host: string;
}

export interface ParsedWebSourcesBlock {
  heading: string;
  items: WebSourceItem[];
  nextIndex: number;
}

const CITATIONS_DEFAULT_VI = /^nguồn\s+web\s+đã\s+mở\s*\/\s*tra\s+cứu$/iu;
const KNOWN_HEADINGS = [
  CITATIONS_DEFAULT_VI,
  /^nguồn\s+web\s+đã\s+(?:mở|tra\s+cứu)$/iu,
  /^nguồn\s+(?:web|tham\s+khảo)$/iu,
  /^(?:web\s+)?sources$/i,
  /^references$/i,
];

const MARKDOWN_LINK_ITEM = /^\[((?:\\.|[^\]\\])*)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)$/i;
const BARE_URL_ITEM = /^<?(https?:\/\/[^\s<>]+)>?$/i;
const BULLET_PREFIX = /^\s*[-*]\s+/;
const NUMBERED_PREFIX = /^\s*\d+[.)]\s+/;

function unescapeMarkdownTitle(raw: string): string {
  return raw.replace(/\\([\\`*{}\[\]()<>_!])/g, "$1").trim();
}

export function extractWebSourceHost(href: string): string {
  try {
    const parsed = new URL(href);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

export function parseWebSourcesHeading(line: string): string | null {
  let clean = line.trim();
  if (!clean) return null;
  clean = clean.replace(/^#{1,4}\s+/, "").trim();
  if (
    (clean.startsWith("**") && clean.endsWith("**") && clean.length > 4) ||
    (clean.startsWith("__") && clean.endsWith("__") && clean.length > 4)
  ) {
    clean = clean.slice(2, -2).trim();
  }
  clean = clean.replace(/:\s*$/, "").trim();
  if (!clean) return null;

  for (const pattern of KNOWN_HEADINGS) {
    if (pattern.test(clean)) {
      return CITATIONS_DEFAULT_VI.test(clean) ? "Nguồn web đã tra cứu" : clean;
    }
  }
  return null;
}

export function parseWebSourceItem(rawItem: string): WebSourceItem | null {
  const trimmed = rawItem.trim();
  if (!trimmed) return null;

  const mdMatch = trimmed.match(MARKDOWN_LINK_ITEM);
  if (mdMatch) {
    const href = mdMatch[2];
    const host = extractWebSourceHost(href);
    if (!host) return null;
    const title = unescapeMarkdownTitle(mdMatch[1]) || host;
    return { title, href, host };
  }

  const bareMatch = trimmed.match(BARE_URL_ITEM);
  if (bareMatch) {
    const href = bareMatch[1];
    const host = extractWebSourceHost(href);
    if (!host) return null;
    try {
      const parsed = new URL(href);
      const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
      return { title: `${host}${path}`, href, host };
    } catch {
      return null;
    }
  }

  return null;
}

/** Detect a web-sources label followed immediately by a pure external HTTP(S) link list. */
export function matchWebSourcesBlock(lines: string[], startIndex: number): ParsedWebSourcesBlock | null {
  if (startIndex < 0 || startIndex >= lines.length) return null;
  const heading = parseWebSourcesHeading(lines[startIndex]);
  if (!heading) return null;

  let j = startIndex + 1;
  if (j < lines.length && /^\s*$/.test(lines[j])) j++;
  if (j >= lines.length) return null;

  const listPrefix = BULLET_PREFIX.test(lines[j])
    ? BULLET_PREFIX
    : NUMBERED_PREFIX.test(lines[j])
      ? NUMBERED_PREFIX
      : null;
  if (!listPrefix) return null;

  const items: WebSourceItem[] = [];
  while (j < lines.length && listPrefix.test(lines[j])) {
    const parsed = parseWebSourceItem(lines[j].replace(listPrefix, ""));
    if (!parsed) return null;
    items.push(parsed);
    j++;
  }

  if (items.length === 0) return null;
  return { heading, items, nextIndex: j };
}

export function WebSourcesLedger({
  heading,
  items,
  defaultOpen = true,
}: {
  heading: string;
  items: WebSourceItem[];
  defaultOpen?: boolean;
}): ReactNode {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className={styles.root}>
      <details className={styles.disclosure} open={open}>
        <summary
          className={styles.summary}
          onClick={(event) => {
            event.preventDefault();
            setOpen((prev) => !prev);
          }}
        >
          <span className={styles.summaryMain}>
            <span className={styles.heading}>{heading}</span>
            <span className={styles.count}>{items.length}</span>
          </span>
          <svg className={styles.chevron} viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M4.25 6.25L8 10L11.75 6.25"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </summary>

        <ol className={styles.list}>
          {items.map((item, idx) => (
            <li key={`${item.href}-${idx}`} className={styles.row}>
              <a
                className={styles.link}
                href={item.href}
                target="_blank"
                rel="noreferrer noopener"
              >
                <span className={styles.index} aria-hidden="true">{idx + 1}</span>
                <span className={styles.title}>{item.title}</span>
                {item.host ? <span className={styles.host}>{item.host}</span> : null}
                <svg className={styles.ext} viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M6.25 3.75H12.25V9.75M12 4L4.25 11.75"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </a>
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}
