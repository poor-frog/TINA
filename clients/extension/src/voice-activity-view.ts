// Lucian UX/UI Prompt #458 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#458
// Lucian UX/UI Prompt #453 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#453
import { voiceActivity, voiceActivityStatus, VOICE_ACTIVITY_TTL, type VoiceActivity } from './voice-activity';

type OrbVisualState = 'idle' | 'listen' | 'think' | 'speak' | 'muted' | 'error';

interface OrbPhysics {
  sp: number;
  br: number;
  pu: number;
  base: number;
  gl: number;
  rr: number;
}

// Ported directly from Lucian #458 with orbit radius scaled proportionally (132px → 22px, ÷6).
const ORB_PRESETS: Record<OrbVisualState, OrbPhysics> = {
  idle:   { sp: 0.35, br: 0.04,  pu: 0,    base: 1,    gl: 0.62, rr: 4.5 },
  listen: { sp: 0.8,  br: 0.015, pu: 0.04, base: 1.05, gl: 0.9,  rr: 4.8 },
  think:  { sp: 3.4,  br: 0.01,  pu: 0,    base: 0.91, gl: 0.56, rr: 6.0 },
  speak:  { sp: 1.1,  br: 0,     pu: 0.12, base: 1,    gl: 0.95, rr: 4.7 },
  muted:  { sp: 0,    br: 0,     pu: 0,    base: 0.94, gl: 0,    rr: 3.0 },
  error:  { sp: 0,    br: 0,     pu: 0,    base: 0.96, gl: 0.42, rr: 3.0 },
};

export function mapPhaseToOrbState(phase: VoiceActivity): OrbVisualState {
  switch (phase) {
    case 'LISTENING':
    case 'QUIET':
      return 'idle';
    case 'CAPTURING':
      return 'listen';
    case 'THINKING':
    case 'STARTING':
    case 'CHECKING':
      return 'think';
    case 'SPEAKING':
      return 'speak';
    case 'ERROR':
      return 'error';
    case 'OFF':
    case 'NO_BOT':
    case 'ENDED':
    case 'UNAVAILABLE':
    default:
      return 'muted';
  }
}

export function phaseUsesThinkingSheen(phase: VoiceActivity): boolean {
  return phase === 'THINKING' || phase === 'STARTING' || phase === 'CHECKING';
}

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export function createVoiceActivity(root: HTMLElement) {
  root.className = 'voice-activity u458-mini';
  root.hidden = true;
  root.setAttribute('role', 'status');
  root.setAttribute('aria-live', 'polite');
  root.setAttribute('aria-atomic', 'true');

  // Lucian #458 compact 22px AI voice orb anatomy: glow + 3 ripple rings + 4 swirling blobs + gloss.
  const orbSlot = document.createElement('span');
  orbSlot.className = 'u458-orb-slot';
  orbSlot.setAttribute('aria-hidden', 'true');

  const glow = document.createElement('span');
  glow.className = 'u458-gw';

  const ripples = document.createElement('span');
  ripples.className = 'u458-rp';
  for (let i = 0; i < 3; i++) ripples.appendChild(document.createElement('i'));

  const orb = document.createElement('span');
  orb.className = 'u458-o';
  const blobs: HTMLElement[] = [];
  for (let i = 0; i < 4; i++) {
    const b = document.createElement('i');
    blobs.push(b);
    orb.appendChild(b);
  }
  orb.appendChild(document.createElement('b'));

  orbSlot.append(glow, ripples, orb);

  const name = document.createElement('span');
  name.className = 'voice-name';
  name.textContent = 'TINA';

  // Lucian #453 Thinking sheen target inside the label slot.
  const label = document.createElement('span');
  label.className = 'voice-label';
  const labelText = document.createElement('span');
  labelText.className = 'voice-label-text';
  label.appendChild(labelText);

  root.replaceChildren(orbSlot, name, label);

  let expiry: ReturnType<typeof setTimeout> | undefined;
  let orbState: OrbVisualState = 'muted';
  const cur: OrbPhysics = { ...ORB_PRESETS.muted };
  let ang = 0;
  let last = 0;
  let raf = 0;

  const isAnimatedState = (s: OrbVisualState): boolean => s !== 'muted' && s !== 'error';

  const draw = (t: number, dt: number, snap = false) => {
    const tg = ORB_PRESETS[orbState];
    const rm = prefersReducedMotion();
    const f = rm || snap ? 1 : 1 - Math.exp(-dt * 3);
    cur.sp += (tg.sp - cur.sp) * f;
    cur.br += (tg.br - cur.br) * f;
    cur.pu += (tg.pu - cur.pu) * f;
    cur.base += (tg.base - cur.base) * f;
    cur.gl += (tg.gl - cur.gl) * f;
    cur.rr += (tg.rr - cur.rr) * f;

    ang += cur.sp * dt;
    const breathe = Math.sin(t * 1.7) * cur.br;
    const env = Math.max(0, Math.sin(t * 9.4)) * (0.55 + 0.45 * Math.sin(t * 2.3 + 0.7));
    const hum = Math.max(0, Math.sin(t * 6.1) * Math.sin(t * 1.9));
    const pulse = cur.pu * (orbState === 'listen' ? hum : env);
    const scale = cur.base + breathe + pulse;

    orb.style.transform = `scale(${scale.toFixed(4)})`;
    glow.style.opacity = Math.min(1, cur.gl + pulse * 2.4).toFixed(3);
    glow.style.transform = `scale(${(scale + pulse * 1.6 + breathe).toFixed(4)})`;
    for (let i = 0; i < blobs.length; i++) {
      const a = ang * (1 + i * 0.22) + (i * Math.PI) / 2;
      const r = cur.rr + Math.sin(t * 0.9 + i * 1.4) * 1.0;
      const sc = 1 + 0.16 * Math.sin(t * 1.3 + i * 1.7);
      blobs[i].style.transform = `translate(${(Math.cos(a) * r).toFixed(2)}px,${(Math.sin(a) * r).toFixed(2)}px) scale(${sc.toFixed(3)})`;
    }
  };

  const stopLoop = () => {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    last = 0;
  };

  const isSurfaceVisible = (): boolean => {
    if (!root.isConnected || root.hidden) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof window !== 'undefined'
        && typeof window.innerWidth === 'number'
        && typeof window.innerHeight === 'number'
        && (window.innerWidth < 10 || window.innerHeight < 10)) {
      return false;
    }
    if (typeof root.getClientRects === 'function' && root.getClientRects().length === 0) {
      return false;
    }
    return true;
  };

  const frame = (now: number) => {
    if (!isSurfaceVisible() || !isAnimatedState(orbState) || prefersReducedMotion()) {
      stopLoop();
      return;
    }
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016;
    last = now;
    draw(now / 1000, dt);
    raf = requestAnimationFrame(frame);
  };

  const syncLoop = () => {
    if (!isSurfaceVisible() || !isAnimatedState(orbState) || prefersReducedMotion()) {
      stopLoop();
      draw(0, 0, true);
      return;
    }
    if (!raf && typeof requestAnimationFrame === 'function') {
      last = 0;
      raf = requestAnimationFrame(frame);
    }
  };

  const onVisibilityChange = () => syncLoop();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', onVisibilityChange);
  }
  let observer: IntersectionObserver | undefined;
  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver(() => syncLoop());
    observer.observe(root);
  }

  function update(value: unknown, ended = false) {
    clearTimeout(expiry);
    const now = Date.now();
    const phase = voiceActivity(value, now, ended);
    const status = voiceActivityStatus(value, now, ended);
    const nextOrbState = mapPhaseToOrbState(phase);
    const sheen = phaseUsesThinkingSheen(phase);
    const prevState = orbState;
    const prevLabel = labelText.textContent;

    root.hidden = false;
    orbState = nextOrbState;

    if (root.dataset.phase !== phase || prevLabel !== status.label || root.dataset.s !== nextOrbState) {
      root.dataset.phase = phase;
      root.dataset.s = nextOrbState;
      root.dataset.sheen = sheen ? 'true' : 'false';
      root.title = status.title;
      labelText.textContent = status.label;
      root.setAttribute('aria-label', `TINA · ${status.label}`);

      if (!prefersReducedMotion()) {
        if (prevState !== nextOrbState && isAnimatedState(nextOrbState) && typeof orb.animate === 'function') {
          orb.animate([{ filter: 'brightness(1.25)' }, { filter: 'brightness(1)' }], { duration: 420, easing: 'ease-out' });
        }
        if (prevLabel && prevLabel !== status.label && typeof labelText.animate === 'function') {
          labelText.animate(
            [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
            { duration: 240, easing: 'cubic-bezier(.3,1.3,.5,1)' },
          );
        }
      }
    }

    syncLoop();

    if (!ended && value != null) {
      const observed = (value as any)?.runtime?.kws?.observed_at_ms ?? Date.now();
      const wait = Math.max(0, Math.min(VOICE_ACTIVITY_TTL, (typeof observed === 'number' ? observed : 0) + VOICE_ACTIVITY_TTL - Date.now()));
      if (wait > 0) expiry = setTimeout(() => update(null), wait);
    }
  }

  return {
    update,
    reset() {
      clearTimeout(expiry);
      stopLoop();
      orbState = 'muted';
      root.hidden = true;
      delete root.dataset.phase;
      delete root.dataset.s;
      delete root.dataset.sheen;
    },
    destroy() {
      clearTimeout(expiry);
      stopLoop();
      observer?.disconnect();
      observer = undefined;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', onVisibilityChange);
      }
    },
  };
}
