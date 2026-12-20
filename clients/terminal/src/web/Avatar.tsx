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

function normalizePersonTokens(raw?: string | null): string[] {
  return (raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Match a speaker/participant display name against the signed-in user so we show
 *  their real profile photo (including Vietnamese diacritics / reversed name order)
 *  without leaking the user's photo onto other meeting participants. */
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
