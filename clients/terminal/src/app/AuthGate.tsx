"use client";
/** Login gate — editorial pre-login TINA landing & OAuth gate wrapping real NextAuth OAuth
 *  (Google / Microsoft), first-run admin claim (`/api/auth/instance`), and development
 *  `@example.test` direct sign-in path. Presentation lives in `src/web/TinaLanding.tsx`
 *  with strictly scoped CSS Modules so zero styles leak into `/terminal` or `.tina-web`. */
import { useEffect, useState, type FormEvent } from "react";
import { signIn } from "next-auth/react";
import { TinaLanding } from "../web/TinaLanding";
import { CALENDAR_WELCOME_PENDING_KEY, CALENDAR_WELCOME_SETTINGS, CalendarWelcome } from "../web/CalendarWelcome";
import { ExtensionWelcome } from "../web/ExtensionWelcome";
import landingStyles from "../web/tinaLanding.module.css";

type Status = "checking" | "out" | "in";
export type LandingProviders = { google: boolean; microsoft: boolean };
const CALENDAR_DISMISSED_KEY = "tina.calendar-welcome-dismissed";
const CALENDAR_PENDING_TTL_MS = 10 * 60 * 1000;

type WelcomeProfile = { calendarWelcome?: unknown; extensionWelcome?: unknown; extensionStoreUrl?: unknown };
type WelcomeOffer = { key: string; step: "calendar" | "extension"; storeUrl: string | null; preview?: boolean };

function hasPendingCalendarWelcome(): boolean {
  try {
    const raw = sessionStorage.getItem(CALENDAR_WELCOME_PENDING_KEY);
    if (!raw) return false;
    const ts = Number(raw);
    if (!Number.isFinite(ts) || Date.now() - ts < 0 || Date.now() - ts > CALENDAR_PENDING_TTL_MS) {
      sessionStorage.removeItem(CALENDAR_WELCOME_PENDING_KEY);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function clearPendingCalendarWelcome(): void {
  try {
    sessionStorage.removeItem(CALENDAR_WELCOME_PENDING_KEY);
  } catch { /* noop */ }
}

function readWelcome(profile: WelcomeProfile | null): WelcomeOffer | null {
  if (!profile) return null;
  const url = new URL(window.location.href);
  const storeUrl = typeof profile.extensionStoreUrl === "string" ? profile.extensionStoreUrl : null;
  const preview = url.searchParams.get("welcome");
  const pendingOAuthReturn = hasPendingCalendarWelcome();
  const hasError = url.searchParams.has("error");

  if (url.pathname === "/" && (preview === "calendar" || preview === "extension")) {
    return {
      key: `preview:${preview}`,
      step: preview,
      storeUrl,
      preview: true,
    };
  }

  const linked = typeof profile.extensionWelcome === "string" && !!profile.extensionWelcome;
  const key = linked ? profile.extensionWelcome : profile.calendarWelcome;

  if (typeof key === "string" && key) {
    const calendarReturn =
      linked &&
      url.pathname === "/" &&
      url.searchParams.get("nav") === "settings" &&
      url.searchParams.get("settingsSection") === "calendar";
    if (!calendarReturn && (url.pathname !== "/" || [...url.searchParams.keys()].some(name => name !== "error"))) return null;

    let progress: string | null = null;
    try {
      progress = localStorage.getItem(CALENDAR_DISMISSED_KEY);
    } catch { /* New accounts can still complete onboarding in this tab. */ }
    if (progress === key) return null;
    return {
      key,
      step: linked || progress === "extension:" + key ? "extension" : "calendar",
      storeUrl,
    };
  }

  // Fallback for preview/existing accounts returning from Google Calendar OAuth when
  // NextAuth strips query params back to `/` or redirects to `/?error=...`.
  if (pendingOAuthReturn && url.pathname === "/") {
    return {
      key: `preview:${hasError ? "calendar" : "extension"}`,
      step: hasError ? "calendar" : "extension",
      storeUrl,
      preview: true,
    };
  }

  return null;
}

function saveWelcomeProgress(value: string) {
  try {
    localStorage.setItem(CALENDAR_DISMISSED_KEY, value);
  } catch { /* Still advance this tab when storage is unavailable. */ }
}

export function AuthGate({
  children,
  calendarWelcome = false,
  initialLandingProviders,
}: {
  children: React.ReactNode;
  calendarWelcome?: boolean;
  initialLandingProviders?: LandingProviders;
}) {
  const [status, setStatus] = useState<Status>("checking");
  const [welcome, setWelcome] = useState<WelcomeOffer | null>(null);
  const [providers, setProviders] = useState<LandingProviders>(
    initialLandingProviders ?? { google: false, microsoft: false },
  );
  const [adminExists, setAdminExists] = useState(true);
  const [showDebug, setShowDebug] = useState(false);
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch("/api/auth/me", { cache: "no-store" })
      .then(async (r) => {
        const profile = r.ok && calendarWelcome
          ? await r.json().catch(() => null) as WelcomeProfile | null
          : null;
        if (!active) return;
        setWelcome(readWelcome(profile));
        setStatus(r.ok ? "in" : "out");
      })
      .catch(() => active && setStatus("out"));
    fetch("/api/auth/providers", { cache: "no-store" })
      .then((r) => r.ok ? r.json() : null)
      .then((p: Record<string, unknown> | null) => {
        if (active && p) setProviders({ google: !!p.google, microsoft: !!p.microsoft });
      })
      .catch(() => undefined);
    fetch("/api/auth/instance", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { admin_exists: true }))
      .then((d: { admin_exists?: boolean }) => active && setAdminExists(d.admin_exists !== false))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [calendarWelcome]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const value = email.trim();
    if (!value || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: value }),
      });
      if (r.ok) {
        window.location.reload();
        return;
      }
      const body = (await r.json().catch(() => ({}))) as { error?: string };
      setError(body.error || `Login failed (${r.status})`);
    } catch (err) {
      setError((err as Error).message || "Login failed");
    } finally {
      setSubmitting(false);
    }
  };

  if (status === "in" && welcome?.step === "calendar") {
    return (
      <CalendarWelcome
        googleIcon={<GoogleMark />}
        initialError={new URLSearchParams(window.location.search).has("error")}
        callbackPath={welcome.preview ? `${CALENDAR_WELCOME_SETTINGS}&welcome=extension` : CALENDAR_WELCOME_SETTINGS}
        onSkip={() => {
          clearPendingCalendarWelcome();
          const url = new URL(window.location.href);
          if (welcome.preview) {
            url.searchParams.set("welcome", "extension");
            url.searchParams.delete("error");
            window.history.replaceState(window.history.state, "", url);
          } else {
            saveWelcomeProgress("extension:" + welcome.key);
            if (url.searchParams.has("error")) {
              url.searchParams.delete("error");
              window.history.replaceState(window.history.state, "", url);
            }
          }
          setWelcome({ ...welcome, step: "extension" });
        }}
      />
    );
  }
  if (status === "in" && welcome?.step === "extension") {
    return <ExtensionWelcome storeUrl={welcome.storeUrl} onContinue={() => {
      clearPendingCalendarWelcome();
      if (welcome.preview) {
        const url = new URL(window.location.href);
        url.searchParams.delete("welcome");
        url.searchParams.delete("error");
        window.history.replaceState(window.history.state, "", url);
      } else {
        saveWelcomeProgress(welcome.key);
      }
      setWelcome(null);
    }} />;
  }
  if (status === "in") return <>{children}</>;
  if (status === "checking" && !initialLandingProviders) {
    return <div className={`tina-landing ${landingStyles.checking}`} />;
  }

  const claiming = !adminExists;
  const directLoginAvailable = process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";
  const callbackUrl =
    typeof window !== "undefined"
      ? window.location.pathname + window.location.search + window.location.hash
      : "/";

  return (
    <TinaLanding
      claiming={claiming}
      providers={providers}
      directLoginAvailable={directLoginAvailable}
      showDebug={showDebug}
      onToggleDebug={() => setShowDebug((v) => !v)}
      email={email}
      onEmailChange={setEmail}
      submitting={submitting}
      error={error}
      onDirectSubmit={submit}
      onOAuthSignIn={(provider) => void signIn(provider, { callbackUrl })}
      googleIcon={<GoogleMark />}
      microsoftIcon={<MicrosoftMark />}
    />
  );
}

/** Google's multicolor "G" brand mark. */
export function GoogleMark() {
  return (
    <svg width={18} height={18} viewBox="0 0 48 48" style={{ flex: "none" }} aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

function MicrosoftMark() {
  return (
    <svg width={16} height={16} viewBox="0 0 23 23" style={{ flex: "none" }} aria-hidden="true">
      <path fill="#F25022" d="M1 1h10v10H1z" />
      <path fill="#7FBA00" d="M12 1h10v10H12z" />
      <path fill="#00A4EF" d="M1 12h10v10H1z" />
      <path fill="#FFB900" d="M12 12h10v10H12z" />
    </svg>
  );
}
