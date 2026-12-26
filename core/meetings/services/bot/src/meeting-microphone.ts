/** Serialized into the meeting page; keep every dependency inside this function. */
export async function setMeetingMicrophone({desiredOn,platform}:{desiredOn:boolean;platform:string}):Promise<boolean|undefined> {
  const rootDoc = (globalThis as any).document;
  const collectDocs = (): any[] => {
    const docs: any[] = [];
    if (!rootDoc) return docs;
    docs.push(rootDoc);
    try {
      const frames = Array.from(rootDoc.querySelectorAll?.('iframe') ?? []);
      for (const frame of frames as any[]) {
        try {
          if (frame?.contentDocument && !docs.includes(frame.contentDocument)) {
            docs.push(frame.contentDocument);
          }
        } catch {
          // Cross-origin iframes throw SecurityError; ignore them cleanly.
        }
      }
    } catch { /* minimal mock document without iframe support */ }
    return docs;
  };
  const isHidden = (el: any): boolean => {
    if (!el) return true;
    if (el.hidden === true || el.getAttribute?.('aria-hidden') === 'true') return true;
    if (el.style?.display === 'none' || el.style?.visibility === 'hidden') return true;
    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect && rect.width === 0 && rect.height === 0) return true;
    }
    return false;
  };
  const wakeToolbar = (): void => {
    try {
      const MouseEventCtor = (globalThis as any).MouseEvent;
      if (typeof MouseEventCtor !== 'function') return;
      for (const d of collectDocs()) {
        const target = d?.body ?? d?.documentElement;
        if (typeof target?.dispatchEvent === 'function') {
          target.dispatchEvent(new MouseEventCtor('mousemove', { bubbles: true, clientX: 320, clientY: 320 }));
        }
      }
    } catch { /* best-effort toolbar wake */ }
  };
  const isRemoteMuteLabel = (raw: string): boolean => {
    const cleaned = raw.replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
    if (!/^(?:mute|unmute|tắt tiếng|bật tiếng|bỏ tắt tiếng)\s+\S+/i.test(cleaned)) return false;
    return !/(?:^|\s)(?:mic|micro|microphone|my|micrô|của tôi)(?=$|[\s.,:;!?-])/i.test(cleaned);
  };
  const readState = (button: any): boolean | undefined => {
    if (!button) return undefined;
    const rawLabels = [button.getAttribute?.('aria-label') ?? '', button.getAttribute?.('title') ?? '']
      .map((s: string) => s.trim())
      .filter(Boolean);
    const label = rawLabels.join(' ').toLowerCase();
    if (/problem|show more info|settings|device|audio options|more options|sự cố|cài đặt|thiết bị|tùy chọn/.test(label)) return undefined;
    if (platform === 'google_meet') {
      // Meet also renders remote-participant mute controls; only self-microphone actions are authoritative.
      if (/everyone|all participants|participant|another|remotely|người tham gia|người khác|tất cả|mọi người/.test(label)) return undefined;
      if (rawLabels.some(isRemoteMuteLabel)) return undefined;
      const selfMeetLabel = rawLabels.some((raw) => {
        const normalized = raw.replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
        return (
          /^(?:turn (?:on|off)|unmute|mute|enable|disable|toggle)(?: (?:the|my))? microphone(?:\s+(?:on|off))?$/.test(normalized)
          || /^(?:bật|tắt|mở|bỏ tắt tiếng|tắt tiếng|bật tiếng)(?: tiếng)?\s+(?:micrô|micro|mic)(?:\s+(?:của tôi|của bạn))?$/.test(normalized)
        );
      });
      if (!selfMeetLabel) return undefined;
      const muted = button.getAttribute?.('data-is-muted');
      if (muted === 'true' || muted === 'false') return muted === 'false';
    }
    if (platform === 'teams') {
      // Teams also renders remote/all-participant and speaker/audio mute buttons; exclude them from self-mic matching.
      if (/everyone|all participants|participant|attendee|speaker|audio\b|người dự|người tham gia|tất cả mọi người|\bloa\b|âm thanh/.test(label)) return undefined;
      if (rawLabels.some(isRemoteMuteLabel)) return undefined;
      const muted = button.getAttribute?.('data-is-muted');
      if (muted === 'true' || muted === 'false') return muted === 'false';
    }
    if (/\bunmute\b|turn on.*(?:microphone|\bmic\b|micrô)|enable (?:microphone|\bmic\b)|bỏ tắt tiếng|bật tiếng|bật mic|mở tiếng|mở mic/.test(label)) return false;
    if (!/\btoggle\b/.test(label) && (/\bmute\b|turn off.*(?:microphone|\bmic\b|micrô)|disable (?:microphone|\bmic\b)|tắt tiếng|tắt mic/.test(label))) return true;
    if (platform === 'teams') {
      const role = (button.getAttribute?.('role') ?? '').toLowerCase();
      const checked = button.getAttribute?.('aria-checked');
      if ((role === 'switch' || role === 'checkbox') && (checked === 'true' || checked === 'false') && /microphone|\bmic\b|micrô/.test(label)) {
        return checked === 'true';
      }
      const isNativeCheckbox = (button.tagName ?? '').toLowerCase() === 'input'
        && ((button.type ?? button.getAttribute?.('type') ?? '').toLowerCase() === 'checkbox');
      if (isNativeCheckbox && typeof button.checked === 'boolean'
          && (/microphone|\bmic\b|micrô/.test(label) || (button.getAttribute?.('data-tid') ?? '').toLowerCase().includes('mic'))) {
        return button.checked;
      }
    }
    return undefined;
  };
  const findButton = (allowHidden = false): any => {
    const docs = collectDocs();
    if (platform === 'teams') {
      const directSelectors = [
        '#microphone-button',
        '[data-tid="toggle-mute"]',
        '[data-tid="microphone-button"]',
        'button[id*="microphone-button"]',
      ];
      let firstHiddenDirect: any;
      for (const selector of directSelectors) {
        const directMatches: any[] = [];
        for (const d of docs) {
          const matched = Array.from(d?.querySelectorAll?.(selector) ?? []);
          if (matched.length > 0) directMatches.push(...matched);
          else {
            const single = d?.querySelector?.(selector);
            if (single) directMatches.push(single);
          }
        }
        const visible = directMatches.find((direct) => !isHidden(direct) && readState(direct) !== undefined);
        if (visible) return visible;
        if (!firstHiddenDirect) {
          firstHiddenDirect = directMatches.find((direct) => readState(direct) !== undefined);
        }
      }
      const fallback: any[] = [];
      const seenFallback = new Set<any>();
      for (const d of docs) {
        const candidates = [
          ...Array.from(d?.querySelectorAll?.('[role="button"],button') ?? []),
          ...Array.from(d?.querySelectorAll?.('[role="switch"],[role="checkbox"],input[type="checkbox"]') ?? []),
        ];
        for (const candidate of candidates as any[]) {
          if (seenFallback.has(candidate)) continue;
          seenFallback.add(candidate);
          const labels = [
            candidate.getAttribute?.('aria-label') ?? '',
            candidate.getAttribute?.('title') ?? '',
          ].map((s: string) => s.trim()).filter(Boolean);
          if (!labels.length) continue;
          const combined = labels.join(' ');
          if (!/microphone|\bmic\b|micrô|mute|unmute|tắt tiếng|bật tiếng|bỏ tắt tiếng/i.test(combined)) continue;
          if (labels.some(isRemoteMuteLabel)) continue;
          if (readState(candidate) !== undefined) fallback.push(candidate);
        }
      }
      const visibleFallback = fallback.filter((el) => !isHidden(el));
      if (visibleFallback.length) {
        return visibleFallback.find((el: any) => el.closest?.('[role="toolbar"],[data-tid*="calling-toolbar"],[id*="toolbar"]'))
          ?? visibleFallback[0];
      }
      if (!allowHidden) return undefined;
      return firstHiddenDirect
        ?? fallback.find((el: any) => el.closest?.('[role="toolbar"],[data-tid*="calling-toolbar"],[id*="toolbar"]'))
        ?? fallback[0];
    }
    if (platform === 'zoom') {
      for (const d of docs) {
        const btn = d?.querySelector?.('.join-audio-container__btn');
        if (btn && (allowHidden || !isHidden(btn))) return btn;
      }
      return undefined;
    }
    const meetCandidates: any[] = [];
    for (const d of docs) {
      for (const candidate of Array.from(d?.querySelectorAll?.('[role="button"],button') ?? []) as any[]) {
        const label = candidate.getAttribute?.('aria-label') ?? '';
        if (/microphone|mute audio|micrô|\bmicro\b|\bmic\b/i.test(label) && readState(candidate) !== undefined) {
          meetCandidates.push(candidate);
        }
      }
    }
    const visibleMeet = meetCandidates.find((el) => !isHidden(el));
    if (visibleMeet) return visibleMeet;
    return allowHidden ? meetCandidates[0] : undefined;
  };
  // Chromium's system-mute notification can lag after PulseAudio recovers; wake auto-hidden toolbars if needed.
  let button = findButton(false);
  for (let attempt = 0; !button && attempt < 20; attempt++) {
    if (attempt === 0 || attempt === 5 || attempt === 10) wakeToolbar();
    await new Promise(resolve => setTimeout(resolve, 50)); button = findButton(false);
  }
  if (!button) button = findButton(true);
  if (!button) return undefined;
  const currentOn = readState(button);
  if (currentOn === desiredOn) return currentOn;
  if (currentOn === undefined || button.disabled || button.getAttribute?.('aria-disabled') === 'true') return undefined;
  button.click();
  // The meeting UI can refuse or delay a click; never synthesize against an assumed state.
  for (let attempt = 0; attempt < 20; attempt++) {
    const actual = readState(findButton(false) ?? findButton(true));
    if (actual === desiredOn) return actual;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return undefined;
}
