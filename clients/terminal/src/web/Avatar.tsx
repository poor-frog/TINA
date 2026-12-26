"use client";
import { useEffect, useState } from "react";

const PALETTES: ReadonlyArray<[string, string]> = [
  ["#176b5b", "#338d75"],
  ["#3f5a80", "#57708d"],
  ["#4d6a4a", "#76875a"],
  ["#6a4b56", "#8a6a55"],
];

function hashName(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i += 1) h = (h * 31 + name.charCodeAt(i)) % 997;
  return h;
}

const UNVERIFIED_RE = /\(\s*unverified\s*\)/i;
const ROLE_SUFFIX_RE =
  /\s*\((?:guest|external|organizer|presenter|host|you|ban|khach)\)\s*$/i;
const GOOGLE_AVATAR_HOST_RE = /^lh\d+\.googleusercontent\.com$/;

/** Strictly validate a captured Google Meet participant avatar URL. */
export function validGoogleAvatarUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 2048) return null;
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.port &&
      GOOGLE_AVATAR_HOST_RE.test(parsed.hostname.toLowerCase())
    ) {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function normalizePersonTokens(raw?: string | null): string[] {
  let cleaned = (raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .trim();
  while (ROLE_SUFFIX_RE.test(cleaned)) {
    cleaned = cleaned.replace(ROLE_SUFFIX_RE, "").trim();
  }
  return cleaned
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Match an abbreviated display name (e.g. Microsoft Teams "v nam", "T. V. Nam", "Nam V.")
 *  against a full name (e.g. "Nam Thái Việt") in O(|shorter| + |longer|) time. Requires >= 2
 *  tokens in `shorter`, every multi-char token matching an exact distinct token in `longer`
 *  (with >= 1 full-token match), and every single-letter alphabetic initial matching the
 *  leading letter of a distinct unused token. */
function matchesAbbreviatedTokens(shorter: string[], longer: string[]): boolean {
  if (shorter.length < 2 || shorter.length > longer.length) return false;
  const fullTokens = shorter.filter((t) => t.length >= 2);
  const initialTokens = shorter.filter((t) => t.length === 1);
  if (fullTokens.length === 0) return false;
  if (initialTokens.some((ch) => ch < "a" || ch > "z")) return false;

  const used = new Array<boolean>(longer.length).fill(false);
  for (const token of fullTokens) {
    const idx = longer.findIndex((cand, i) => !used[i] && cand === token);
    if (idx < 0) return false;
    used[idx] = true;
  }
  if (initialTokens.length === 0) return true;

  const availableInitials = new Map<string, number>();
  for (let i = 0; i < longer.length; i += 1) {
    if (used[i]) continue;
    const lead = longer[i][0];
    availableInitials.set(lead, (availableInitials.get(lead) ?? 0) + 1);
  }
  for (const ch of initialTokens) {
    const count = availableInitials.get(ch) ?? 0;
    if (count <= 0) return false;
    availableInitials.set(ch, count - 1);
  }
  return true;
}

/** Match a speaker/participant display name against the signed-in user so we show
 *  their real profile photo (including Vietnamese diacritics, reversed name order,
 *  and abbreviated Teams forms like "v nam" for "Nam Thái Việt") without leaking
 *  the user's photo onto other meeting participants. */
export function resolveUserAvatarImage(
  personName?: string | null,
  user?: { name?: string | null; image?: string | null } | null,
): string | null {
  if (!user?.image || !personName || UNVERIFIED_RE.test(personName)) return null;
  const personTokens = normalizePersonTokens(personName);
  const userTokens = normalizePersonTokens(user.name);
  if (!personTokens.length || !userTokens.length) return null;
  if (personTokens.join(" ") === userTokens.join(" ")) return user.image;
  const personSet = new Set(personTokens);
  const userSet = new Set(userTokens);
  const hasSubstantiveToken = [...personSet].some((t) => /\p{L}{2,}/u.test(t));
  if (
    hasSubstantiveToken &&
    personSet.size >= 2 &&
    personSet.size <= userSet.size &&
    [...personSet].every((t) => userSet.has(t))
  ) {
    return user.image;
  }
  if (matchesAbbreviatedTokens(personTokens, userTokens)) {
    return user.image;
  }
  return null;
}

/** Resolve any meeting speaker's avatar: prefer a validated Google Meet participant
 *  photo captured by the bot (works for all participants, live and post-meeting),
 *  then fall back to the signed-in user's own profile photo when the speaker matches them. */
export function resolveSpeakerAvatarImage(
  speakerAvatarUrl?: string | null,
  personName?: string | null,
  user?: { name?: string | null; image?: string | null } | null,
): string | null {
  if (!personName || UNVERIFIED_RE.test(personName)) return null;
  const trimmed = personName.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown speaker") return null;
  const captured = validGoogleAvatarUrl(speakerAvatarUrl);
  if (captured) return captured;
  return resolveUserAvatarImage(trimmed, user);
}

export function WebAvatar({
  name = "User",
  image,
  size = 20,
}: {
  name?: string;
  image?: string | null;
  size?: number;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => {
    setImgFailed(false);
  }, [image]);

  const showImage = Boolean(image && !imgFailed);
  const initials =
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0])
      .join("")
      .toUpperCase() || "?";
  const [from, to] = PALETTES[hashName(name) % PALETTES.length];

  return (
    <span
      className="tina-web-avatar"
      style={{
        width: size,
        height: size,
        background: showImage ? undefined : `linear-gradient(135deg, ${from}, ${to})`,
        fontSize: Math.max(9, Math.round(size * 0.42)),
      }}
      aria-hidden="true"
    >
      {showImage ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={image!}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
        />
      ) : (
        initials
      )}
    </span>
  );
}
