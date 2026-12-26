import type { Platform } from "@/types/tina";

export interface ParsedMeetingInput {
  platform: Platform;               // best guess; with platformNeeded=true, caller must override with user pick
  meetingId: string;                // best-effort ID extraction; may be empty when platformNeeded=true
  passcode?: string;
  originalUrl?: string;
  platformNeeded?: boolean;         // v0.10.5: white-label / enterprise URLs — UI must ask user; default platform here is just a placeholder
}

const TEAMS_HOST_SUFFIXES = [
  "teams.microsoft.com",
  "teams.live.com",
  "teams.microsoft.us",
  "teams.cloud.microsoft",
] as const;

function isTeamsHost(host: string): boolean {
  return TEAMS_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Parse Google Meet, Zoom, or Teams URL/meeting ID
export function parseMeetingInput(input: string): ParsedMeetingInput | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  // Google Meet URL patterns
  // https://meet.google.com/abc-defg-hij
  // meet.google.com/abc-defg-hij
  const googleMeetUrlRegex = /(?:https?:\/\/)?meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i;
  const googleMeetMatch = trimmed.match(googleMeetUrlRegex);
  if (googleMeetMatch) {
    return { platform: "google_meet", meetingId: googleMeetMatch[1].toLowerCase() };
  }

  // Direct Google Meet code (abc-defg-hij)
  const googleMeetCodeRegex = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;
  if (googleMeetCodeRegex.test(trimmed)) {
    return { platform: "google_meet", meetingId: trimmed.toLowerCase() };
  }

  // Direct Teams classic thread ID (19:meeting_...@thread.v2)
  if (/^19:meeting_[^@%\s/]{1,256}@thread\.v2$/i.test(trimmed)) {
    return { platform: "teams", meetingId: trimmed };
  }

  // Microsoft Teams URL patterns across all Teams web-client hosts (world-wide, live, GCC/DoD, cloud.microsoft)
  let parsedUrl: URL | null = null;
  try {
    parsedUrl = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    parsedUrl = null;
  }
  if (parsedUrl && isTeamsHost(parsedUrl.hostname.toLowerCase())) {
    if (!["https:", "http:"].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password || parsedUrl.port) {
      return null;
    }
    const pathSegments = parsedUrl.pathname.split("/").filter(Boolean).map(safeDecode);
    const threadSegment = pathSegments.find((seg) => /^19:meeting_[^@%\s/]{1,256}@thread\.v2$/i.test(seg));
    const shortMatch = parsedUrl.pathname.match(/\/meet\/([^/?#]+)/i);
    const passcodeMatch = trimmed.match(/[?&]p=([^&#]+)/i);
    const passcode = passcodeMatch ? safeDecode(passcodeMatch[1]) : undefined;
    const originalUrl = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    if (threadSegment) {
      return { platform: "teams", meetingId: threadSegment, passcode, originalUrl };
    }
    if (shortMatch) {
      const shortId = safeDecode(shortMatch[1]);
      if (shortId && shortId !== "." && shortId !== ".." && !/[\/\\?#\s]/.test(shortId)) {
        return { platform: "teams", meetingId: shortId, passcode, originalUrl };
      }
    }
    const genericId = parsedUrl.pathname.split("/").filter(Boolean).pop();
    if (genericId) {
      const decodedGeneric = safeDecode(genericId);
      if (
        decodedGeneric
        && decodedGeneric !== "."
        && decodedGeneric !== ".."
        && !/^(?:v2|l|meet|meetup-join)$/i.test(decodedGeneric)
        && !/[\/\\?#\s]/.test(decodedGeneric)
      ) {
        return { platform: "teams", meetingId: decodedGeneric, passcode, originalUrl };
      }
    }
  }

  // Zoom URL patterns
  // https://zoom.us/j/85173157171?pwd=xxx
  // https://us05web.zoom.us/j/85173157171?pwd=xxx
  const zoomUrlRegex = /(?:https?:\/\/)?(?:[\w-]+\.)?zoom\.us\/j\/(\d+)/i;
  const zoomMatch = trimmed.match(zoomUrlRegex);
  if (zoomMatch) {
    const passcodeMatch = trimmed.match(/[?&]pwd=([^&]+)/i);
    const passcode = passcodeMatch ? safeDecode(passcodeMatch[1]) : undefined;
    // Preserve original URL — the API requires meeting_url for zoom/jitsi joins,
    // and the submit path only forwards request.meeting_url when originalUrl is
    // present (mirrors the Teams branch above).
    const originalUrl = trimmed.startsWith('http') ? trimmed : `https://${trimmed}`;
    return { platform: "zoom", meetingId: zoomMatch[1], passcode, originalUrl };
  }

  // Zoom meeting ID (9-11 digits)
  if (/^\d{9,11}$/.test(trimmed)) {
    return { platform: "zoom", meetingId: trimmed };
  }

  // Teams meeting ID (longer numeric strings)
  if (/^\d{12,}$/.test(trimmed)) {
    return { platform: "teams", meetingId: trimmed };
  }

  // v0.10.5 — URL looks like a meeting link but vendor isn't recognized
  // (white-label Zoom like Linux Foundation, enterprise SSO portals, etc.).
  // Don't reject. Signal "platformNeeded" so the UI can ask the user
  // which platform this is. Backend's Path 3 (URL + platform) trust
  // model handles it without per-vendor parsers.
  //
  // Heuristic for "looks like a meeting URL":
  //   - starts with http(s):// (clear URL)
  //   - has a path beyond the bare domain
  //   - contains "meeting" / "join" / "zoom" / "meet" / "teams" / digits
  //     in the URL (any one of these is a good signal)
  const urlLikely = /^https?:\/\/[^/]+\/[^/]+/i.test(trimmed) || trimmed.startsWith('http');
  const meetingIshKeywords = /(meeting|join|conference|zoom|meet|teams|webex|google)/i.test(trimmed);
  const hasNumericRun = /\d{9,}/.test(trimmed);
  if (urlLikely && (meetingIshKeywords || hasNumericRun)) {
    // Best-effort extraction (server will redo this; we just hint).
    const numericMatch = trimmed.match(/\b(\d{9,11})\b/);
    const passcodeMatch = trimmed.match(/[?&](?:password|pwd|passcode)=([^&\s]+)/i);
    const originalUrl = trimmed.startsWith('http') ? trimmed : `https://${trimmed}`;
    // Heuristic guess for default platform; UI MUST ask user (platformNeeded=true).
    // If the URL contains "zoom" anywhere, default to zoom; otherwise google_meet.
    // The user's actual pick overrides this.
    const guessPlatform: Platform = trimmed.toLowerCase().includes('zoom') ? 'zoom' : 'google_meet';
    return {
      platform: guessPlatform,
      meetingId: numericMatch ? numericMatch[1] : '',
      passcode: passcodeMatch ? safeDecode(passcodeMatch[1]) : undefined,
      originalUrl,
      platformNeeded: true,
    };
  }

  return null;
}
