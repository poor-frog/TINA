"use client";
/** API tokens + GitHub token panels — the user's credential self-serve (list, mint, revoke; save-once
 *  PAT). These render inside the SETTINGS tab (surfaces/settings.tsx — the footer-gear surface,
 *  design-spec meeting-lifecycle-v2 W5); the old "API Tokens" activity-bar item is retired so
 *  integrator config leaves the daily-driver nav. All data flows through /api/tokens, which resolves
 *  the user server-side from the auth cookies — no user_id ever leaves this component (P20). The
 *  minted token value is shown ONCE (copy it now); it is never listed again.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../ui-kit";
import { copyText } from "../ui-kit/ContextMenu";
import { LucianCopyInvite } from "../web/lucian/LucianCopyInvite";
import { LucianCheckbox } from "../web/lucian/LucianFormControls";
import { LucianHoldToDelete } from "../web/lucian/LucianHoldToDelete";
import { LucianSelectListbox, type SelectListboxOption } from "../web/lucian/LucianSelectListbox";
import { listTokens, createToken, revokeToken, TOKEN_SCOPES, type TokenInfo, type TokenScope, type MintedToken } from "./tokensApi";
import { getGitToken, setGitToken, type SavedGitToken } from "./workspaceApi";
import { presentError } from "./apiClient";

const EXPIRIES: Array<{ label: string; description: string; badge: string; gradient: string; seconds?: number }> = [
  { label: "Never expires", description: "Stays active until revoked", badge: "∞", gradient: "linear-gradient(140deg,#176b5b,#2fa388)" },
  { label: "1 hour", description: "Short-lived test token", badge: "1h", gradient: "linear-gradient(140deg,#3B95E3,#6366F1)", seconds: 3600 },
  { label: "24 hours", description: "Single-day automation", badge: "1d", gradient: "linear-gradient(140deg,#0EA5E9,#22C3A6)", seconds: 86400 },
  { label: "30 days", description: "Recommended for CLI & MCP", badge: "30d", gradient: "linear-gradient(140deg,#D6731E,#E59A38)", seconds: 30 * 86400 },
  { label: "90 days", description: "Quarterly key rotation", badge: "90d", gradient: "linear-gradient(140deg,#8B6CFF,#DD649F)", seconds: 90 * 86400 },
];

const EXPIRY_OPTIONS: ReadonlyArray<SelectListboxOption<number>> = EXPIRIES.map((item, idx) => ({
  value: idx,
  label: item.label,
  description: item.description,
  badge: item.badge,
  badgeGradient: item.gradient,
}));

const fmtDate = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString() : null);

// Scopes speak CAPABILITIES to the user (the raw scope id rides in the tooltip + the API).
const SCOPE_LABELS: Record<string, string> = { bot: "Join meetings", tx: "Read transcripts", browser: "Browse web" };
const scopeLabel = (s: string) => SCOPE_LABELS[s] ?? s;

function TokenRow({
  token,
  revoking,
  disabled,
  onRevoke,
}: {
  token: TokenInfo;
  revoking: boolean;
  disabled: boolean;
  onRevoke: (id: number) => Promise<void>;
}) {
  const created = fmtDate(token.created_at);
  const expires = fmtDate(token.expires_at);
  const label = token.name || `token #${token.id}`;
  return (
    <div style={{ padding: "8px 10px", borderRadius: 8, display: "flex", alignItems: "center", gap: 10, fontSize: 12.5, color: "var(--t2)" }}>
      <Icon name="key" size={13} />
      <div style={{ minWidth: 0, flex: 1, lineHeight: 1.35 }}>
        <div style={{ color: "var(--t1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 550 }}>
          {label}
        </div>
        <div style={{ fontSize: 11, color: "var(--t3)" }}>
          {token.scopes.map(scopeLabel).join(" · ")}{created ? ` · created ${created}` : ""}{expires ? ` · expires ${expires}` : ""}
        </div>
      </div>
      <LucianHoldToDelete
        label="Revoke"
        holdLabel="Hold to revoke"
        busyLabel="Revoking…"
        ariaLabel={`Hold to revoke ${label}`}
        title="Hold to revoke token"
        shortTapAnnouncement={`Press and hold for 1 second to revoke ${label}.`}
        holdMs={1000}
        busy={revoking}
        disabled={disabled}
        onConfirm={() => onRevoke(token.id)}
      />
    </div>
  );
}

/** The one-time reveal: shown right after a mint, then gone forever (the list never carries the value). */
function MintedTokenCard({ minted, onDismiss }: { minted: MintedToken; onDismiss: () => void }) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<number | null>(null);
  useEffect(() => () => { if (resetTimer.current !== null) window.clearTimeout(resetTimer.current); }, []);
  const copy = () => {
    copyText(minted.token);
    setCopied(true);
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setCopied(false), 2200);
  };
  return (
    <div style={{ margin: "8px 4px 12px", padding: 12, borderRadius: 10, border: "1px solid var(--line)", background: "var(--panel2)", display: "grid", gap: 10 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div style={{ fontSize: 12, color: "var(--t2)" }}>
          Token created — copy it now, it will <b>not</b> be shown again.
        </div>
        <button type="button" onClick={onDismiss} style={{ fontSize: 11.5, padding: "3px 8px", borderRadius: 6, border: "none", background: "transparent", color: "var(--t3)", cursor: "pointer" }}>
          Done
        </button>
      </div>
      <LucianCopyInvite
        value={minted.token}
        copied={copied}
        onClick={copy}
        ariaLabel="Created API token"
        copyLabel="Copy token"
      />
    </div>
  );
}

function CreateTokenForm({ onCreated }: { onCreated: (t: MintedToken) => void }) {
  const [scopes, setScopes] = useState<TokenScope[]>(["bot", "tx", "browser"]);
  const [name, setName] = useState("");
  const [expiryIdx, setExpiryIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = (s: TokenScope) =>
    setScopes((prev) => (prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s]));

  const submit = async () => {
    if (scopes.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const minted = await createToken({ scopes, name: name.trim() || undefined, expiresIn: EXPIRIES[expiryIdx].seconds });
      setName("");
      onCreated(minted);
    } catch (e: unknown) {
      setError(presentError(e).headline);  // fail-loud (P18)
    } finally {
      setBusy(false);
    }
  };

  const field = { width: "100%", fontSize: 12.5, padding: "8px 10px", borderRadius: 8, border: "1px solid var(--line)", background: "var(--panel2)", color: "var(--t1)" } as const;
  return (
    <div style={{ margin: "4px 4px 12px", padding: 12, borderRadius: 10, border: "1px solid var(--line)", display: "grid", gap: 10 }}>
      <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Token name" placeholder="Name (optional)" style={field} />
      <div style={{ display: "flex", flexWrap: "wrap", gap: "10px 16px" }} role="group" aria-label="Token scopes">
        {TOKEN_SCOPES.map((s) => (
          <div key={s} title={`scope: ${s}`}>
            <LucianCheckbox
              checked={scopes.includes(s)}
              disabled={busy}
              onChange={() => toggle(s)}
              className="u433-cb-inline"
            >
              {scopeLabel(s)}
            </LucianCheckbox>
          </div>
        ))}
      </div>
      <LucianSelectListbox
        label="Expiration"
        ariaLabel="Token expiration"
        options={EXPIRY_OPTIONS}
        value={expiryIdx}
        disabled={busy}
        onChange={setExpiryIdx}
      />
      {error && <div role="alert" style={{ fontSize: 11.5, color: "var(--danger)" }}>⚠ {error}</div>}
      <div>
        <button type="button" onClick={() => void submit()} disabled={busy || scopes.length === 0}
          style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, padding: "7px 12px", borderRadius: 8, border: "1px solid var(--line)", background: "var(--panel2)", color: "var(--t1)", cursor: busy || scopes.length === 0 ? "default" : "pointer", opacity: busy || scopes.length === 0 ? 0.55 : 1 }}>
          <Icon name="plus" size={12} />{busy ? "Creating…" : "Create token"}
        </button>
      </div>
    </div>
  );
}

/** The SAVE-ONCE reusable GitHub token (git_credentials). Stored server-side; the clear value is never
 *  shown again (only a ••••abcd mask). Applied as the fallback credential for push / pull / publish /
 *  attach across ALL of the user's repos, so they don't re-enter it per repo. */
export function GitHubTokenCard() {
  const [state, setState] = useState<SavedGitToken | null>(null);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    void getGitToken().then((s) => { setState(s); setError(null); }).catch((e: unknown) => setError(presentError(e).headline));
  }, []);
  useEffect(() => refresh(), [refresh]);

  const save = async () => {
    if (!value.trim() || busy) return;
    setBusy(true); setError(null);
    try { const s = await setGitToken(value.trim()); setState(s); setValue(""); setEditing(false); }
    catch (e: unknown) { setError(presentError(e).headline); }
    finally { setBusy(false); }
  };
  const clear = async () => {
    setBusy(true); setError(null);
    try { const s = await setGitToken(null); setState(s); setValue(""); setEditing(false); }
    catch (e: unknown) { setError(presentError(e).headline); }
    finally { setBusy(false); }
  };

  const field = { width: "100%", fontSize: 12, padding: "6px 8px", borderRadius: 6, border: "1px solid var(--line)", background: "var(--panel2)", color: "var(--t1)" } as const;
  const btn = { fontSize: 12, padding: "5px 12px", borderRadius: 6, border: "1px solid var(--line)", background: "var(--panel2)", color: "var(--t1)", cursor: "pointer" } as const;
  const showForm = editing || (state !== null && !state.set);

  return (
    <div style={{ margin: "4px 4px 14px", padding: 10, borderRadius: 8, border: "1px solid var(--line)" }}>
      <div style={{ fontSize: 12.5, color: "var(--t1)", marginBottom: 3 }}>GitHub token</div>
      <div style={{ fontSize: 11, color: "var(--t3)", lineHeight: 1.45, marginBottom: 9 }}>
        Saved once and reused for push · pull · publish · attach across all your repos. Stored server-side —
        never shown again. Use a fine-grained, minimally-scoped PAT you can revoke on GitHub anytime.
      </div>
      {error && <div role="alert" style={{ fontSize: 11.5, color: "var(--danger)", marginBottom: 8 }}>⚠ {error}</div>}
      {state?.set && !showForm && (
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <Icon name="key" size={13} style={{ color: "var(--accent)" }} />
          <span style={{ flex: 1, minWidth: 120, fontSize: 12.5, color: "var(--t2)", fontFamily: "var(--mono)" }}>{state.masked}</span>
          <button type="button" disabled={busy} onClick={() => { setEditing(true); setValue(""); }} style={btn}>Replace</button>
          <LucianHoldToDelete
            label="Clear"
            holdLabel="Hold to clear"
            busyLabel="Clearing…"
            ariaLabel="Hold to clear saved GitHub token"
            title="Hold to clear saved GitHub token"
            shortTapAnnouncement="Press and hold for 1 second to clear your saved GitHub token."
            holdMs={1000}
            disabled={busy}
            busy={busy}
            onConfirm={clear}
          />
        </div>
      )}
      {showForm && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <input
            type="password"
            autoFocus
            autoComplete="new-password"
            aria-label="GitHub personal access token"
            value={value}
            placeholder="ghp_… (fine-grained PAT)"
            disabled={busy}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void save();
              if (e.key === "Escape") { setEditing(false); setValue(""); }
            }}
            style={field}
          />
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" disabled={busy || !value.trim()} onClick={() => void save()} style={{ ...btn, background: "var(--accent)", color: "var(--on-accent)", border: "none", opacity: busy || !value.trim() ? 0.5 : 1 }}>{busy ? "Saving…" : "Save token"}</button>
            {state?.set && <button type="button" disabled={busy} onClick={() => { setEditing(false); setValue(""); }} style={btn}>Cancel</button>}
          </div>
        </div>
      )}
    </div>
  );
}

export function TokensPanel() {
  const [tokens, setTokens] = useState<TokenInfo[]>([]);
  const [minted, setMinted] = useState<MintedToken | null>(null);
  const [revokingId, setRevokingId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);  // fail-loud (P18)

  const refresh = useCallback(async () => {
    try {
      const t = await listTokens();
      setTokens(t);
      setError(null);
    } catch (e: unknown) {
      setError(`Couldn’t load tokens — ${presentError(e).headline}`);
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  const onCreated = (t: MintedToken) => { setMinted(t); void refresh(); };
  const onRevoke = async (id: number) => {
    if (revokingId !== null) return;
    setRevokingId(id);
    setError(null);
    try {
      await revokeToken(id);
      await refresh();
    } catch (e: unknown) {
      setError(`Couldn’t revoke token — ${presentError(e).headline}`);
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <div style={{ padding: "8px" }}>
      {error && <div role="alert" style={{ fontSize: 12, color: "var(--danger)", padding: "6px 9px" }}>⚠ {error}</div>}
      {minted && <MintedTokenCard minted={minted} onDismiss={() => setMinted(null)} />}
      <CreateTokenForm onCreated={onCreated} />
      {tokens.map((t) => (
        <TokenRow
          key={t.id}
          token={t}
          revoking={revokingId === t.id}
          disabled={revokingId !== null}
          onRevoke={onRevoke}
        />
      ))}
      {tokens.length === 0 && !error && <div style={{ padding: "8px 4px", color: "var(--t3)", fontSize: 12 }}>No API tokens yet.</div>}
    </div>
  );
}
