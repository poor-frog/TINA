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

const ROLE_SUFFIX_RE =
  /\s*\((?:guest|external|organizer|presenter|host|you|ban|bạn|khach|khách|unverified)\)\s*$/i;

function normalizePersonTokens(raw?: string | null): string[] {
  let cleaned = (raw || "").trim();
  while (ROLE_SUFFIX_RE.test(cleaned)) {
    cleaned = cleaned.replace(ROLE_SUFFIX_RE, "").trim();
  }
  return cleaned
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Match an abbreviated display name (e.g. Microsoft Teams "v nam", "T. V. Nam", "Nam V.")
 *  against a full name (e.g. "Nam Thái Việt"). Requires >= 2 tokens in `shorter`, every
 *  multi-char token matching an exact distinct token in `longer` (with >= 1 full-token match),
 *  and every single-char initial matching the leading letter of a distinct unused token. */
function matchesAbbreviatedTokens(shorter: string[], longer: string[]): boolean {
  if (shorter.length < 2 || shorter.length > longer.length) return false;
  const fullTokens = shorter.filter((t) => t.length >= 2);
  const initialTokens = shorter.filter((t) => t.length === 1);
  if (fullTokens.length === 0) return false;

  const used = new Array<boolean>(longer.length).fill(false);
  for (const token of fullTokens) {
    const idx = longer.findIndex((cand, i) => !used[i] && cand === token);
    if (idx < 0) return false;
    used[idx] = true;
  }
  if (initialTokens.length === 0) return true;

  const matchInitials = (pos: number): boolean => {
    if (pos === initialTokens.length) return true;
    const ch = initialTokens[pos];
    for (let i = 0; i < longer.length; i += 1) {
      if (!used[i] && longer[i].startsWith(ch)) {
        used[i] = true;
        if (matchInitials(pos + 1)) return true;
        used[i] = false;
      }
    }
    return false;
  };
  return matchInitials(0);
}

/** Match a speaker/participant display name against the signed-in user so we show
 *  their real profile photo (including Vietnamese diacritics, reversed name order,
 *  and abbreviated Teams forms like "v nam" for "Nam Thái Việt") without leaking
 *  the user's photo onto other meeting participants. */
export function resolveUserAvatarImage(
  personName?: string | null,
  user?: { name?: string | null; image?: string | null } | null,
): string | null {
  if (!user?.image) return null;
  const personTokens = normalizePersonTokens(personName);
  const userTokens = normalizePersonTokens(user.name);
  if (!personTokens.length || !userTokens.length) return null;
  if (personTokens.join(" ") === userTokens.join(" ")) return user.image;
  const personSet = new Set(personTokens);
  const userSet = new Set(userTokens);
  const [smaller, larger] = personSet.size <= userSet.size ? [personSet, userSet] : [userSet, personSet];
  if (smaller.size >= 2 && [...smaller].every((t) => larger.has(t))) return user.image;
  if (
    matchesAbbreviatedTokens(personTokens, userTokens) ||
    matchesAbbreviatedTokens(userTokens, personTokens)
  ) {
    return user.image;
  }
  return null;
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
