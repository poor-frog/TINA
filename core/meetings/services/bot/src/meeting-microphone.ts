/** Serialized into the meeting page; keep every dependency inside this function. */
export async function setMeetingMicrophone({desiredOn,platform}:{desiredOn:boolean;platform:string}):Promise<boolean|undefined> {
  const doc = (globalThis as any).document;
  const isRemoteMuteLabel = (raw: string): boolean => {
    const cleaned = raw.replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
    if (!/^(?:mute|unmute|tắt tiếng|bật tiếng|bỏ tắt tiếng)\s+\S+/i.test(cleaned)) return false;
    return !/(?:^|\s)(?:mic|micro|microphone|my|micrô|của tôi)(?=$|[\s.,:;!?-])/i.test(cleaned);
  };
  const readState = (button: any): boolean | undefined => {
    if (!button) return undefined;
    const rawLabels = [button.getAttribute('aria-label') ?? '', button.getAttribute('title') ?? '']
      .map((s: string) => s.trim())
      .filter(Boolean);
    const label = rawLabels.join(' ').toLowerCase();
    if (/problem|show more info|settings|device|audio options|more options|sự cố|cài đặt|thiết bị|tùy chọn/.test(label)) return undefined;
    if (platform === 'google_meet') {
      // Meet also renders remote-participant mute controls; only self-microphone actions are authoritative.
      if (!/^(?:turn (?:on|off)|unmute|mute|enable|disable|toggle)(?: (?:the|my))? microphone\b/.test(label.trim())) return undefined;
      const muted = button.getAttribute('data-is-muted');
      if (muted === 'true' || muted === 'false') return muted === 'false';
    }
    if (platform === 'teams') {
      // Teams also renders remote/all-participant and speaker/audio mute buttons; exclude them from self-mic matching.
      if (/everyone|all participants|participant|attendee|speaker|audio\b|người dự|người tham gia|tất cả mọi người|\bloa\b|âm thanh/.test(label)) return undefined;
      if (rawLabels.some(isRemoteMuteLabel)) return undefined;
      const muted = button.getAttribute('data-is-muted');
      if (muted === 'true' || muted === 'false') return muted === 'false';
    }
    if (/\bunmute\b|turn on.*microphone|enable microphone|bỏ tắt tiếng|bật tiếng|bật mic|mở tiếng|mở mic/.test(label)) return false;
    if (!/\btoggle\b/.test(label) && (/\bmute\b|turn off.*microphone|disable microphone|tắt tiếng|tắt mic/.test(label))) return true;
    return undefined;
  };
  const findButton = (): any => {
    if (platform === 'teams') {
      for (const selector of [
        '#microphone-button',
        '[data-tid="toggle-mute"]',
        '[data-tid="microphone-button"]',
        'button[id*="microphone-button"]',
      ]) {
        const directMatches = Array.from(doc?.querySelectorAll?.(selector) ?? []);
        for (const direct of directMatches) {
          if (readState(direct) !== undefined) return direct;
        }
        const single = directMatches.length === 0 ? doc?.querySelector?.(selector) : null;
        if (single && readState(single) !== undefined) return single;
      }
      const fallback = Array.from(doc?.querySelectorAll?.('[role="button"],button') ?? [])
        .filter((candidate: any) => {
          const labels = [
            candidate.getAttribute('aria-label') ?? '',
            candidate.getAttribute('title') ?? '',
          ].map((s: string) => s.trim()).filter(Boolean);
          if (!labels.length) return false;
          const combined = labels.join(' ');
          if (!/microphone|mic\b|micrô|mute|unmute|tắt tiếng|bật tiếng|bỏ tắt tiếng/i.test(combined)) return false;
          if (labels.some(isRemoteMuteLabel)) return false;
          return readState(candidate) !== undefined;
        });
      return fallback.find((el: any) => el.closest?.('[role="toolbar"],[data-tid*="calling-toolbar"],[id*="toolbar"]'))
        ?? fallback[0];
    }
    if (platform === 'zoom') return doc?.querySelector('.join-audio-container__btn');
    return Array.from(doc?.querySelectorAll('[role="button"],button') ?? [])
      .find((candidate: any) => /microphone|mute audio/i.test(candidate.getAttribute('aria-label') ?? '')
        && readState(candidate) !== undefined);
  };
  // Chromium's system-mute notification can lag after PulseAudio recovers.
  let button = findButton();
  for (let attempt = 0; !button && attempt < 20; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 50)); button = findButton();
  }
  if (!button) return undefined;
  const currentOn = readState(button);
  if (currentOn === desiredOn) return currentOn;
  if (currentOn === undefined || button.disabled || button.getAttribute('aria-disabled') === 'true') return undefined;
  button.click();
  // The meeting UI can refuse or delay a click; never synthesize against an assumed state.
  for (let attempt = 0; attempt < 20; attempt++) {
    const actual = readState(findButton());
    if (actual === desiredOn) return actual;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return undefined;
}
