"use client";
/** WebSearchTrail — Visual search-query chips + live domain favicon trail rendered under
 *  AgentActivitySteps whenever a turn runs web search / web read tools (BoardUI Web Search pattern). */
import { useId } from "react";
import { Search } from "lucide-react";
import { sanitizeChatSources, type ChatSource, type ToolStepRecord } from "../surfaces/chatMeta";
import { SourceFavicon } from "../ui-kit/SourceFavicon";
import styles from "./webSearchTrail.module.css";

const WEB_SEARCH_TOOLS = new Set([
  "reach_web_search",
  "websearch",
  "reach_github_search",
  "consult_web_researcher",
  "agent_public_gatherer",
]);

const WEB_READ_TOOLS = new Set([
  "reach_web_read",
  "webfetch",
  "reach_github_read",
]);

const HTTP_URL_RE = /https?:\/\/[^\s<>"')\]}]+/gi;
const MAX_QUERIES = 5;
const MAX_VISIBLE_SITES = 7;

export interface WebSearchTrailQuery {
  query: string;
  running: boolean;
}

export interface WebSearchTrailSite {
  host: string;
  url: string;
  title?: string;
  running: boolean;
}

export interface WebSearchTrailData {
  queries: WebSearchTrailQuery[];
  sites: WebSearchTrailSite[];
  isSearching: boolean;
}

function normalizeTool(raw: string): string {
  const trimmed = raw.trim();
  const mcpMatch = /^mcp__(?:tina[-_](?:workspace|reach))__(.+)$/i.exec(trimmed);
  return (mcpMatch ? mcpMatch[1] : trimmed).toLowerCase();
}

function parseSafeHttpUrl(raw: string): { url: string; host: string } | null {
  const cleaned = raw.trim().replace(/[.,;:!?]+$/, "");
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
    if (!host) return null;
    return { url: parsed.toString(), host };
  } catch {
    return null;
  }
}

function extractStringValues(args: Record<string, unknown> | undefined, keys: readonly string[]): string[] {
  if (!args) return [];
  const out: string[] = [];
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      out.push(val.trim().replace(/\s+/g, " "));
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim()) {
          out.push(item.trim().replace(/\s+/g, " "));
        }
      }
    }
  }
  return out;
}

export function extractWebSearchTrail(
  toolSteps?: ToolStepRecord[],
  sources?: ChatSource[],
  streaming = true,
): WebSearchTrailData | null {
  if (!toolSteps || toolSteps.length === 0) return null;

  let sawWebTool = false;
  let isSearching = false;
  const queryMap = new Map<string, WebSearchTrailQuery>();
  const siteMap = new Map<string, WebSearchTrailSite>();

  const addQuery = (raw: string, running: boolean) => {
    const q = raw.trim();
    if (!q) return;
    const key = q.toLowerCase();
    const existing = queryMap.get(key);
    if (existing) {
      if (running) existing.running = true;
      return;
    }
    queryMap.set(key, { query: q, running });
  };

  const addSite = (rawUrl: string, running: boolean, title?: string) => {
    const parsed = parseSafeHttpUrl(rawUrl);
    if (!parsed) return;
    const existing = siteMap.get(parsed.host);
    if (existing) {
      if (running) existing.running = true;
      if (!existing.title && title) existing.title = title;
      return;
    }
    siteMap.set(parsed.host, {
      host: parsed.host,
      url: parsed.url,
      title,
      running,
    });
  };

  for (const step of toolSteps) {
    const norm = normalizeTool(step.tool);
    const isSearchTool = WEB_SEARCH_TOOLS.has(norm);
    const isReadTool = WEB_READ_TOOLS.has(norm);
    if (!isSearchTool && !isReadTool) continue;

    sawWebTool = true;
    const running = streaming && step.status === "running";
    if (running) isSearching = true;

    if (isSearchTool) {
      for (const q of extractStringValues(step.args, ["query", "q", "topic", "queries"])) {
        addQuery(q, running);
      }
    }

    for (const u of extractStringValues(step.args, ["url", "urls", "href"])) {
      addSite(u, running);
    }

    if (norm === "reach_github_search" || norm === "reach_github_read") {
      const repo = extractStringValues(step.args, ["repo", "repository"])[0];
      if (repo && !repo.includes("..") && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
        addSite(`https://github.com/${repo}`, running, repo);
      } else {
        addSite("https://github.com/", running, "GitHub");
      }
    }

    if (typeof step.summary === "string" && step.summary.includes("http")) {
      const matches = step.summary.match(HTTP_URL_RE) ?? [];
      for (const rawUrl of matches) {
        addSite(rawUrl, false);
      }
    }
  }

  if (!sawWebTool) return null;

  const cleanSources = sanitizeChatSources(sources);
  for (const src of cleanSources) {
    addSite(src.url, false, src.title);
  }

  const queries = Array.from(queryMap.values()).slice(0, MAX_QUERIES);
  const sites = Array.from(siteMap.values());
  if (queries.length === 0 && sites.length === 0) return null;

  return { queries, sites, isSearching };
}

export function WebSearchTrail({
  trail,
}: {
  trail: WebSearchTrailData;
}) {
  const sitesLabelId = useId();
  const visibleSites = trail.sites.slice(0, MAX_VISIBLE_SITES);
  const extraSites = Math.max(0, trail.sites.length - visibleSites.length);

  return (
    <div
      className={styles.trail}
      data-testid="web-search-trail"
      aria-label="Web search trail"
    >
      {trail.queries.length > 0 && (
        <div className={styles.row} role="list" aria-label="Search queries">
          {trail.queries.map((item) => (
            <span
              key={item.query}
              role="listitem"
              className={`${styles.queryChip} ${item.running ? styles.queryChipLive : ""}`}
              title={item.query}
            >
              <span className={styles.queryIcon} aria-hidden="true">
                <Search size={11} strokeWidth={1.9} />
              </span>
              <span className={styles.queryText}>{item.query}</span>
              {item.running && <span className={styles.liveDot} aria-hidden="true" />}
            </span>
          ))}
        </div>
      )}

      {visibleSites.length > 0 && (
        <div className={styles.sitesWrap}>
          <span id={sitesLabelId} className={styles.sitesLabel}>
            {trail.isSearching ? "Reading" : "Reviewed"}
          </span>
          <div className={styles.sitesRow} role="list" aria-labelledby={sitesLabelId}>
            {visibleSites.map((site, idx) => (
              <a
                key={site.host}
                role="listitem"
                href={site.url}
                target="_blank"
                rel="noreferrer noopener"
                className={`${styles.siteChip} ${site.running ? styles.siteChipLive : ""}`}
                style={{ animationDelay: `${idx * 45}ms` }}
                title={site.title ? `${site.title} (${site.host})` : site.host}
              >
                <SourceFavicon host={site.host} size={14} shape="rounded" />
                <span className={styles.siteHost}>{site.host}</span>
                {site.running && <span className={styles.liveDot} aria-hidden="true" />}
              </a>
            ))}
            {extraSites > 0 && (
              <span role="listitem" className={styles.moreChip} aria-label={`${extraSites} more websites`}>
                +{extraSites}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
