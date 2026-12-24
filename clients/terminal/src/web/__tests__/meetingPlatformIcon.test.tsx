import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { MeetingPlatformIcon, resolvePlatformVisual } from "../MeetingPlatformIcon";
import { MeetingsView } from "../MeetingsView";
import { WebGlobalSearch } from "../GlobalSearch";
import type { MeetingMock } from "../../surfaces/meetingModel";

describe("MeetingPlatformIcon", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("maps every supported platform alias to its bundled brand logo", () => {
    expect(resolvePlatformVisual("Google Meet")).toEqual({
      brand: "google_meet",
      label: "Google Meet",
      logoSrc: "/platform-logos/google-meet-2026.png",
    });
    expect(resolvePlatformVisual("google_meet").brand).toBe("google_meet");
    expect(resolvePlatformVisual("Zoom")).toEqual({
      brand: "zoom",
      label: "Zoom",
      logoSrc: "/platform-logos/zoom.png",
    });
    expect(resolvePlatformVisual("Microsoft Teams").logoSrc).toBe("/platform-logos/microsoft-teams.png");
    expect(resolvePlatformVisual("ms_teams").brand).toBe("teams");
    expect(resolvePlatformVisual("jitsi").logoSrc).toBe("/platform-logos/jitsi-meet.svg");
    expect(resolvePlatformVisual("Jitsi Meet").brand).toBe("jitsi");
    expect(resolvePlatformVisual("Discord")).toEqual({
      brand: "discord",
      label: "Discord",
      logoSrc: "/platform-logos/discord.svg",
    });
    expect(resolvePlatformVisual("note")).toEqual({ brand: "generic", label: "Meeting" });
    expect(resolvePlatformVisual("")).toEqual({ brand: "generic", label: "Meeting" });
  });

  it("renders brand-tinted squircle badge, live dot, and generic fallback", () => {
    const { container, rerender } = render(
      <MeetingPlatformIcon platform="Google Meet" phase="live" size={36} live={true} />,
    );
    const badge = container.querySelector(".tina-web-platform-badge") as HTMLElement;
    expect(badge).toBeTruthy();
    expect(badge.dataset.platform).toBe("google_meet");
    expect(badge.dataset.live).toBe("true");
    expect(badge.getAttribute("title")).toBe("Google Meet");
    expect(badge.style.width).toBe("36px");
    expect(badge.style.height).toBe("36px");
    expect(badge.style.borderRadius).toBe("10px");
    expect(badge.querySelector("img")?.getAttribute("src")).toBe("/platform-logos/google-meet-2026.png");
    expect(badge.querySelector(".tina-web-platform-live-dot")).toBeTruthy();

    rerender(<MeetingPlatformIcon platform="discord" phase="post" size={36} live={false} />);
    const discordBadge = container.querySelector(".tina-web-platform-badge") as HTMLElement;
    expect(discordBadge.dataset.platform).toBe("discord");
    expect(discordBadge.querySelector("img")?.getAttribute("src")).toBe("/platform-logos/discord.svg");
    expect(discordBadge.querySelector(".tina-web-platform-live-dot")).toBeNull();

    rerender(<MeetingPlatformIcon platform="" phase="prep" size={32} live={false} />);
    const genericBadge = container.querySelector(".tina-web-platform-badge") as HTMLElement;
    expect(genericBadge.dataset.platform).toBe("generic");
    expect(genericBadge.querySelector("img")).toBeNull();
    expect(genericBadge.querySelector("svg")).toBeTruthy();
  });

  it("renders platform badges instead of user initials avatars in MeetingsView cards", () => {
    const now = new Date().toISOString();
    const meetings: MeetingMock[] = [
      {
        id: "m-meet",
        native_id: "wkt-rajv-cqc",
        title: "Google Meet · wkt-rajv-cqc",
        when: "Now",
        status: "past",
        live_status: "completed",
        platform: "Google Meet",
        start_time: now,
        participants: [],
        mentioned: [],
        actions: [],
        transcript: [],
        insights: [],
      },
      {
        id: "m-zoom",
        native_id: "1234567890",
        title: "Sprint Sync",
        when: "Now",
        status: "live",
        live_status: "active",
        platform: "Zoom",
        start_time: now,
        participants: [{ name: "Quang Thanh", role: "Host", initials: "QT" }],
        mentioned: [],
        actions: [],
        transcript: [],
        insights: [],
      },
      {
        id: "m-teams",
        native_id: "19:meeting_abc@thread.v2",
        title: "Architecture Review",
        when: "Today",
        status: "past",
        live_status: "completed",
        platform: "Microsoft Teams",
        start_time: now,
        participants: [],
        mentioned: [],
        actions: [],
        transcript: [],
        insights: [],
      },
    ];

    const { container } = render(
      <MeetingsView
        meetings={meetings}
        listLoaded={true}
        userName="Quang Thanh"
        wsConnected={true}
        meetingsOnly={true}
        onOpenMeeting={vi.fn()}
        onOpenCapture={vi.fn()}
      />,
    );

    expect(container.querySelector(".tina-web-meeting-card .tina-web-avatar")).toBeNull();
    const badges = Array.from(
      container.querySelectorAll<HTMLElement>(".tina-web-meeting-card .tina-web-platform-badge"),
    );
    expect(badges.length).toBe(3);
    const byPlatform = new Map(badges.map((el) => [el.dataset.platform, el]));
    expect(byPlatform.get("google_meet")?.querySelector("img")?.getAttribute("src")).toBe(
      "/platform-logos/google-meet-2026.png",
    );
    expect(byPlatform.get("zoom")?.querySelector("img")?.getAttribute("src")).toBe(
      "/platform-logos/zoom.png",
    );
    expect(byPlatform.get("zoom")?.querySelector(".tina-web-platform-live-dot")).toBeTruthy();
    expect(byPlatform.get("teams")?.querySelector("img")?.getAttribute("src")).toBe(
      "/platform-logos/microsoft-teams.png",
    );
  });

  it("renders real platform logos for Google Meet, Zoom, Teams, Jitsi, and Discord in WebGlobalSearch", () => {
    const now = new Date().toISOString();
    const base: Omit<MeetingMock, "id" | "platform" | "title"> = {
      native_id: "room-1",
      when: "Now",
      status: "past",
      live_status: "completed",
      start_time: now,
      participants: [],
      mentioned: [],
      actions: [],
      transcript: [],
      insights: [],
    };
    const meetings: MeetingMock[] = [
      { ...base, id: "1", platform: "Google Meet", title: "Meet call" },
      { ...base, id: "2", platform: "Zoom", title: "Zoom call" },
      { ...base, id: "3", platform: "Microsoft Teams", title: "Teams call" },
      { ...base, id: "4", platform: "Jitsi", title: "Jitsi call" },
      { ...base, id: "5", platform: "Discord", title: "Discord call" },
    ];
    const { container } = render(
      <WebGlobalSearch
        open={true}
        meetings={meetings}
        meetingsOnly={true}
        canOpenTerminal={false}
        terminalHref="/terminal"
        onClose={vi.fn()}
        onOpenMeeting={vi.fn()}
        onNavigate={vi.fn()}
        onOpenCapture={vi.fn()}
      />,
    );
    const badges = Array.from(container.querySelectorAll<HTMLElement>(".u046-op .tina-web-platform-badge"));
    expect(badges.map((b) => b.dataset.platform)).toEqual([
      "google_meet",
      "zoom",
      "teams",
      "jitsi",
      "discord",
    ]);
    expect(badges.every((b) => Boolean(b.querySelector("img")))).toBe(true);
  });
});
