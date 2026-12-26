const GOOGLE_AVATAR_HOST = /^lh\d+\.googleusercontent\.com$/;
const GOOGLE_AVATAR_SIZE_SUFFIX = /=(?:s\d+|w\d+-h\d+)(?:-[a-z0-9]+)*(?=\?|$)/i;
const EFFECTS_TILE = /visual_effects|backgrounds and effects/i;
const UNVERIFIED_RE = /\(\s*unverified\s*\)/i;
const ROLE_SUFFIX_RE = /\s*\((?:guest|external|organizer|presenter|host|you|ban|khach)\)\s*$/i;

export function meetAvatarUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port
        && GOOGLE_AVATAR_HOST.test(url.hostname)) return url.href;
  } catch { /* an invalid URL has no avatar */ }
}

function isEffectsTile(tile: Element | null | undefined): boolean {
  if (!tile) return false;
  const aria = typeof tile.getAttribute === 'function' ? (tile.getAttribute('aria-label') || '') : '';
  const text = typeof tile.textContent === 'string' ? tile.textContent : '';
  return EFFECTS_TILE.test(aria) || EFFECTS_TILE.test(text);
}

function avatarBaseUrl(value: string): string {
  return value.replace(GOOGLE_AVATAR_SIZE_SUFFIX, '');
}

export function readMeetAvatars(root: Document, cache: Map<string, string>): [string, string][] {
  const visibleAvatars = new Map<string, string>();
  const visibleAmbiguous = new Set<string>();
  const hiddenAvatars = new Map<string, string>();
  const hiddenAmbiguous = new Set<string>();

  const recordCandidate = (
    bucket: Map<string, string>,
    ambiguous: Set<string>,
    id: string,
    url: string,
  ) => {
    if (ambiguous.has(id)) return;
    const existing = bucket.get(id);
    if (existing && existing !== url) {
      // Meet may render the same participant in several places with different image sizes.
      if (avatarBaseUrl(existing) === avatarBaseUrl(url)) return;
      bucket.delete(id);
      ambiguous.add(id);
    } else if (!existing) {
      bucket.set(id, url);
    }
  };

  for (const image of root.querySelectorAll<HTMLImageElement>('[data-participant-id] img')) {
    const tile = image.closest('[data-participant-id]');
    if (!tile || isEffectsTile(tile)) continue;
    const id = tile.getAttribute('data-participant-id');
    const url = meetAvatarUrl(image.currentSrc || image.src);
    if (!id || id.length > 512 || !url) continue;
    const visible = typeof image.getClientRects === 'function' ? image.getClientRects().length > 0 : true;
    if (visible) recordCandidate(visibleAvatars, visibleAmbiguous, id, url);
    else recordCandidate(hiddenAvatars, hiddenAmbiguous, id, url);
  }

  // Meet removes tiles when people leave, and hides avatar <img> when camera is on or self-view is collapsed.
  // Prefer visible avatar images; fall back to hidden <img> inside the same participant tile.
  const observedIds = new Set<string>([
    ...visibleAvatars.keys(),
    ...visibleAmbiguous,
    ...hiddenAvatars.keys(),
    ...hiddenAmbiguous,
  ]);
  for (const id of observedIds) {
    if (visibleAmbiguous.has(id)) {
      cache.delete(id);
    } else if (visibleAvatars.has(id)) {
      cache.delete(id);
      cache.set(id, visibleAvatars.get(id)!);
    } else if (hiddenAmbiguous.has(id)) {
      cache.delete(id);
    } else if (hiddenAvatars.has(id)) {
      cache.delete(id);
      cache.set(id, hiddenAvatars.get(id)!);
    }
  }
  while (cache.size > 500) cache.delete(cache.keys().next().value!);
  return [...cache];
}

function normalizePersonTokens(raw?: string | null): string[] {
  let cleaned = (raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .trim();
  while (ROLE_SUFFIX_RE.test(cleaned)) {
    cleaned = cleaned.replace(ROLE_SUFFIX_RE, '').trim();
  }
  return cleaned
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function matchesAbbreviatedTokens(shorter: string[], longer: string[]): boolean {
  if (shorter.length < 2 || shorter.length > longer.length) return false;
  const fullTokens = shorter.filter(token => token.length >= 2);
  const initialTokens = shorter.filter(token => token.length === 1);
  if (fullTokens.length === 0) return false;
  if (initialTokens.some(ch => ch < 'a' || ch > 'z')) return false;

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

/** Fallback to the signed-in user's profile photo when the transcript speaker clearly matches them. */
export function resolveAccountAvatar(
  speakerName?: string | null,
  accountName?: string | null,
  accountImage?: string | null,
): string | undefined {
  if (!accountImage || !speakerName || UNVERIFIED_RE.test(speakerName)) return undefined;
  const trimmed = speakerName.trim();
  if (!trimmed || trimmed.toLowerCase() === 'unknown speaker') return undefined;
  const personTokens = normalizePersonTokens(trimmed);
  const userTokens = normalizePersonTokens(accountName);
  if (!personTokens.length || !userTokens.length) return undefined;
  if (personTokens.join(' ') === userTokens.join(' ')) return accountImage;
  const personSet = new Set(personTokens);
  const userSet = new Set(userTokens);
  const hasSubstantiveToken = [...personSet].some(token => /\p{L}{2,}/u.test(token));
  if (
    hasSubstantiveToken
    && personSet.size >= 2
    && personSet.size <= userSet.size
    && [...personSet].every(token => userSet.has(token))
  ) {
    return accountImage;
  }
  if (matchesAbbreviatedTokens(personTokens, userTokens)) return accountImage;
  return undefined;
}
