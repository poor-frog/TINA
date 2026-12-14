import { createHash } from "node:crypto";
import type { Page, Request, Route } from "@playwright/test";

export interface MockApiOptions {
  authenticated?: boolean;
  providers?: { google: boolean; microsoft: boolean };
  userName?: string;
  userEmail?: string;
}

export interface SavedDocumentRecord {
  slug: string;
  path: string;
  content: string;
  expectedSha256: string | null;
}

export interface MockApiHandle {
  pageErrors: string[];
  consoleErrors: string[];
  failedRequests: string[];
  unhandledRequests: Array<{ method: string; path: string }>;
  chatRequests: Array<Record<string, unknown>>;
  savedDocuments: SavedDocumentRecord[];
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function isoDateOffset(daysFromNow: number): string {
  const target = new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000);
  return target.toISOString().slice(0, 10);
}

function safeJsonBody<T>(req: Request): T | null {
  try {
    const parsed = req.postDataJSON() as T | null;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isExpectedHttpStatusConsoleNoise(text: string): boolean {
  // Chromium automatically logs a console error whenever a fetch receives an expected 401/404
  // (e.g. unauthenticated `/api/auth/me` -> 401, non-admin `/api/admin/me` -> 404,
  // or absent `/api/discussion-reviews/{id}` -> 404).
  return /^Failed to load resource: the server responded with a status of (401|404)\b/.test(text);
}

function makeMeetingFixtures() {
  const now = Date.now();
  const pastStart = new Date(now - 3 * 60 * 60 * 1000).toISOString();
  const pastEnd = new Date(now - 2.5 * 60 * 60 * 1000).toISOString();
  const futureStart = new Date(now + 2 * 60 * 60 * 1000).toISOString();
  const dueSoon = isoDateOffset(4);
  const dueNext = isoDateOffset(6);

  const meeting60 = {
    id: 60,
    platform: "google_meet",
    native_meeting_id: "bha-zisu-nha",
    status: "completed",
    start_time: pastStart,
    end_time: pastEnd,
    constructed_meeting_url: "https://meet.google.com/bha-zisu-nha",
    data: {
      title: "Weekly TINA Review",
      participants: ["Quang Thanh", "Minh Anh"],
      languages: ["en", "vi"],
      metadata: {
        tina_summary:
          "Team reviewed Playwright bot reliability, agreed to ship automated E2E smoke tests for the Web UI, and assigned Q4 pricing deck follow-ups.",
        tina_summary_claims: [
          {
            title: "Playwright E2E Rollout",
            text: "Ship 6 hermetic Playwright E2E smoke tests covering Home, Meeting Detail, Tasks, Knowledge, and Ask Tina.",
            start_ms: 12_000,
            segment_id: "seg-2",
          },
        ],
        tina_chapters: [
          {
            title: "Bot Stability & Tracing",
            summary: "Confirmed Patchright migration and sanitized join-trace uploads.",
            start_ms: 0,
            segment_id: "seg-1",
          },
          {
            title: "Web UI E2E Plan",
            summary: "Scoped 6 deterministic Playwright smoke specs for terminal.",
            start_ms: 48_000,
            segment_id: "seg-3",
          },
        ],
        tina_decisions: [
          {
            text: "Adopt Playwright E2E smoke checks for every core Web UI surface.",
            owner: "Quang Thanh",
            start_ms: 48_000,
            segment_id: "seg-3",
          },
        ],
        tina_action_items: [
          {
            text: "Finalize Q4 pricing deck before Friday",
            owner: "Quang Thanh",
            due: dueNext,
            start_ms: 72_000,
            segment_id: "seg-4",
          },
          {
            text: "Audit staging alerts and trace retention budget",
            owner: "Minh Anh",
            due: dueSoon,
            start_ms: 48_000,
            segment_id: "seg-3",
          },
        ],
        tina_questions: [
          {
            text: "Can the E2E suite run without hitting live Postgres or LLM endpoints?",
            status: "answered",
            answer_summary: "Yes, via deterministic Playwright API route fixtures.",
            start_ms: 24_000,
            segment_id: "seg-2",
          },
        ],
        tina_sentiment: {
          positive_pct: 60,
          neutral_pct: 30,
          negative_pct: 10,
          moments: [
            {
              polarity: "positive",
              reason: "Strong confidence in Patchright stability and zero-leak join traces.",
              start_ms: 12_000,
              segment_id: "seg-1",
            },
            {
              polarity: "negative",
              reason: "Concern about regressions in Home and Tasks without browser E2E checks.",
              start_ms: 48_000,
              segment_id: "seg-3",
            },
          ],
        },
        tina_meeting_type: "tech_review",
      },
      recordings: [],
      docs: [],
    },
  };

  const meeting61 = {
    id: 61,
    platform: "google_meet",
    native_meeting_id: "q4l-sync-abc",
    status: "scheduled",
    start_time: null,
    end_time: null,
    constructed_meeting_url: "https://meet.google.com/q4l-sync-abc",
    data: {
      title: "Q4 Launch Sync",
      scheduled_at: futureStart,
      auto_join: true,
      participants: ["Quang Thanh", "Minh Anh"],
      attendees: [
        { email: "quang@tina.test", name: "Quang Thanh", partstat: "accepted" },
        { email: "minh@tina.test", name: "Minh Anh", partstat: "accepted" },
      ],
    },
  };

  const baseEpochSec = Math.floor((now - 3 * 60 * 60 * 1000) / 1000);
  const transcript60 = {
    segments: [
      {
        segment_id: "seg-1",
        revision: 1,
        speaker: "Quang Thanh",
        speaker_id: "spk-1",
        speaker_key: "spk-1",
        speaker_status: "confirmed",
        start: baseEpochSec + 0,
        end: baseEpochSec + 22,
        text: "Welcome everyone. Patchright migration and join-trace sanitization are both green in staging.",
        completed: true,
      },
      {
        segment_id: "seg-2",
        revision: 1,
        speaker: "Minh Anh",
        speaker_id: "spk-2",
        speaker_key: "spk-2",
        speaker_status: "confirmed",
        start: baseEpochSec + 24,
        end: baseEpochSec + 46,
        text: "Can the E2E suite run without hitting live Postgres or LLM endpoints?",
        completed: true,
      },
      {
        segment_id: "seg-3",
        revision: 1,
        speaker: "Quang Thanh",
        speaker_id: "spk-1",
        speaker_key: "spk-1",
        speaker_status: "confirmed",
        start: baseEpochSec + 48,
        end: baseEpochSec + 70,
        text: "Yes, we need to audit staging alerts and add Playwright smoke tests so regressions never slip through.",
        completed: true,
      },
      {
        segment_id: "seg-4",
        revision: 1,
        speaker: "Minh Anh",
        speaker_id: "spk-2",
        speaker_key: "spk-2",
        speaker_status: "confirmed",
        start: baseEpochSec + 72,
        end: baseEpochSec + 95,
        text: "Action item: Quang will finalize Q4 pricing deck before Friday and share the link in Knowledge.",
        completed: true,
      },
    ],
    recordings: [],
    data: {
      processed: {
        views: [
          {
            id: "copilot-notes",
            status: "completed",
            doc: { notes: [] },
          },
        ],
      },
    },
  };

  return { meeting60, meeting61, transcript60, dueSoon, dueNext };
}

function seedWorkspaceDocs(dueSoon: string, dueNext: string): Map<string, { content: string; sha256: string }> {
  const store = new Map<string, { content: string; sha256: string }>();
  const put = (slug: string, path: string, content: string) => {
    store.set(`${slug}::${path}`, { content, sha256: sha256(content) });
  };

  put(
    "personal",
    "kg/entities/task/task-personal-1.md",
    [
      "---",
      "type: task",
      'title: "Finalize Q4 pricing deck"',
      "state: open",
      "priority: high",
      'assignee: "Quang Thanh"',
      `due: "${dueNext}"`,
      'meeting_id: "60"',
      'meeting_title: "Weekly TINA Review"',
      "---",
      "",
      "Review final pricing tiers with finance before Friday.",
      "",
    ].join("\n"),
  );

  put(
    "personal",
    "kg/entities/project/roadmap-q4.md",
    [
      "---",
      "type: project",
      'title: "Roadmap Q4"',
      "---",
      "",
      "# Roadmap Q4",
      "",
      "Ship Playwright E2E smoke suite and Patchright join reliability milestones.",
      "",
    ].join("\n"),
  );

  put(
    "product-team",
    "kg/entities/task/task-shared-1.md",
    [
      "---",
      "type: task",
      'title: "Audit staging alerts"',
      "state: open",
      "priority: medium",
      'assignee: "Minh Anh"',
      `due: "${dueSoon}"`,
      "---",
      "",
      "Verify alert thresholds and signal tape retention budget.",
      "",
    ].join("\n"),
  );

  put(
    "product-team",
    "kg/entities/project/team-handbook.md",
    [
      "---",
      "type: project",
      'title: "Team Handbook"',
      "---",
      "",
      "# Team Handbook",
      "",
      "Release checklist and incident response runbook.",
      "",
    ].join("\n"),
  );

  return store;
}

/**
 * Install deterministic client-side `/api/**` and `/ws` fixtures on a Playwright `Page`.
 * Keeps E2E runs fast, offline-safe, and completely isolated from any live DB/LLM state,
 * while surfacing uncaught page errors, console errors, failed requests, and unhandled API routes.
 */
export async function installMockApi(page: Page, opts: MockApiOptions = {}): Promise<MockApiHandle> {
  const authenticated = opts.authenticated ?? true;
  const providers = opts.providers ?? { google: true, microsoft: true };
  const userName = opts.userName ?? "Quang Thanh";
  const userEmail = opts.userEmail ?? "quang@tina.test";

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  const unhandledRequests: Array<{ method: string; path: string }> = [];
  const chatRequests: Array<Record<string, unknown>> = [];
  const savedDocuments: SavedDocumentRecord[] = [];

  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (isExpectedHttpStatusConsoleNoise(text)) return;
    consoleErrors.push(text);
  });

  page.on("requestfailed", (req) => {
    const reason = req.failure()?.errorText || "unknown";
    if (reason === "net::ERR_ABORTED") return;
    failedRequests.push(`${req.method()} ${req.url()} (${reason})`);
  });

  if (authenticated) {
    await page.addInitScript((email: string) => {
      try {
        localStorage.setItem(`tina.terminal.onboarded.${email}`, "1");
      } catch { /* ignore */ }
    }, userEmail);
  }

  // Silence live WebSocket attempts against the `/ws` gateway without interfering with Next HMR.
  await page.routeWebSocket(/\/ws(?:$|\?)/, (ws) => {
    ws.onMessage(() => { /* no-op */ });
  });

  const { meeting60, meeting61, transcript60, dueSoon, dueNext } = makeMeetingFixtures();
  const meetings = [meeting60, meeting61];
  const docs = seedWorkspaceDocs(dueSoon, dueNext);
  let purposePersonal = "Personal knowledge base and meeting action tracker";
  let purposeShared = "Shared product engineering decisions and runbooks";
  let mailMinutes = false;

  const listFilesForSlug = (slugKey: string): string[] => {
    const prefix = `${slugKey}::`;
    return [...docs.keys()]
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length))
      .sort();
  };

  await page.route("**/api/**", async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;
    const method = req.method().toUpperCase();

    // ── Auth & Admin Gates ──
    if (pathname === "/api/auth/me" && method === "GET") {
      if (!authenticated) {
        return route.fulfill({ status: 401, json: { error: "Unauthorized" } });
      }
      return route.fulfill({
        status: 200,
        json: {
          user: { name: userName, email: userEmail, image: null },
          workspacePilot: true,
          hideModelSettings: false,
          extensionStoreUrl: null,
        },
      });
    }
    if (pathname === "/api/auth/providers" && method === "GET") {
      return route.fulfill({ status: 200, json: providers });
    }
    if (pathname === "/api/auth/instance" && method === "GET") {
      return route.fulfill({ status: 200, json: { admin_exists: true } });
    }
    if (pathname === "/api/auth/login" && method === "POST") {
      return route.fulfill({ status: 200, json: { ok: true } });
    }
    if (pathname === "/api/auth/logout" && method === "POST") {
      return route.fulfill({ status: 200, json: { ok: true } });
    }
    if (pathname === "/api/admin/me" || pathname.startsWith("/api/admin/settings/")) {
      return route.fulfill({ status: 404, json: { detail: "Not admin" } });
    }

    // ── Meetings, Transcripts & Post-Meeting Artifacts ──
    if (pathname === "/api/meetings" && method === "GET") {
      return route.fulfill({ status: 200, json: { meetings } });
    }
    const voiceAssistMatch = pathname.match(/^\/api\/meetings\/([^/]+)\/voice-assistant$/);
    if (voiceAssistMatch && method === "GET") {
      return route.fulfill({ status: 200, json: { replies: [], chatgpt_plan_issue: null } });
    }
    const meetingMatch = pathname.match(/^\/api\/meetings\/([^/]+)$/);
    if (meetingMatch && method === "GET") {
      const found = meetings.find((m) => String(m.id) === meetingMatch[1]);
      return found
        ? route.fulfill({ status: 200, json: found })
        : route.fulfill({ status: 404, json: { detail: "Meeting not found" } });
    }
    if (pathname === "/api/transcripts/by-id/60" && method === "GET") {
      return route.fulfill({ status: 200, json: transcript60 });
    }
    if (pathname.match(/^\/api\/transcripts\/by-id\/[^/]+$/) && method === "GET") {
      return route.fulfill({ status: 200, json: { segments: [], recordings: [] } });
    }
    if (pathname.match(/^\/api\/transcripts\/by-id\/[^/]+\/memory$/) && method === "GET") {
      return route.fulfill({ status: 200, json: { items: [], citations: [] } });
    }
    if (pathname.match(/^\/api\/transcripts\/by-id\/[^/]+\/speakers$/) && method === "GET") {
      return route.fulfill({ status: 200, json: { speakers: [] } });
    }
    if (pathname.match(/^\/api\/transcripts\/by-id\/[^/]+\/state$/) && method === "GET") {
      return route.fulfill({
        status: 200,
        json: {
          configured: false,
          enabled: false,
          can_configure: false,
          readonly: true,
          revision: 0,
          items: [],
        },
      });
    }
    const transStreamMatch = pathname.match(/^\/api\/meeting-translations\/(\d+)\/stream$/);
    if (transStreamMatch && method === "GET") {
      return route.fulfill({
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        },
        body: `data: ${JSON.stringify({ type: "done" })}\n\n`,
      });
    }
    const transSnapshotMatch = pathname.match(/^\/api\/meeting-translations\/(\d+)$/);
    if (transSnapshotMatch && (method === "GET" || method === "POST")) {
      return route.fulfill({
        status: 200,
        json: {
          version: "meeting-translation.v2",
          meeting_id: Number(transSnapshotMatch[1]),
          status: "complete",
          total: 0,
          completed: 0,
          retry_after: 0,
          can_advance: false,
          groups: [],
        },
      });
    }
    if (pathname.startsWith("/api/discussion-reviews/")) {
      return route.fulfill({ status: 404, json: { detail: "No review" } });
    }
    if (pathname.match(/^\/api\/post-meeting-draft\/[^/]+$/) && method === "GET") {
      return route.fulfill({ status: 200, json: { workspaces: [], job: null } });
    }

    // ── Workspace, Knowledge & Tasks ──
    if (pathname === "/api/workspace/init" && method === "POST") {
      return route.fulfill({ status: 200, json: { workspace: "personal", seeded: false, already_initialized: true } });
    }
    if (pathname === "/api/workspace/active" && method === "GET") {
      return route.fulfill({
        status: 200,
        json: {
          subject: userEmail,
          active: [
            { slug: "seed", repo: null, ref: null, role: "private", path: "/workspaces/personal", write: true, primary: true, name: "My workspace" },
            { slug: "product-team", repo: null, ref: null, role: "shared", path: "/workspaces/product-team", write: true, primary: false, name: "Product Team" },
          ],
        },
      });
    }
    if (pathname === "/api/workspace/attached" && method === "GET") {
      return route.fulfill({
        status: 200,
        json: {
          active: "seed",
          slots: {
            seed: { repo: null, ref: null, name: "My workspace" },
            "product-team": { repo: null, ref: null, name: "Product Team" },
          },
          published_url: null,
        },
      });
    }
    if (pathname === "/api/workspace/shared" && method === "GET") {
      return route.fulfill({
        status: 200,
        json: {
          memberships: [
            { workspace_id: "product-team", role: "owner", added_at: "2026-12-01T00:00:00Z" },
          ],
        },
      });
    }
    if (pathname === "/api/workspace/tree" && method === "GET") {
      const slugParam = url.searchParams.get("slug");
      const slugKey = slugParam && slugParam !== "seed" ? slugParam : "personal";
      if (slugParam === "_global") {
        return route.fulfill({ status: 200, json: { files: [] } });
      }
      return route.fulfill({ status: 200, json: { files: listFilesForSlug(slugKey) } });
    }
    if (pathname === "/api/workspace/file" && method === "GET") {
      const filePath = url.searchParams.get("path") || "";
      const slugParam = url.searchParams.get("slug");
      const slugKey = slugParam && slugParam !== "seed" ? slugParam : "personal";
      const entry = docs.get(`${slugKey}::${filePath}`);
      if (!entry) return route.fulfill({ status: 404, json: { detail: "Not found" } });
      return route.fulfill({ status: 200, json: { content: entry.content } });
    }
    if (pathname === "/api/workspace/document") {
      if (method === "GET") {
        const filePath = url.searchParams.get("path") || "";
        const slugParam = url.searchParams.get("slug");
        const slugKey = slugParam && slugParam !== "seed" ? slugParam : "personal";
        const entry = docs.get(`${slugKey}::${filePath}`);
        if (!entry) return route.fulfill({ status: 404, json: { detail: "Not found" } });
        return route.fulfill({ status: 200, json: { content: entry.content, sha256: entry.sha256, writable: true } });
      }
      if (method === "PUT") {
        const body = safeJsonBody<{
          path?: string;
          content?: string;
          slug?: string | null;
          expected_sha256?: string | null;
        }>(req);
        if (!body || typeof body.path !== "string" || typeof body.content !== "string") {
          return route.fulfill({ status: 400, json: { detail: "Invalid document payload" } });
        }
        const slugKey = body.slug && body.slug !== "seed" ? body.slug : "personal";
        const storeKey = `${slugKey}::${body.path}`;
        const existing = docs.get(storeKey);
        const expectedSha256 = body.expected_sha256 ?? null;
        if (expectedSha256 !== null) {
          if (!existing || existing.sha256 !== expectedSha256) {
            return route.fulfill({ status: 409, json: { detail: "Document changed concurrently" } });
          }
        } else if (existing) {
          return route.fulfill({ status: 409, json: { detail: "Document already exists" } });
        }
        const digest = sha256(body.content);
        docs.set(storeKey, { content: body.content, sha256: digest });
        savedDocuments.push({ slug: slugKey, path: body.path, content: body.content, expectedSha256 });
        return route.fulfill({ status: 200, json: { sha256: digest, commit: "abc1234", commit_error: null } });
      }
    }
    if (pathname === "/api/workspace/document/delete" && method === "POST") {
      const body = safeJsonBody<{ path?: string; slug?: string | null; expected_sha256?: string }>(req);
      if (!body || typeof body.path !== "string") {
        return route.fulfill({ status: 400, json: { detail: "Invalid delete payload" } });
      }
      const slugKey = body.slug && body.slug !== "seed" ? body.slug : "personal";
      const storeKey = `${slugKey}::${body.path}`;
      const existing = docs.get(storeKey);
      if (!existing) return route.fulfill({ status: 404, json: { detail: "Not found" } });
      if (body.expected_sha256 && existing.sha256 !== body.expected_sha256) {
        return route.fulfill({ status: 409, json: { detail: "Document changed concurrently" } });
      }
      docs.delete(storeKey);
      return route.fulfill({ status: 200, json: { deleted: body.path } });
    }
    if (pathname === "/api/workspace/tasks/sync-meetings" && method === "POST") {
      return route.fulfill({
        status: 200,
        json: { synced: 0, meetings_checked: meetings.length, created_paths: [] },
      });
    }
    if (pathname === "/api/workspace/git" && method === "GET") {
      return route.fulfill({
        status: 200,
        json: {
          branch: "main",
          changes: [],
          commits: [
            {
              sha: "a1b2c3d4",
              msg: "Add Q4 roadmap milestones and E2E test plan",
              when: "2 hours ago",
              author: userName,
              kind: "you",
              files: ["kg/entities/project/roadmap-q4.md"],
              ts: Math.floor(Date.now() / 1000) - 7200,
            },
          ],
        },
      });
    }
    if (pathname === "/api/workspace/git-remote-status" && method === "GET") {
      return route.fulfill({
        status: 200,
        json: { has_home: false, remote: null, url: null, branch: "main", tracked: false, ahead: 0, behind: 0 },
      });
    }
    if (pathname === "/api/workspace/purpose") {
      if (method === "POST") {
        const body = safeJsonBody<{ slug?: string | null; purpose?: string }>(req) ?? {};
        const next = (body.purpose ?? "").trim();
        if (body.slug === "product-team") purposeShared = next;
        else purposePersonal = next;
        return route.fulfill({ status: 200, json: { purpose: next } });
      }
      const slugParam = url.searchParams.get("slug");
      return route.fulfill({
        status: 200,
        json: { purpose: slugParam === "product-team" ? purposeShared : purposePersonal },
      });
    }
    if (pathname === "/api/workspace/search" && method === "GET") {
      const q = (url.searchParams.get("q") || "").trim().toLowerCase();
      const slugParam = url.searchParams.get("slug");
      const slugKey = slugParam && slugParam !== "seed" ? slugParam : "personal";
      const hits: Array<{ path: string; line: number; text: string }> = [];
      for (const [k, v] of docs.entries()) {
        if (!k.startsWith(`${slugKey}::`)) continue;
        const p = k.slice(`${slugKey}::`.length);
        if (!q || p.toLowerCase().includes(q) || v.content.toLowerCase().includes(q)) {
          const lineText = v.content.split("\n").find((l) => l.toLowerCase().includes(q)) || p;
          hits.push({ path: p, line: 1, text: lineText.slice(0, 120) });
        }
      }
      return route.fulfill({ status: 200, json: { hits } });
    }
    if (pathname === "/api/workspace/members" && method === "GET") {
      return route.fulfill({
        status: 200,
        json: {
          members: [
            { subject: userEmail, role: "owner", email: userEmail, added_at: "2026-12-01T00:00:00Z" },
            { subject: "minh@tina.test", role: "contributor", email: "minh@tina.test", added_at: "2026-12-02T00:00:00Z" },
          ],
        },
      });
    }
    if (pathname === "/api/workspace/invites" && method === "GET") {
      return route.fulfill({ status: 200, json: { invites: [] } });
    }
    if (pathname === "/api/workspace/git-token" && method === "GET") {
      return route.fulfill({ status: 200, json: { set: false, masked: null } });
    }
    if (pathname.startsWith("/api/workspace/meeting-knowledge/")) {
      if (pathname.endsWith("/voice-drafts") && method === "GET") {
        return route.fulfill({ status: 200, json: { drafts: [] } });
      }
      if (pathname.endsWith("/sync-tasks") && method === "POST") {
        return route.fulfill({ status: 200, json: { created: 0, skipped: 0, paths: [] } });
      }
      if (method === "GET") {
        return route.fulfill({
          status: 200,
          json: {
            documents: [],
            answers: [],
            segment_count: transcript60.segments.length,
            facts: [],
          },
        });
      }
    }

    // ── Ask Tina Chat & Sessions ──
    if (pathname === "/api/sessions" && method === "GET") {
      return route.fulfill({ status: 200, json: { sessions: [] } });
    }
    if (pathname.match(/^\/api\/sessions\/[^/]+\/history$/) && method === "GET") {
      return route.fulfill({ status: 200, json: { turns: [] } });
    }
    if (pathname === "/api/chat" && method === "POST") {
      const payload = safeJsonBody<Record<string, unknown>>(req) ?? {};
      chatRequests.push(payload);
      const reply =
        "Weekly TINA Review confirmed Patchright stability and scheduled two action items: finalizing the Q4 pricing deck and auditing staging alerts.";
      const events = [
        { type: "turn-start", turn_id: "turn-e2e-1" },
        { type: "message-delta", text: "Weekly TINA Review confirmed Patchright stability " },
        { type: "message-delta", text: "and scheduled two action items: finalizing the Q4 pricing deck and auditing staging alerts." },
        { type: "done", ok: true, reply },
        { type: "turn-complete" },
      ];
      const sseBody = events
        .map((ev, idx) => `id: ${idx + 1}\ndata: ${JSON.stringify(ev)}\n\n`)
        .join("");
      return route.fulfill({
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
        },
        body: sseBody,
      });
    }

    // ── Routines / Calendars / Models / Settings ──
    if (pathname === "/api/routines" && method === "GET") {
      return route.fulfill({ status: 200, json: { routines: [] } });
    }
    if ((pathname === "/api/user/calendars" || pathname === "/api/user/calendar") && method === "GET") {
      return route.fulfill({ status: 200, json: { connections: [], connected: false } });
    }
    if (pathname === "/api/user/models" && method === "GET") {
      return route.fulfill({ status: 200, json: { mode: "custom", model: "claude-sonnet-4-5" } });
    }
    if (pathname === "/api/user/transcription" && method === "GET") {
      return route.fulfill({ status: 200, json: { mode: "local" } });
    }
    if (pathname === "/api/translation-glossary" && method === "GET") {
      return route.fulfill({ status: 200, json: { terms: [] } });
    }
    if (pathname === "/api/person-settings") {
      if (method === "PUT") {
        const body = safeJsonBody<{ mail_minutes?: boolean }>(req);
        if (typeof body?.mail_minutes === "boolean") mailMinutes = body.mail_minutes;
      }
      return route.fulfill({ status: 200, json: { mail_minutes: mailMinutes } });
    }

    // Fail-loud tracking for any unmocked `/api/**` request so renamed/broken endpoints never hide behind a silent 200.
    unhandledRequests.push({ method, path: pathname });
    return route.fulfill({
      status: 501,
      json: { detail: `Unhandled E2E mock route: ${method} ${pathname}` },
    });
  });

  return {
    pageErrors,
    consoleErrors,
    failedRequests,
    unhandledRequests,
    chatRequests,
    savedDocuments,
  };
}
