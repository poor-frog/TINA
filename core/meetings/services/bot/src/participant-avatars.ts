/** Best-effort reporter for observed Google Meet participant avatars (internal bot callback). */
import type { Invocation } from './config.js';

const GOOGLE_AVATAR_HOST = /^lh\d+\.googleusercontent\.com$/;
const MAX_BATCH = 200;

export function validGoogleAvatarUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port
        && GOOGLE_AVATAR_HOST.test(url.hostname)) {
      return url.href;
    }
  } catch { /* invalid URL */ }
  return undefined;
}

export type ParticipantAvatarReporter = (avatars: Record<string, string>) => Promise<void>;

export function createParticipantAvatarReporter(
  inv: Invocation,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): ParticipantAvatarReporter {
  const sent = new Map<string, string>();
  let pending = Promise.resolve();

  return (rawAvatars) => {
    pending = pending.catch(() => {}).then(async () => {
      if (!inv.meetingApiCallbackUrl || !inv.internalSecret || !inv.meeting_id || !inv.connectionId) {
        return;
      }
      if (!rawAvatars || typeof rawAvatars !== 'object' || Array.isArray(rawAvatars)) return;

      const delta: Record<string, string> = {};
      let count = 0;
      for (const [participantId, rawUrl] of Object.entries(rawAvatars)) {
        if (count >= MAX_BATCH) break;
        if (typeof participantId !== 'string' || !participantId || participantId.length > 512) continue;
        const url = validGoogleAvatarUrl(rawUrl);
        if (!url) continue;
        if (sent.get(participantId) === url) continue;
        delta[participantId] = url;
        count++;
      }
      if (count === 0) return;

      let url: URL;
      try {
        url = new URL(inv.meetingApiCallbackUrl);
        url.pathname = '/bots/internal/callback/participant-avatars';
        url.search = '';
      } catch {
        return;
      }

      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-secret': inv.internalSecret,
          },
          body: JSON.stringify({
            meeting_id: inv.meeting_id,
            session_uid: inv.connectionId,
            avatars: delta,
          }),
          signal: AbortSignal.timeout(3000),
        });
        if (response.ok) {
          for (const [participantId, avatarUrl] of Object.entries(delta)) {
            sent.set(participantId, avatarUrl);
          }
        }
      } catch {
        /* best-effort enrichment — never disrupt capture or lifecycle */
      }
    });
    return pending;
  };
}
