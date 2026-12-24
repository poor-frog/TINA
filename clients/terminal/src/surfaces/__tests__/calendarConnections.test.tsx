/** Settings → Calendar, the multi-calendar manager (#1150 plural API).
 *
 *  The behaviours worth pinning are the ones a refactor would quietly lose: the secret feed is
 *  never rendered or prefilled, the ten-connection cap is stated in the UI instead of arriving as
 *  a surprise 409, disconnect says what it destroys BEFORE it fires, and a PATCH that changes what
 *  gets joined is followed by the sync that reconciles already-imported meetings (while a rename,
 *  which changes nothing downstream, is not).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";

import { CalendarConnectionsPanel, patchNeedsSync, syncLine, feedLine, disconnectWarning } from "../calendarConnections";
import type { CalendarConnection } from "../plannedApi";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const SECRET = "https://calendar.google.com/calendar/ical/x/private-SUPERSECRET/basic.ics";

function cal(over: Partial<CalendarConnection> = {}): CalendarConnection {
  return {
    id: "cal-1", name: "Work", ics_url_set: true, ics_url_masked: "calendar.google.com/….ics",
    auto_join: true, bot_name: "Work Notes", enabled: true, ...over,
  };
}

interface Call { url: string; method: string; body?: string }

/** Stubs the whole plural surface. `createStatus` lets a test drive the 409/422 branch. */
function stubApi(list: CalendarConnection[], opts: {
  syncStamp?: Record<string, unknown>;
  createStatus?: number;
  createDetail?: string;
} = {}) {
  const calls: Call[] = [];
  let current = [...list];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url: u, method, body: init?.body as string });

    if (/\/api\/user\/calendars\/[^/]+\/sync$/.test(u)) {
      return new Response(JSON.stringify(opts.syncStamp ?? { last_sync: "2026-08-14T15:30:00Z", counts: { created: 2, updated: 1 } }), { status: 200 });
    }
    if (/\/api\/user\/calendars\/[^/]+$/.test(u)) {
      if (method === "DELETE") {
        const id = u.split("/").pop()!;
        current = current.filter((c) => c.id !== id);
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH") {
        const id = u.split("/").pop()!;
        const patch = JSON.parse((init?.body as string) || "{}");
        current = current.map((c) => (c.id === id ? { ...c, ...patch, ics_url_set: true } : c));
        return new Response(JSON.stringify(current.find((c) => c.id === id)), { status: 200 });
      }
    }
    if (u.endsWith("/api/user/calendars")) {
      if (method === "POST") {
        if (opts.createStatus) return new Response(JSON.stringify({ detail: opts.createDetail }), { status: opts.createStatus });
        const made = cal({ id: "cal-new", name: JSON.parse((init?.body as string) || "{}").name });
        current = [...current, made];
        return new Response(JSON.stringify(made), { status: 201 });
      }
      return new Response(JSON.stringify({ calendars: current }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }));
  return calls;
}

describe("pure helpers", () => {
  it("patchNeedsSync — only fields that change what gets joined", () => {
    expect(patchNeedsSync({ name: "Renamed" })).toBe(false);
    expect(patchNeedsSync({ auto_join: false })).toBe(true);
    expect(patchNeedsSync({ bot_name: "Notes" })).toBe(true);
    expect(patchNeedsSync({ enabled: false })).toBe(true);
    expect(patchNeedsSync({ ics_url: SECRET })).toBe(true);
  });

  it("syncLine — an error REPLACES the timestamp, it is not a footnote on a success", () => {
    const bad = syncLine({ last_sync: "2026-08-14T15:30:00Z", last_error: "HTTP 401 fetching the feed" });
    expect(bad.ok).toBe(false);
    expect(bad.text).toContain("HTTP 401 fetching the feed");
    expect(bad.text).not.toContain("Synced");
    expect(syncLine(undefined).text).toBe("Not synced yet");
    expect(syncLine({ last_sync: "2026-08-14T15:30:00Z", counts: { created: 2, updated: 1 } }).text).toContain("2 imported, 1 updated");
  });

  it("feedLine — set/not-set, and the mask is the only recognition hint", () => {
    expect(feedLine(cal())).toBe("Feed set · calendar.google.com/….ics");
    expect(feedLine(cal({ ics_url_masked: null }))).toBe("Feed set");
    expect(feedLine(cal({ ics_url_set: false, ics_url_masked: null }))).toBe("No feed set");
  });

  it("disconnectWarning names what is destroyed and what survives", () => {
    const w = disconnectWarning("Work");
    expect(w).toContain("Work");
    expect(w).toMatch(/removed from Meetings and will not be joined/);
    expect(w).toMatch(/planned by hand, stay/);
  });
});

describe("the list", () => {
  it("renders each calendar with its own state and the cap-relative count", async () => {
    stubApi([cal(), cal({ id: "cal-2", name: "Personal", auto_join: false, enabled: false, bot_name: "TINA" })]);
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("Work")).toBeTruthy());
    expect(screen.getByText("Personal")).toBeTruthy();
    expect(screen.getByText("2 of 10 calendars connected")).toBeTruthy();
    expect(screen.getByText(/Work Notes/)).toBeTruthy();
    // per-calendar policy is per-row, not global
    const autoJoins = screen.getAllByLabelText(/Auto-join/i, { selector: "input" });
    expect(autoJoins.map((i) => (i as HTMLInputElement).checked)).toEqual([true, false]);
  });

  it("empty state is honest", async () => {
    stubApi([]);
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("No calendars connected yet.")).toBeTruthy());
  });

  it("a failed list is LOUD, never a fake empty", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ detail: "admin-api is down" }), { status: 502 })));
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/can't reach a backend service/i));
  });
});

describe("the feed address is write-only", () => {
  it("no stored URL is ever rendered, and Replace-feed starts EMPTY", async () => {
    // A server that (wrongly) leaks the real address must still not put it on screen.
    stubApi([{ ...cal(), ics_url_masked: "calendar.google.com/….ics", ...({ ics_url: SECRET } as object) } as CalendarConnection]);
    const { container } = render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("Work")).toBeTruthy());
    expect(container.textContent).not.toContain("SUPERSECRET");

    fireEvent.click(screen.getByText("Edit"));
    const replace = screen.getByLabelText("Replace feed address for Work") as HTMLInputElement;
    expect(replace.value).toBe("");
    expect(replace.type).toBe("password");
    expect(screen.getByText(/never shown again/)).toBeTruthy();
  });
});

describe("the ten-connection cap", () => {
  it("Add is refused locally at the cap, with the reason", async () => {
    stubApi(Array.from({ length: 10 }, (_, i) => cal({ id: `cal-${i}`, name: `Cal ${i}` })));
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("10 of 10 calendars connected")).toBeTruthy());
    expect((screen.getByText("+ Add calendar") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/disconnect one to add another/)).toBeTruthy();
  });

  it("under the cap Add is live, and a backend 409 still surfaces verbatim", async () => {
    stubApi([cal()], { createStatus: 409, createDetail: "Ten active calendar connections already exist." });
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("+ Add calendar")).toBeTruthy());
    fireEvent.click(screen.getByText("+ Add calendar"));
    fireEvent.change(screen.getByLabelText("Calendar name"), { target: { value: "Second" } });
    fireEvent.change(screen.getByLabelText("Secret ICS address"), { target: { value: SECRET } });
    fireEvent.click(screen.getByText("Connect"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Ten active calendar connections already exist."));
  });
});

describe("add", () => {
  it("POSTs the connection then syncs THAT id, and reports what it found", async () => {
    const calls = stubApi([]);
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("+ Add calendar")).toBeTruthy());
    fireEvent.click(screen.getByText("+ Add calendar"));
    fireEvent.change(screen.getByLabelText("Calendar name"), { target: { value: "Work" } });
    fireEvent.change(screen.getByLabelText("Secret ICS address"), { target: { value: SECRET } });
    fireEvent.change(screen.getByLabelText("Bot name for the new calendar"), { target: { value: "Work Notes" } });
    fireEvent.click(screen.getByText("Connect"));

    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/3 upcoming meetings imported/));
    const post = calls.find((c) => c.url.endsWith("/api/user/calendars") && c.method === "POST")!;
    expect(JSON.parse(post.body!)).toEqual({ name: "Work", ics_url: SECRET, auto_join: true, bot_name: "Work Notes" });
    expect(calls.some((c) => c.url.endsWith("/api/user/calendars/cal-new/sync") && c.method === "POST")).toBe(true);
  });

  it("a 422 from the backend is shown verbatim, and the form stays open", async () => {
    stubApi([], { createStatus: 422, createDetail: "That is an embed page, not an ICS feed." });
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("+ Add calendar")).toBeTruthy());
    fireEvent.click(screen.getByText("+ Add calendar"));
    fireEvent.change(screen.getByLabelText("Calendar name"), { target: { value: "Work" } });
    fireEvent.change(screen.getByLabelText("Secret ICS address"), { target: { value: "https://calendar.google.com/embed?src=x" } });
    fireEvent.click(screen.getByText("Connect"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("That is an embed page, not an ICS feed."));
    expect(screen.getByLabelText("Secret ICS address")).toBeTruthy();
  });
});

describe("edit", () => {
  it("toggling auto-join PATCHes one calendar and then syncs it", async () => {
    const calls = stubApi([cal(), cal({ id: "cal-2", name: "Personal" })]);
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("Personal")).toBeTruthy());
    fireEvent.click(screen.getAllByLabelText(/Auto-join/i, { selector: "input" })[1]);

    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/api/user/calendars/cal-2") && c.method === "PATCH")).toBe(true));
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(JSON.parse(patch.body!)).toEqual({ auto_join: false });
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/api/user/calendars/cal-2/sync") && c.method === "POST")).toBe(true));
    // the OTHER calendar is untouched
    expect(calls.some((c) => c.url.includes("cal-1") && c.method === "PATCH")).toBe(false);
  });

  it("enabled is a pause, not a delete — PATCH, never DELETE", async () => {
    const calls = stubApi([cal()]);
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("Work")).toBeTruthy());
    fireEvent.click(screen.getByLabelText(/Enabled/i, { selector: "input" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(JSON.parse(calls.find((c) => c.method === "PATCH")!.body!)).toEqual({ enabled: false });
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("a rename alone PATCHes and does NOT trigger a follow-up sync", async () => {
    const calls = stubApi([cal()]);
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("Work")).toBeTruthy());
    fireEvent.click(screen.getByText("Edit"));
    fireEvent.change(screen.getByLabelText("Name for Work"), { target: { value: "Customer calls" } });
    fireEvent.click(screen.getByText("Save"));

    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(JSON.parse(calls.find((c) => c.method === "PATCH")!.body!)).toEqual({ name: "Customer calls" });
    const syncsAfterPatch = calls.slice(calls.findIndex((c) => c.method === "PATCH")).filter((c) => c.method === "POST" && c.url.includes("/sync"));
    expect(syncsAfterPatch).toEqual([]);
  });

  it("replacing the feed sends the new ics_url and re-syncs", async () => {
    const calls = stubApi([cal()]);
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("Work")).toBeTruthy());
    fireEvent.click(screen.getByText("Edit"));
    fireEvent.change(screen.getByLabelText("Replace feed address for Work"), { target: { value: SECRET } });
    fireEvent.click(screen.getByText("Save"));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(JSON.parse(calls.find((c) => c.method === "PATCH")!.body!)).toEqual({ ics_url: SECRET });
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/api/user/calendars/cal-1/sync") && c.method === "POST")).toBe(true));
  });
});

describe("sync now", () => {
  it("syncs ONE calendar and renders its fresh stamp", async () => {
    const calls = stubApi([cal()], { syncStamp: { last_sync: "2026-08-14T15:30:00Z", counts: { created: 5, updated: 0 } } });
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("Work")).toBeTruthy());
    fireEvent.click(screen.getByText("Sync now"));
    await waitFor(() => expect(screen.getByText(/5 imported, 0 updated/)).toBeTruthy());
    expect(calls.filter((c) => c.url.endsWith("/api/user/calendars/cal-1/sync") && c.method === "POST").length).toBe(1);
  });

  it("a 200 carrying last_error reads as a FAILURE", async () => {
    stubApi([cal()], { syncStamp: { last_sync: "2026-08-14T15:30:00Z", last_error: "HTTP 404 fetching the feed" } });
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("Work")).toBeTruthy());
    fireEvent.click(screen.getByText("Sync now"));
    await waitFor(() => expect(screen.getByText(/Last sync failed: HTTP 404 fetching the feed/)).toBeTruthy());
  });
});

describe("disconnect", () => {
  it("states the consequence and needs a second click", async () => {
    const calls = stubApi([cal()]);
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("Work")).toBeTruthy());

    fireEvent.click(screen.getByText("Disconnect"));
    expect(screen.getByText(/Meetings this calendar alone imported are removed/)).toBeTruthy();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);   // nothing fired on the FIRST click

    fireEvent.click(screen.getByText("Yes, disconnect"));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/api/user/calendars/cal-1") && c.method === "DELETE")).toBe(true));
    await waitFor(() => expect(screen.getByText("No calendars connected yet.")).toBeTruthy());
  });

  it("'Keep it' backs out without touching the server", async () => {
    const calls = stubApi([cal()]);
    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("Work")).toBeTruthy());
    fireEvent.click(screen.getByText("Disconnect"));
    fireEvent.click(screen.getByText("Keep it"));
    await waitFor(() => expect(screen.queryByText(/Meetings this calendar alone imported/)).toBeNull());
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(screen.getByText("Work")).toBeTruthy();
  });
});

describe("Google Calendar collapsed unadded list", () => {
  it("hides already-connected calendars and collapses skipped holiday calendars behind 'Other calendars'", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (u === "/api/user/calendars" && method === "GET") {
        return Response.json({
          calendars: [
            {
              id: "g-primary",
              provider: "google",
              name: "owner@example.test",
              google_account_id: "acc-1",
              google_calendar_id: "owner@example.test",
              google_account_email: "owner@example.test",
              ics_url_set: false,
              ics_url_masked: null,
              auto_join: false,
              bot_name: "TINA",
              enabled: true,
            },
          ],
          google_accounts: [
            {
              id: "acc-1",
              email: "owner@example.test",
              calendars: [
                { id: "owner@example.test", summary: "owner@example.test", primary: true, connected: true },
                { id: "vi.vietnamese#holiday@group.v.calendar.google.com", summary: "Ngày lễ ở Việt Nam", primary: false, connected: false },
              ],
            },
          ],
        });
      }
      return Response.json({});
    }));

    render(<CalendarConnectionsPanel />);
    await waitFor(() => expect(screen.getByText("Connected calendars")).toBeTruthy());
    // Already-connected primary calendar is NOT repeated with "Added to TINA"; holiday sits collapsed
    expect(screen.queryByText("Added to TINA")).toBeNull();
    expect(screen.queryByText("Ngày lễ ở Việt Nam")).toBeNull();
    const toggle = await screen.findByRole("button", { name: "Other calendars (1)" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Ngày lễ ở Việt Nam")).toBeTruthy();
    expect(screen.getByText("Holiday")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add to TINA" })).toBeTruthy();
  });

  it("shows the user's Google avatar and offers 1-click add of non-holiday calendars when an account is linked with zero active calendars", async () => {
    const created: Array<{ google_calendar_id: string; auto_join: boolean }> = [];
    const synced: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (u === "/api/auth/me") {
        return Response.json({
          authenticated: true,
          user: { email: "owner@example.test", name: "Owner", image: "https://lh3.googleusercontent.com/a/avatar" },
        });
      }
      if (u === "/api/user/calendars" && method === "GET") {
        return Response.json({
          calendars: created.map((c, idx) => ({
            id: `g-${idx + 1}`,
            provider: "google",
            name: c.google_calendar_id,
            google_account_id: "acc-1",
            google_calendar_id: c.google_calendar_id,
            google_account_email: "owner@example.test",
            ics_url_set: false,
            ics_url_masked: null,
            auto_join: c.auto_join,
            bot_name: "TINA",
            enabled: true,
          })),
          google_accounts: [
            {
              id: "acc-1",
              email: "owner@example.test",
              calendars: [
                { id: "pc1615@group.calendar.google.com", summary: "PC1615", primary: false, connected: false },
                { id: "vi.vietnamese#holiday@group.v.calendar.google.com", summary: "Ngày lễ ở Việt Nam", primary: false, connected: false },
                { id: "owner@example.test", summary: "owner@example.test", primary: true, connected: false },
              ],
            },
          ],
        });
      }
      if (u === "/api/user/calendars" && method === "POST") {
        const payload = JSON.parse(String(init?.body)) as { google_calendar_id: string; auto_join: boolean };
        created.push(payload);
        return Response.json({
          id: `g-${created.length}`,
          provider: "google",
          name: payload.google_calendar_id,
          google_account_id: "acc-1",
          google_calendar_id: payload.google_calendar_id,
          google_account_email: "owner@example.test",
          ics_url_set: false,
          ics_url_masked: null,
          auto_join: payload.auto_join,
          bot_name: "TINA",
          enabled: true,
        }, { status: 201 });
      }
      if (u.endsWith("/sync") && method === "POST") {
        synced.push(u);
        return Response.json({ last_sync: "2026-12-23T12:00:00Z", counts: { created: 1, updated: 0 } });
      }
      return Response.json({});
    }));

    const { container } = render(<CalendarConnectionsPanel />);
    const avatarImg = await waitFor(() => {
      const img = container.querySelector("img");
      expect(img?.getAttribute("src")).toBe("https://lh3.googleusercontent.com/a/avatar");
      return img!;
    });
    expect(avatarImg).toBeTruthy();

    // Never show the misleading "No calendars connected yet." when Google is already linked
    expect(screen.queryByText("No calendars connected yet.")).toBeNull();
    expect(screen.getByText("Google account connected — add your meeting calendars")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add meeting calendars (2)" }));

    await waitFor(() => expect(created).toHaveLength(2));
    // Primary added first, holiday skipped, auto_join stays false
    expect(created.map((c) => c.google_calendar_id)).toEqual([
      "owner@example.test",
      "pc1615@group.calendar.google.com",
    ]);
    expect(created.every((c) => c.auto_join === false)).toBe(true);
    expect(synced).toHaveLength(2);
  });
});
