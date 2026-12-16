"use client";
/** Shared meeting-platform squircle badge with subtle brand-tinted backgrounds
 *  for Meetings Notebook cards (36px) and Home feed rows (32px). */
import { WebIcon } from "./Icons";

export type MeetingPlatformBrand =
  | "google_meet"
  | "zoom"
  | "teams"
  | "jitsi"
  | "discord"
  | "generic";

export interface PlatformVisual {
  brand: MeetingPlatformBrand;
  label: string;
  logoSrc?: string;
}

const PLATFORM_VISUALS: Record<string, PlatformVisual> = {
  googlemeet: {
    brand: "google_meet",
    label: "Google Meet",
    logoSrc: "/platform-logos/google-meet-2026.png",
  },
  gmeet: {
    brand: "google_meet",
    label: "Google Meet",
    logoSrc: "/platform-logos/google-meet-2026.png",
  },
  meet: {
    brand: "google_meet",
    label: "Google Meet",
    logoSrc: "/platform-logos/google-meet-2026.png",
  },
  zoom: {
    brand: "zoom",
    label: "Zoom",
    logoSrc: "/platform-logos/zoom.png",
  },
  teams: {
    brand: "teams",
    label: "Microsoft Teams",
    logoSrc: "/platform-logos/microsoft-teams.png",
  },
  msteams: {
    brand: "teams",
    label: "Microsoft Teams",
    logoSrc: "/platform-logos/microsoft-teams.png",
  },
  microsoftteams: {
    brand: "teams",
    label: "Microsoft Teams",
    logoSrc: "/platform-logos/microsoft-teams.png",
  },
  jitsi: {
    brand: "jitsi",
    label: "Jitsi Meet",
    logoSrc: "/platform-logos/jitsi-meet.svg",
  },
  jitsimeet: {
    brand: "jitsi",
    label: "Jitsi Meet",
    logoSrc: "/platform-logos/jitsi-meet.svg",
  },
  discord: {
    brand: "discord",
    label: "Discord",
    logoSrc: "/platform-logos/discord.svg",
  },
};

const GENERIC_VISUAL: PlatformVisual = {
  brand: "generic",
  label: "Meeting",
};

export function resolvePlatformVisual(platform?: string | null): PlatformVisual {
  const key = (platform ?? "").toLowerCase().replace(/[\s_-]+/g, "");
  if (!key) return GENERIC_VISUAL;
  return PLATFORM_VISUALS[key] ?? GENERIC_VISUAL;
}

export function MeetingPlatformIcon({
  platform,
  phase = "post",
  size = 36,
  live = false,
}: {
  platform?: string | null;
  phase?: "live" | "prep" | "post";
  size?: number;
  live?: boolean;
}) {
  const visual = resolvePlatformVisual(platform);
  const imgSize = Math.round(size * (visual.brand === "discord" ? 0.56 : 0.62));
  const fallbackIconSize = Math.max(14, Math.round(size * 0.44));
  const radius = Math.max(8, Math.round(size * 0.28));

  return (
    <span
      className="tina-web-platform-badge"
      data-platform={visual.brand}
      data-live={live ? "true" : undefined}
      title={visual.label}
      aria-hidden="true"
      style={{ width: size, height: size, borderRadius: radius }}
    >
      {visual.logoSrc ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={visual.logoSrc}
          width={imgSize}
          height={imgSize}
          alt=""
          decoding="async"
        />
      ) : (
        <WebIcon name={phase === "prep" ? "calendar" : "video"} size={fallbackIconSize} />
      )}
      {live && <span className="tina-web-platform-live-dot" aria-hidden="true" />}
    </span>
  );
}
