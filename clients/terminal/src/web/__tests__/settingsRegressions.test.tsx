/**
 * Regression test suite pinning all 17 P0 + P1 fixes from the Package 7 Settings Hub
 * & Calendar Connections review so none can silently regress.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef } from "react";

import { useTheme } from "../../app/theme";
import { AsrStatusPanel } from "../../surfaces/asrStatus";
import { CalendarConnectionsPanel } from "../../surfaces/calendarConnections";
import { GitHubTokenCard, TokensPanel } from "../../surfaces/tokens";
import { WordListCard } from "../../surfaces/WordListCard";
import { EmailNotificationsCard } from "../EmailNotificationsCard";
import { SettingsView } from "../SettingsView";
import { SharedWorkspacesPanel } from "../SharedWorkspacesPanel";
import { LucianAudioPreviewPlayer } from "../lucian/LucianAudioPreviewPlayer";
import { LucianEmptyState } from "../lucian/LucianEmptyState";
import { LucianInviteCard } from "../lucian/LucianInviteCard";
import { LucianSelectListbox } from "../lucian/LucianSelectListbox";
import { LucianStatusBars } from "../lucian/LucianStatusBars";
import { LucianSyncStatus } from "../lucian/LucianSyncStatus";

vi.mock("../../surfaces/tokensApi", () => ({
  TOKEN_SCOPES: ["bot", "tx", "browser"],
  listTokens: vi.fn(),
  createToken: vi.fn(),
  revokeToken: vi.fn(),
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  getGitToken: vi.fn(),
  setGitToken: vi.fn(),
  readAttachedWorkspaces: vi.fn(),
  readActiveSet: vi.fn(),
  listSharedMemberships: vi.fn(),
  listWorkspaceMembers: vi.fn(),
  listWorkspaceInvites: vi.fn(),
  mintInvite: vi.fn(),
  sendWorkspaceInviteLinkByEmail: vi.fn(),
  createSharedWorkspace: vi.fn(),
  leaveWorkspace: vi.fn(),
  removeWorkspaceMember: vi.fn(),
  revokeWorkspaceInvite: vi.fn(),
  setSharedActive: vi.fn(),
  setWorkspaceMemberRole: vi.fn(),
  shareEnableWorkspace: vi.fn(),
}));

import * as tokensApi from "../../surfaces/tokensApi";
import * as workspaceApi from "../../surfaces/workspaceApi";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.querySelectorAll(".u473-fly").forEach((n) => n.remove());
  document.documentElement.removeAttribute("data-theme");
});

describe("P0 #1, P0 #2, P1 #11 — SharedWorkspacesPanel & LucianInviteCard", () => {
  it("keeps LucianInviteCard mounted during silent post-submit refresh and shows 'Sent' for emailed invites", async () => {
    const membersReload = deferred<never[]>();
    let memberCalls = 0;

    vi.mocked(workspaceApi.readAttachedWorkspaces).mockResolvedValue({ active: null, slots: {} });
    vi.mocked(workspaceApi.readActiveSet).mockResolvedValue({ subject: "u_1", active: [] });
    vi.mocked(workspaceApi.listSharedMemberships).mockResolvedValue([
      { workspace_id: "eng-syncs", role: "owner" } as never,
    ]);
    vi.mocked(workspaceApi.listWorkspaceMembers).mockImplementation(async () => {
      memberCalls += 1;
      if (memberCalls === 1) {
        return [{ subject: "u_1", email: "owner@company.com", role: "owner" } as never];
      }
      return membersReload.promise;
    });
    vi.mocked(workspaceApi.listWorkspaceInvites).mockResolvedValue([]);
    vi.mocked(workspaceApi.mintInvite).mockResolvedValue({
      token: "inv_silent_1",
      email_delivery: { sent: ["alice@company.com"], failed: [], skipped: false },
    } as never);

    render(<SharedWorkspacesPanel />);
    const inviteCard = await screen.findByTestId("lucian-invite-card");
    const emailInput = within(inviteCard).getByLabelText("Optional invite emails") as HTMLInputElement;

    fireEvent.change(emailInput, { target: { value: "alice@company.com" } });
    fireEvent.keyDown(emailInput, { key: "Enter" });
    fireEvent.click(within(inviteCard).getByRole("button", { name: /Send invites/i }));

    // While the silent background refresh is still pending, LucianInviteCard stays mounted
    await waitFor(() => expect(workspaceApi.mintInvite).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("lucian-invite-card")).toBe(inviteCard);

    membersReload.resolve([{ subject: "u_1", email: "owner@company.com", role: "owner" } as never]);

    // Emailed invite displays "Sent" (not "Created")
    expect(await within(inviteCard).findByText("Sent")).toBeTruthy();
  });

  it("does not trap Tab/Shift+Tab on invalid draft, surfaces 'Already added', preserves invalid tokens on mixed input, and cleans up flying nodes on unmount", async () => {
    const submitGate = deferred<boolean>();
    const onSubmit = vi.fn(() => submitGate.promise);

    const view = render(
      <LucianInviteCard
        members={[{ id: "u_1", label: "owner@company.com" }]}
        role="contributor"
        onRoleChange={() => {}}
        mode="open"
        onModeChange={() => {}}
        busy={false}
        onSubmit={onSubmit}
      />,
    );

    const input = screen.getByLabelText("Optional invite emails") as HTMLInputElement;

    // P0 #2: Tab and Shift+Tab must NOT be prevented when draft is invalid
    fireEvent.change(input, { target: { value: "invalid-email" } });
    const tabEv = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    input.dispatchEvent(tabEv);
    expect(tabEv.defaultPrevented).toBe(false);

    const shiftTabEv = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    input.dispatchEvent(shiftTabEv);
    expect(shiftTabEv.defaultPrevented).toBe(false);

    // P1 #11: Mixed paste adds valid email and retains only invalid token in draft
    fireEvent.change(input, { target: { value: "alice@company.com, still-bad" } });
    expect(screen.getByText("alice@company.com")).toBeTruthy();
    expect(input.value).toBe("still-bad");

    // P1 #11: Deleting characters with Backspace does NOT re-trigger delimiter error spam
    fireEvent.change(input, { target: { value: "still-ba" } });
    expect(screen.queryByText("Enter a valid email address")).toBeNull();

    // P1 #11: Duplicate email shows "Already added" (not cleared by setFieldError(""))
    fireEvent.change(input, { target: { value: "alice@company.com" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("Already added")).toBeTruthy();

    // P0 #1: Unmounting mid-flight leaves no leaked .u473-fly portals and does not throw on resolution
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /Send invites/i }));
    view.unmount();

    await act(async () => {
      submitGate.resolve(true);
      await Promise.resolve();
    });
    expect(document.querySelectorAll(".u473-fly").length).toBe(0);
  });
});

describe("P0 #3, P0 #4, P1 #6, P1 #7, P1 #8 — CalendarConnectionsPanel & LucianEmptyState", () => {
  it("disables paused Auto-join switch with tabIndex=-1, keeps failed Sync/Edit honest, preserves last_error on refresh, and warns on 'needs attention'", async () => {
    let failSync = true;
    let failPatch = true;
    const calendars = [
      {
        id: "cal-1",
        name: "Work",
        ics_url_set: true,
        ics_url_masked: "calendar.google.com/….ics",
        auto_join: true,
        bot_name: "Work Notes",
        enabled: true,
      },
      {
        id: "cal-2",
        name: "Personal",
        ics_url_set: true,
        ics_url_masked: "calendar.google.com/….ics",
        auto_join: false,
        bot_name: "TINA",
        enabled: false,
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (u === "/api/user/calendars" && method === "GET") {
          return Response.json({ calendars });
        }
        if (u === "/api/user/calendars/cal-1/sync" && method === "POST") {
          if (failSync) {
            return new Response(JSON.stringify({ detail: "Upstream 503" }), { status: 503 });
          }
          return Response.json({ last_sync: "2026-12-11T10:00:00Z", counts: { created: 1, updated: 0 } });
        }
        if (u === "/api/user/calendars/cal-1/sync" && method === "GET") {
          return Response.json({});
        }
        if (u === "/api/user/calendars/cal-2/sync" && method === "GET") {
          return Response.json({});
        }
        if (u === "/api/user/calendars/cal-1" && method === "PATCH") {
          if (failPatch) {
            return new Response(JSON.stringify({ detail: "Validation rejected" }), { status: 422 });
          }
          return Response.json({ ...calendars[0], name: "Work Updated" });
        }
        if (u === "/api/user/calendars" && method === "POST") {
          return Response.json({
            id: "cal-3",
            name: "Attention Feed",
            ics_url_set: true,
            ics_url_masked: "example.com/….ics",
            auto_join: true,
            bot_name: "TINA",
            enabled: true,
          }, { status: 201 });
        }
        if (u === "/api/user/calendars/cal-3/sync" && method === "POST") {
          return Response.json({ last_error: "HTTP 403 feed forbidden" });
        }
        if (u === "/api/user/calendars/cal-3/sync" && method === "GET") {
          return Response.json({ last_error: "HTTP 403 feed forbidden" });
        }
        return Response.json({});
      }),
    );

    render(<CalendarConnectionsPanel />);
    await screen.findByText("Work");

    // P0 #3: Paused calendar's Auto-join switch is disabled & removed from tab order
    const autoJoins = screen.getAllByLabelText(/Auto-join/i, { selector: "input" }) as HTMLInputElement[];
    expect(autoJoins[0]!.disabled).toBe(false);
    expect(autoJoins[0]!.getAttribute("tabindex")).toBeNull();
    expect(autoJoins[1]!.disabled).toBe(true);
    expect(autoJoins[1]!.tabIndex).toBe(-1);

    // P0 #4 & P1 #7: Failed Sync now must NOT flash data-s="ok" and preserves last_error
    const syncButtons = screen.getAllByRole("button", { name: "Sync now" });
    fireEvent.click(syncButtons[0]!);
    await waitFor(() => expect(screen.getByTestId("lucian-inline-alert-danger").textContent).toContain("Upstream 503"));
    expect(syncButtons[0]!.getAttribute("data-s")).toBe("idle");
    expect(screen.getByText(/Last sync failed: Upstream 503/i)).toBeTruthy();

    // P1 #6: Failed EditPanel save keeps EditPanel open so user edits are not discarded
    const editButtons = screen.getAllByRole("button", { name: "Edit" });
    fireEvent.click(editButtons[0]!);
    const nameInput = screen.getByDisplayValue("Work") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Work Updated" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByTestId("lucian-inline-alert-danger").textContent).toContain("Validation rejected"));
    expect((screen.getByDisplayValue("Work Updated") as HTMLInputElement)).toBeTruthy();

    // P1 #7: Creating a calendar whose first sync returns last_error displays warning tone (not success)
    fireEvent.click(screen.getByRole("button", { name: "+ Add calendar" }));
    fireEvent.change(screen.getByLabelText("Calendar name"), { target: { value: "Attention Feed" } });
    fireEvent.change(screen.getByLabelText("Secret ICS address"), {
      target: { value: "https://example.com/team.ics" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    const statusBanner = await screen.findByText(/first sync needs attention/i);
    expect(statusBanner.closest('[data-testid="lucian-inline-alert-warn"]')).toBeTruthy();
  });

  it("P1 #8: LucianEmptyState does NOT trigger celebration when async onAction returns false", async () => {
    const onAction = vi.fn(async () => false);
    render(
      <LucianEmptyState
        title="No calendars"
        doneTitle="Connected!"
        description="Connect Google Calendar"
        actionLabel="Connect Google Calendar"
        onAction={onAction}
      />,
    );

    const btn = screen.getByRole("button", { name: /Connect Google Calendar/i });
    fireEvent.click(btn);
    await waitFor(() => expect(onAction).toHaveBeenCalledTimes(1));
    expect(btn.closest(".u440")?.className).not.toContain("is-done");
    expect(screen.getByRole("status").textContent).toBe("");
  });
});

describe("P0 #5, P1 #14, P1 #16 — LucianSelectListbox, TokensPanel, GitHubTokenCard", () => {
  it("exposes selected value in button accessible name, stops Escape in capture phase before modal listeners, and ignores modifier shortcuts in typeahead", () => {
    const outerEscape = vi.fn();
    const onWindowKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") outerEscape(e);
    };
    window.addEventListener("keydown", onWindowKey);
    const onChange = vi.fn();

    try {
      render(
        <LucianSelectListbox<string>
          label="Expiration"
          ariaLabel="Token expiration"
          value="never"
          onChange={onChange}
          options={[
            { value: "never", label: "Never expires", description: "Active until revoked", badge: "∞" },
            { value: "30", label: "30 days", description: "Short-lived", badge: "30" },
            { value: "90", label: "90 days", description: "Quarterly", badge: "90" },
          ]}
        />,
      );

      // P0 #5: Button accessible name includes label + selected option text
      const trigger = screen.getByRole("button", { name: /Expiration.*Never expires/i });
      expect(trigger.getAttribute("aria-activedescendant")).toBeNull();

      // Open listbox
      fireEvent.click(trigger);
      const listbox = screen.getByRole("listbox", { name: "Token expiration" });
      expect(listbox.getAttribute("aria-activedescendant")).toBeTruthy();

      // P1 #14: Ctrl+3 / Meta+3 must NOT trigger typeahead selection of "30 days"
      fireEvent.keyDown(listbox, { key: "3", metaKey: true });
      fireEvent.keyDown(listbox, { key: "3", ctrlKey: true });
      expect(listbox.getAttribute("aria-activedescendant")).toMatch(/-0$/);

      // P0 #5: Escape from focused listbox closes listbox in capture phase AND prevents outer Modal window listener
      fireEvent.keyDown(listbox, { key: "Escape" });
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(outerEscape).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onWindowKey);
    }
  });

  it("P1 #16: TokensPanel locks revoke button while revoke is in flight and GitHubTokenCard labels PAT input properly", async () => {
    const revokeGate = deferred<void>();
    vi.mocked(tokensApi.listTokens).mockResolvedValue([
      { id: 11, name: "CI Token", scopes: ["bot"], created_at: "2026-12-01T00:00:00Z", expires_at: null },
    ]);
    vi.mocked(tokensApi.revokeToken).mockImplementation(() => revokeGate.promise as never);
    vi.mocked(workspaceApi.getGitToken).mockResolvedValue({ configured: false } as never);

    render(
      <>
        <TokensPanel />
        <GitHubTokenCard />
      </>,
    );

    expect(await screen.findByText("CI Token")).toBeTruthy();
    const revokeBtn = screen.getByRole("button", { name: "Hold to revoke CI Token" }) as HTMLButtonElement;

    // Trigger hold-to-revoke completion via keyboard/pointer timer
    vi.useFakeTimers();
    try {
      fireEvent.keyDown(revokeBtn, { key: "Enter" });
      await act(async () => {
        vi.advanceTimersByTime(1400);
      });
    } finally {
      vi.useRealTimers();
    }

    expect(tokensApi.revokeToken).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(revokeBtn.disabled).toBe(true));

    await act(async () => {
      revokeGate.reject(new Error("boom"));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByText(/Couldn’t revoke token/i)).toBeTruthy());

    // GitHubTokenCard PAT input has aria-label, autoComplete="new-password", and Save/Cancel have type="button"
    const patInput = await screen.findByLabelText("GitHub personal access token");
    expect(patInput.getAttribute("autocomplete")).toBe("new-password");
    expect(screen.getByRole("button", { name: "Save token" }).getAttribute("type")).toBe("button");
  });
});

describe("P1 #9, P1 #10, P1 #12, P1 #13, P1 #15 — Email, WordList, Audio, StatusBars, useTheme", () => {
  it("P1 #9: EmailNotificationsCard preserves mail_minutes when toggling mail_rsvp returns partial JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "PUT") {
          // Server returns partial payload omitting mail_minutes
          return Response.json({});
        }
        return Response.json({ mail_minutes: false, mail_rsvp: false });
      }),
    );

    render(<EmailNotificationsCard email="user@tina.ai" />);
    const summarySw = await screen.findByRole("switch", { name: "Post-meeting summary email" });
    const rsvpSw = screen.getByRole("switch", { name: "Calendar invite RSVP" });
    await waitFor(() => expect((rsvpSw as HTMLInputElement).disabled).toBe(false));

    expect(summarySw.getAttribute("aria-checked")).toBe("false");
    expect(rsvpSw.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(rsvpSw);
    await waitFor(() => expect(rsvpSw.getAttribute("aria-checked")).toBe("true"));
    // mail_minutes MUST stay false (regression previously flipped it to nextValue=true)
    expect(summarySw.getAttribute("aria-checked")).toBe("false");
  });

  it("P1 #10: WordListCard keeps input focused during comma commit and allows Backspace×2 deletion at maxTerms", async () => {
    const postGate = deferred<Response>();
    let store = ["Alpha"];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const u = String(url);
        if (u === "/api/translation-glossary/terms" && init?.method === "POST") {
          return postGate.promise;
        }
        if (u === "/api/translation-glossary" && init?.method === "PUT") {
          const body = JSON.parse(String(init.body)) as { terms: string[] };
          store = body.terms;
          return Response.json({ terms: store, max_terms: 2 });
        }
        return Response.json({ terms: store, max_terms: 2 });
      }),
    );

    render(<WordListCard />);
    await screen.findByRole("button", { name: "Remove Alpha" });
    const input = screen.getByLabelText("Add glossary term") as HTMLInputElement;
    input.focus();
    expect(document.activeElement).toBe(input);

    // Commit a term via comma — input stays focused and readOnly (not disabled) while POST is in flight
    fireEvent.change(input, { target: { value: "Beta" } });
    fireEvent.keyDown(input, { key: "," });
    expect(input.disabled).toBe(false);
    expect(input.readOnly).toBe(true);
    expect(document.activeElement).toBe(input);

    store = ["Alpha", "Beta"];
    await act(async () => {
      postGate.resolve(Response.json({ terms: store, max_terms: 2, added: 1 }));
    });
    await screen.findByText("Beta");

    // Now at limit (2 / 2): input is readOnly (NOT disabled), Enter warns, Backspace×2 removes "Beta"
    expect(input.disabled).toBe(false);
    expect(input.readOnly).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText(/Word List is full/i)).toBeTruthy();

    fireEvent.keyDown(input, { key: "Backspace" });
    expect(screen.getByText(/Press Backspace again to remove “Beta”/)).toBeTruthy();
    fireEvent.keyDown(input, { key: "Backspace" });
    await waitFor(() => expect(screen.queryByText("Beta")).toBeNull());
    expect(input.readOnly).toBe(false);
  });

  it("P1 #12: LucianAudioPreviewPlayer snaps directly under reduced motion and syncs duration onEnded", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    );
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");

    function Harness() {
      const ref = useRef<HTMLAudioElement | null>(null);
      return <LucianAudioPreviewPlayer src="blob:voice" audioRef={ref} title="Trúc Ly" />;
    }

    const { container } = render(<Harness />);
    const audio = container.querySelector("audio") as HTMLAudioElement;
    rafSpy.mockClear();

    fireEvent.play(audio);
    // Reduced-motion morph snaps directly to PAUSE_PTS without morph rAF (only playback loop rAF)
    const leftPoly = container.querySelector("polygon.u007-l")!;
    expect(leftPoly.getAttribute("points")).toBe("11.00,9.00 17.00,9.00 17.00,31.00 11.00,31.00");

    // onEnded reads currentTarget.duration even when React duration state was 0
    Object.defineProperty(audio, "duration", { value: 12, configurable: true });
    fireEvent.ended(audio);
    expect(screen.getAllByText("0:12").length).toBeGreaterThanOrEqual(2);
  });

  it("P1 #13: AsrStatusPanel renders exact capacity bars when queue is full, and LucianStatusBars clamps edge tooltips + tones tags", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          backend: "funasr",
          state: "ready",
          checked_at_ms: Date.now(),
          service: {
            model: { asr_model: "Qwen3", vad_model: "fsmn-vad", device: "mps", requested_device: "mps" },
            queue: { active: 1, waiting: 7, capacity: 8, wait_limit_ms: 5000 },
            requests: { total: 2, errors: 1 },
            latency: {
              capture_ms: { count: 0, p50_ms: null, p95_ms: null },
              queue_ms: { count: 0, p50_ms: null, p95_ms: null },
              inference_ms: { count: 0, p50_ms: null, p95_ms: null },
              total_ms: { count: 0, p50_ms: null, p95_ms: null },
              audio_ms: { count: 0, p50_ms: null, p95_ms: null },
            },
            recent: [
              { request_id: "err-11111111", at_ms: Date.now(), source: "web", http_status: 500, queue_ms: 10, inference_ms: 100, total_ms: 120 },
            ],
          },
        }),
      ),
    );

    const { container } = render(<AsrStatusPanel />);
    await screen.findByText("Queue Admission");

    // Full queue (active 1 + waiting 7 == capacity 8): 8 slots total, ZERO muted available slots
    const queueRow = screen.getByRole("button", { name: /Queue Admission/i }).closest(".u238-it")!;
    const queueBars = queueRow.querySelectorAll(".u238-bar button");
    expect(queueBars.length).toBe(8);
    expect(queueRow.querySelectorAll(".u238-bar button.m").length).toBe(0);

    // Edge-aware tooltip on leftmost and rightmost bar
    fireEvent.focus(queueBars[0]!);
    expect(queueRow.querySelector(".u238-tt")?.className).toContain("is-left");
    fireEvent.focus(queueBars[7]!);
    expect(queueRow.querySelector(".u238-tt")?.className).toContain("is-right");

    // Uses --d CSS variable instead of inline transitionDelay so hover opacity is instant
    expect((queueBars[3] as HTMLElement).style.transitionDelay).toBe("");
    expect((queueBars[3] as HTMLElement).style.getPropertyValue("--d")).not.toBe("");

    // Error incident note carries data-tone="err" on <small>
    const errTag = container.querySelector('.u238-hx small[data-tone="err"]');
    expect(errTag?.textContent).toBe("HTTP 500");

    // Standalone LucianStatusBars sanity check
    expect(LucianStatusBars).toBeTypeOf("function");
  });

  it("P1 #15: useTheme reads DOM data-theme first and preserves light mode even when localStorage throws", () => {
    document.documentElement.setAttribute("data-theme", "light");
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError: storage blocked");
    });

    function Probe() {
      const [theme] = useTheme();
      return <span data-testid="theme-val">{theme}</span>;
    }

    render(<Probe />);
    expect(screen.getByTestId("theme-val").textContent).toBe("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    getItemSpy.mockRestore();
  });
});

describe("P2 #18, #19, #20, #21 — SettingsView a11y/search, Calendar bot_name/autofill, StatusBars a11y, SyncStatus live region", () => {
  it("P2 #18: SettingsView uses roving tabIndex + arrow keys on theme radiogroup and does not auto-switch section per search keystroke", async () => {
    document.documentElement.setAttribute("data-theme", "dark");
    window.history.replaceState({}, "", "/?nav=settings&settingsWorkspace=personal&settingsSection=appearance");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));

    render(<SettingsView isAdmin={false} />);

    const darkRadio = screen.getByRole("radio", { name: /Obsidian Dark/i });
    const lightRadio = screen.getByRole("radio", { name: /Paper Light/i });
    expect(darkRadio.tabIndex).toBe(0);
    expect(lightRadio.tabIndex).toBe(-1);

    // ArrowRight moves selection & focus to Paper Light
    darkRadio.focus();
    fireEvent.keyDown(darkRadio, { key: "ArrowRight" });
    expect(lightRadio.getAttribute("aria-checked")).toBe("true");
    expect(lightRadio.tabIndex).toBe(0);
    expect(darkRadio.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(lightRadio);

    // Typing into Search settings filters the rail without switching active section away from Appearance
    const searchInput = screen.getByLabelText("Search settings") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "Account" } });
    expect(screen.getByRole("heading", { name: "Appearance", level: 1 })).toBeTruthy();

    // Pressing Enter jumps to the top matched section
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(await screen.findByRole("heading", { name: "Account", level: 1 })).toBeTruthy();
  });

  it("P2 #19: EditPanel clearing custom bot_name resets to 'TINA' and Secret ICS inputs use autoComplete='new-password'", async () => {
    const patches: Array<Record<string, unknown>> = [];
    const cal = {
      id: "cal-1",
      name: "Work",
      ics_url_set: true,
      ics_url_masked: "calendar.google.com/….ics",
      auto_join: true,
      bot_name: "Work Notes",
      enabled: true,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (u === "/api/user/calendars" && method === "GET") {
          return Response.json({ calendars: [cal] });
        }
        if (u === "/api/user/calendars/cal-1" && method === "PATCH") {
          const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
          patches.push(body);
          return Response.json({ ...cal, ...body });
        }
        return Response.json({});
      }),
    );

    render(<CalendarConnectionsPanel />);
    await screen.findByText("Work");

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const replaceInput = screen.getByLabelText("Replace feed address for Work");
    expect(replaceInput.getAttribute("autocomplete")).toBe("new-password");

    // Clearing bot_name sends "TINA" instead of blocking save or sending 422 empty string
    const botInput = screen.getByLabelText("Bot name for Work") as HTMLInputElement;
    fireEvent.change(botInput, { target: { value: "   " } });
    const saveBtn = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);

    await waitFor(() => expect(patches).toEqual([{ bot_name: "TINA" }]));

    // Add calendar form Secret ICS input also uses autoComplete="new-password"
    fireEvent.click(screen.getByRole("button", { name: "+ Add calendar" }));
    expect(screen.getByLabelText("Secret ICS address").getAttribute("autocomplete")).toBe("new-password");
  });

  it("P2 #20: LucianStatusBars links tooltip via aria-describedby, dismisses on Escape, and toggles aria-controls/aria-hidden on disclosure", () => {
    render(
      <LucianStatusBars
        tone="ok"
        headline="Ready"
        subtitle="funasr"
        rows={[
          {
            id: "r1",
            name: "Pipeline",
            metric: "100%",
            leftAxis: "Oldest",
            rightAxis: "Latest",
            bars: [{ id: "b1", tone: "ok", heading: "Req 1", detail: "HTTP 200" }],
            notes: [{ id: "n1", tone: "ok", text: "Healthy", tag: "OK" }],
          },
        ]}
      />,
    );

    const toggle = screen.getByRole("button", { name: "Pipeline" });
    const controlsId = toggle.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    const disclosure = document.getElementById(controlsId!)!;
    expect(disclosure.getAttribute("aria-hidden")).toBe("true");

    fireEvent.click(toggle);
    expect(disclosure.getAttribute("aria-hidden")).toBe("false");

    const bar = screen.getByRole("button", { name: "Req 1: HTTP 200" });
    expect(bar.getAttribute("aria-describedby")).toBeNull();
    fireEvent.focus(bar);
    const tip = screen.getByRole("tooltip");
    expect(tip.id).toBeTruthy();
    expect(bar.getAttribute("aria-describedby")).toBe(tip.id);

    // Pressing Escape dismisses tooltip cleanly (WCAG 1.4.13)
    fireEvent.keyDown(bar, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(bar.getAttribute("aria-describedby")).toBeNull();
  });

  it("P2 #21: LucianSyncStatus keeps a stable polite live region across state transitions without role mutation", () => {
    const { rerender } = render(<LucianSyncStatus state="idle" text="Not synced yet" />);
    const el = screen.getByTestId("lucian-sync-status");
    expect(el.getAttribute("role")).toBeNull();
    expect(el.getAttribute("aria-live")).toBe("polite");
    expect(el.getAttribute("aria-atomic")).toBe("true");

    rerender(<LucianSyncStatus state="error" text="Last sync failed: timeout" />);
    expect(el.getAttribute("role")).toBeNull();
    expect(el.getAttribute("aria-live")).toBe("polite");
    expect(el.getAttribute("data-s")).toBe("error");
  });
});
