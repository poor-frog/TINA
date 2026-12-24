"use client";
/** Calendar connections — the Settings → Calendar body (#1150 plural API).
 *
 *  An account holds up to ten named ICS feeds or selected Google calendars, each with its own enabled flag, auto-join policy and
 *  bot name. This is the durable management surface: list · add · edit · disconnect · sync-one. The
 *  Meetings sidebar keeps its own first-connect card at the point of need (`meetingsOnboarding`).
 *
 *  Three rules this surface exists to hold:
 *
 *  1. **The feed address is write-only.** It goes out on create/replace and never comes back: the
 *     API returns `ics_url_set` plus a recognition mask, and no input here is ever PREFILLED from
 *     the server. Replacing a feed means typing a new one into an empty (masked) field.
 *  2. **Disconnect states its consequence before it fires.** Removing a connection disarms the
 *     meetings it alone imported — the row says so, in place, and needs a second click.
 *  3. **The ten-connection cap is a UI fact, not a surprise 409.** The count is always visible and
 *     Add is refused locally at the cap (the backend 409 stays the real gate, and still surfaces).
 *
 *  Sync is not automatic on the backend after a write, so the client runs it: after a create, and
 *  after any edit whose effect must be reconciled onto already-imported meetings (auto-join, bot
 *  name, enabled, a replaced feed). A rename alone changes nothing downstream, so it skips the sync.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Icon } from "../ui-kit";
import { LucianEmptyState } from "../web/lucian/LucianEmptyState";
import { LucianSwitch } from "../web/lucian/LucianFormControls";
import { LucianGoogleButton } from "../web/lucian/LucianGoogleButton";
import { LucianInlineAlert } from "../web/lucian/LucianInlineAlert";
import { LucianLoadingButton } from "../web/lucian/LucianLoadingButton";
import { LucianSkeletonList } from "../web/lucian/LucianSkeletonCard";
import { LucianSyncStatus, type SyncIndicatorState } from "../web/lucian/LucianSyncStatus";
import "../web/lucian/lucian-023.css";
import { presentError } from "./apiClient";
import { refreshMeetings } from "./liveMeetings";
import { startGoogleCalendarLink } from "../lib/googleCalendarClient";
import {
  MAX_CALENDARS, listCalendarState, createCalendar, createGoogleCalendarConnection,
  updateCalendar, deleteCalendar, disconnectGoogleCalendarAccount,
  syncCalendar, getCalendarSyncStatus, notifyCalendarConnectionsChanged,
  type CalendarConnection, type CalendarUpdateBody, type CalendarSyncStamp,
  type GoogleCalendarAccount,
} from "./plannedApi";
import styles from "./calendarConnections.module.css";

/** Which PATCH fields must be reconciled onto already-imported meetings by a follow-up sync.
 *  A rename is cosmetic on the connection alone — everything else changes what gets joined. */
export function patchNeedsSync(body: CalendarUpdateBody): boolean {
  return body.auto_join !== undefined || body.bot_name !== undefined
    || body.enabled !== undefined || body.ics_url !== undefined;
}

/** The one-line state of a connection's last sync attempt. `last_error` REPLACES the timestamp —
 *  a 200 carrying an error is a failed sync, not a successful one with a footnote. */
export function syncLine(stamp: CalendarSyncStamp | undefined): { ok: boolean; text: string } {
  if (stamp?.last_error) return { ok: false, text: `Last sync failed: ${stamp.last_error}` };
  if (!stamp?.last_sync) return { ok: true, text: "Not synced yet" };
  const c = stamp.counts;
  const counts = c
    ? ` · ${c.created ?? 0} imported, ${c.updated ?? 0} updated${c.cancelled ? `, ${c.cancelled} cancelled` : ""}`
    : "";
  return { ok: true, text: `Synced ${new Date(stamp.last_sync).toLocaleString()}${counts}` };
}

/** What the feed field says. The stored address is NEVER rendered; the mask (host + suffix) is a
 *  recognition hint the API hands out precisely because it is not the credential. */
export function feedLine(cal: CalendarConnection): string {
  if (cal.provider === "google") return `Google Calendar · ${cal.google_account_email || "connected account"}`;
  if (!cal.ics_url_set) return "No feed set";
  return cal.ics_url_masked ? `Feed set · ${cal.ics_url_masked}` : "Feed set";
}

/** Detect Google public-holiday calendars so the UI can mark them cleanly inside the collapsed disclosure. */
export function isHolidayGoogleCalendar(calendarId: string): boolean {
  const lowered = calendarId.trim().toLowerCase();
  return lowered.includes("#holiday@") || lowered.endsWith("@holiday.calendar.google.com");
}

/** The consequence sentence, said BEFORE the destructive click — not after it. */
export function disconnectWarning(name: string, provider?: string): string {
  if (provider === "google") {
    return `Disconnect “${name}”? Meetings this calendar alone imported are removed from Meetings and will not be joined. Other calendars and manually planned meetings stay.`;
  }
  return `Disconnect “${name}”? Meetings this calendar alone imported are removed from Meetings and will not be joined. Meetings from another calendar, and ones you planned by hand, stay. Its feed address is deleted.`;
}

function EditPanel({ cal, busy, onSave, onCancel }: {
  cal: CalendarConnection;
  busy: boolean;
  onSave: (body: CalendarUpdateBody) => void | Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(cal.name);
  const [botName, setBotName] = useState(cal.bot_name ?? "");
  const [icsUrl, setIcsUrl] = useState("");   // always starts EMPTY — nothing stored is echoed back

  const body: CalendarUpdateBody = {};
  if (name.trim() && name.trim() !== cal.name) body.name = name.trim();
  const normalizedBotName = botName.trim() || "TINA";
  if (normalizedBotName !== (cal.bot_name ?? "TINA")) body.bot_name = normalizedBotName;
  if (icsUrl.trim()) body.ics_url = icsUrl.trim();
  const dirty = Object.keys(body).length > 0;

  return (
    <div className={styles.formPanel}>
      <div className={styles.formGrid}>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>Name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={100}
            className={styles.input}
            aria-label={`Name for ${cal.name}`}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>Bot name</span>
          <input
            value={botName}
            onChange={(e) => setBotName(e.target.value)}
            maxLength={100}
            placeholder="TINA"
            className={styles.input}
            aria-label={`Bot name for ${cal.name}`}
          />
        </label>
        {cal.provider !== "google" && (
          <div className={`${styles.field} ${styles.fieldFull}`}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>Replace feed</span>
              <input
                value={icsUrl}
                onChange={(e) => setIcsUrl(e.target.value)}
                type="password"
                autoComplete="new-password"
                placeholder="Paste a new secret ICS address to replace it"
                className={styles.input}
                aria-label={`Replace feed address for ${cal.name}`}
              />
            </label>
            <p className={styles.fieldHelp}>
              The stored address is never shown again. Leave this empty to keep the current feed.
            </p>
          </div>
        )}
      </div>
      <div className={styles.formActions}>
        <button
          type="button"
          disabled={busy || !dirty}
          onClick={() => onSave(body)}
          className={`${styles.btn} ${dirty ? styles.btnPrimary : ""}`}
        >
          {busy ? "Saving…" : "Save"}
        </button>
        <button type="button" disabled={busy} onClick={onCancel} className={styles.btn}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function CalendarRow({ cal, stamp, busy, syncFailed, onPatch, onSync, onDisconnect }: {
  cal: CalendarConnection;
  stamp: CalendarSyncStamp | undefined;
  busy: string | null;
  syncFailed: boolean;
  onPatch: (body: CalendarUpdateBody) => Promise<boolean>;
  onSync: () => void;
  onDisconnect: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const locked = busy !== null;
  const sync = syncLine(stamp);

  const syncState: SyncIndicatorState =
    busy === "sync"
      ? "sync"
      : !sync.ok
        ? "error"
        : stamp?.last_sync
          ? "saved"
          : "idle";

  return (
    <div className={`u023-item ${styles.calRow} ${!cal.enabled ? `is-off ${styles.calRowPaused}` : ""}`}>
      <div className={styles.calTop}>
        <div className={styles.calLead}>
          <span className="u023-ic" aria-hidden="true">
            <Icon name="cal" size={16} />
          </span>
          <div className={styles.calNameWrap}>
            <div className={styles.calTitleRow}>
              <span className={styles.calName}>{cal.name}</span>
              {!cal.enabled && <span className={`${styles.pill} ${styles.pillPaused}`}>Paused</span>}
            </div>
            <span className={styles.calSource}>{feedLine(cal)}</span>
          </div>
        </div>

        <div className={styles.calActions}>
          <LucianLoadingButton
            label="Sync now"
            busyLabel="Syncing…"
            busy={busy === "sync"}
            failed={!sync.ok || syncFailed}
            disabled={locked && busy !== "sync"}
            onClick={onSync}
          />
          <button
            type="button"
            disabled={locked}
            onClick={() => { setEditing((v) => !v); setConfirming(false); }}
            aria-expanded={editing}
            className={styles.btn}
          >
            {editing ? "Close" : "Edit"}
          </button>
          <button
            type="button"
            disabled={locked}
            onClick={() => { setConfirming(true); setEditing(false); }}
            className={`${styles.btn} ${styles.btnDanger}`}
          >
            Disconnect
          </button>
        </div>
      </div>

      <div className={styles.syncWrap}>
        <LucianSyncStatus state={syncState} text={busy === "sync" ? "Syncing calendar…" : sync.text} />
      </div>

      <div className={styles.policyBlock}>
        <LucianSwitch
          checked={cal.enabled}
          disabled={locked}
          label="Enabled — keep syncing this calendar for new meetings"
          onChange={(e) => { void onPatch({ enabled: e.target.checked }); }}
        />

        <div className={`u023-more ${cal.enabled ? "is-open" : ""}`}>
          <div>
            <div className={`u023-opts-inner ${styles.policySub}`}>
              <LucianSwitch
                checked={cal.auto_join}
                disabled={locked || !cal.enabled}
                tabIndex={cal.enabled ? undefined : -1}
                label="Auto-join — send the bot to this calendar’s meetings"
                onChange={(e) => { void onPatch({ auto_join: e.target.checked }); }}
              />
              <span className={styles.botTag}>
                Bot name <code className={styles.botTagCode}>{cal.bot_name || "TINA"}</code>
              </span>
            </div>
          </div>
        </div>
      </div>

      {confirming && (
        <LucianInlineAlert
          tone="danger"
          role="alert"
          message={disconnectWarning(cal.name, cal.provider)}
          actions={
            <>
              <button
                type="button"
                disabled={locked}
                onClick={onDisconnect}
                className={`${styles.btn} ${styles.btnDangerSolid}`}
              >
                {busy === "delete" ? "Disconnecting…" : "Yes, disconnect"}
              </button>
              <button
                type="button"
                disabled={locked}
                onClick={() => setConfirming(false)}
                className={styles.btn}
              >
                Keep it
              </button>
            </>
          }
        />
      )}

      {editing && (
        <EditPanel
          cal={cal}
          busy={busy === "update"}
          onSave={async (body) => {
            const ok = await onPatch(body);
            if (ok) setEditing(false);
          }}
          onCancel={() => setEditing(false)}
        />
      )}
    </div>
  );
}

function AddCalendarForm({ busy, onAdd, onCancel }: {
  busy: boolean;
  onAdd: (body: { name: string; ics_url: string; auto_join: boolean; bot_name?: string }) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [icsUrl, setIcsUrl] = useState("");
  const [botName, setBotName] = useState("");
  const [autoJoin, setAutoJoin] = useState(true);
  const ready = !!name.trim() && !!icsUrl.trim();

  const submit = () => {
    if (!ready || busy) return;
    onAdd({
      name: name.trim(),
      ics_url: icsUrl.trim(),
      auto_join: autoJoin,
      bot_name: botName.trim() || undefined,
    });
  };

  return (
    <div className={styles.icsFormBody}>
      <p className={styles.fieldHelp}>
        Google Calendar: Settings → your calendar → <strong>Integrate calendar</strong> → copy the{" "}
        <strong>Secret address in iCal format</strong>. Outlook: Settings → Calendar → Shared calendars →
        Publish a calendar. Not the public page or embed link — the secret address is a password.
      </p>
      <div className={styles.formGrid}>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>Name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={100}
            placeholder="Work"
            className={styles.input}
            aria-label="Calendar name"
          />
        </label>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>Bot name</span>
          <input
            value={botName}
            onChange={(e) => setBotName(e.target.value)}
            maxLength={100}
            placeholder="TINA"
            className={styles.input}
            aria-label="Bot name for the new calendar"
          />
        </label>
        <label className={`${styles.field} ${styles.fieldFull}`}>
          <span className={styles.fieldLabel}>Secret ICS address</span>
          <input
            value={icsUrl}
            onChange={(e) => setIcsUrl(e.target.value)}
            type="password"
            autoComplete="new-password"
            placeholder="https://calendar.google.com/…/basic.ics"
            className={styles.input}
            aria-label="Secret ICS address"
            onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
          />
        </label>
      </div>
      <LucianSwitch
        checked={autoJoin}
        disabled={busy}
        label="Auto-join meetings imported from this calendar"
        onChange={(e) => setAutoJoin(e.target.checked)}
      />
      <div className={styles.formActions}>
        <button
          type="button"
          disabled={busy || !ready}
          onClick={submit}
          className={`${styles.btn} ${styles.btnPrimary}`}
        >
          {busy ? "Connecting…" : "Connect"}
        </button>
        <button type="button" disabled={busy} onClick={onCancel} className={styles.btn}>
          Cancel
        </button>
      </div>
    </div>
  );
}

export function CalendarConnectionsPanel() {
  const [cals, setCals] = useState<CalendarConnection[] | null>(null);
  const [googleAccounts, setGoogleAccounts] = useState<GoogleCalendarAccount[]>([]);
  const [stamps, setStamps] = useState<Record<string, CalendarSyncStamp>>({});
  const [busy, setBusy] = useState<string | null>(null);   // "new" | "<id>:sync|update|delete"
  const [failedAction, setFailedAction] = useState<string | null>(null);
  const [confirmGoogleAccount, setConfirmGoogleAccount] = useState<string | null>(null);
  const [expandedGoogleAccounts, setExpandedGoogleAccounts] = useState<Record<string, boolean>>({});
  const [authProfile, setAuthProfile] = useState<{ email: string; image: string } | null>(null);
  const [failedAvatars, setFailedAvatars] = useState<Record<string, boolean>>({});
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: "success" | "warn"; text: string } | null>(null);
  const googleLinkTimerRef = useRef<number | null>(null);
  const batchInFlightRef = useRef(false);

  useEffect(() => {
    const onPageShow = () => {
      setBusy((cur) => (cur === "google-link" ? null : cur));
    };
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("pageshow", onPageShow);
      if (googleLinkTimerRef.current !== null) window.clearTimeout(googleLinkTimerRef.current);
    };
  }, []);

  const refresh = useCallback(async (stampOverrides?: Record<string, CalendarSyncStamp>) => {
    try {
      const state = await listCalendarState();
      const list = state.calendars;
      setCals(list); setErr(null);
      setGoogleAccounts(state.google_accounts);
      // One bad stamp must not blank the page — each probe is caught on its own.
      const pairs = await Promise.all(list.map(async (c) => {
        try { return [c.id, await getCalendarSyncStatus(c.id)] as const; }
        catch { return [c.id, {} as CalendarSyncStamp] as const; }
      }));
      const merged: Record<string, CalendarSyncStamp> = Object.fromEntries(pairs);
      if (stampOverrides) {
        for (const [id, override] of Object.entries(stampOverrides)) {
          if (override.last_error && !merged[id]?.last_error) {
            merged[id] = { ...merged[id], ...override };
          }
        }
      }
      setStamps(merged);
    } catch (e: unknown) {
      setCals([]); setGoogleAccounts([]); setErr(presentError(e).headline);
    }
  }, []);
  useEffect(() => {
    void refresh();
    let alive = true;
    fetch("/api/auth/me", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { user?: { email?: string | null; image?: string | null } } | null) => {
        if (!alive) return;
        const email = body?.user?.email?.trim().toLowerCase();
        const image = body?.user?.image?.trim();
        if (email && image) setAuthProfile({ email, image });
      })
      .catch(() => {
        /* ignore — avatar falls back to email initial */
      });
    return () => { alive = false; };
  }, [refresh]);

  const calCount = cals?.length ?? 0;
  const atCap = calCount >= MAX_CALENDARS;

  const add = async (body: { name: string; ics_url: string; auto_join: boolean; bot_name?: string }) => {
    setBusy("new"); setFailedAction(null); setErr(null); setNote(null);
    try {
      const created = await createCalendar(body);
      notifyCalendarConnectionsChanged();
      // The backend does not sync on create — answer the user NOW instead of leaving a silent wait.
      let stamp: CalendarSyncStamp = {};
      try { stamp = await syncCalendar(created.id); }
      catch (e: unknown) { stamp = { last_error: presentError(e).headline }; }
      setStamps((s) => ({ ...s, [created.id]: stamp }));
      setAdding(false);
      setNote(stamp.last_error
        ? { tone: "warn", text: `“${created.name}” connected, but its first sync needs attention.` }
        : { tone: "success", text: `“${created.name}” connected — ${(stamp.counts?.created ?? 0) + (stamp.counts?.updated ?? 0)} upcoming meetings imported.` });
      refreshMeetings();
      await refresh(stamp.last_error ? { [created.id]: stamp } : undefined);
    } catch (e: unknown) { setErr(presentError(e).headline); }
    finally { setBusy(null); }
  };

  const connectGoogle = async (): Promise<boolean> => {
    setBusy("google-link"); setFailedAction(null); setErr(null); setNote(null);
    if (googleLinkTimerRef.current !== null) window.clearTimeout(googleLinkTimerRef.current);
    try {
      await startGoogleCalendarLink(window.location.href);
      // If signIn resolved without unloading (cancelled navigation or inline error), unlock controls.
      googleLinkTimerRef.current = window.setTimeout(() => {
        setBusy((cur) => (cur === "google-link" ? null : cur));
        googleLinkTimerRef.current = null;
      }, 2500);
      return true;
    } catch (e: unknown) {
      setErr(presentError(e).headline);
      setBusy(null);
      return false;
    }
  };

  const addGoogleCalendar = async (account: GoogleCalendarAccount, calendar: GoogleCalendarAccount["calendars"][number]) => {
    const key = `google:${account.id}:${calendar.id}`;
    setBusy(key); setFailedAction(null); setErr(null); setNote(null);
    try {
      const created = await createGoogleCalendarConnection({
        name: calendar.summary || calendar.id,
        google_account_id: account.id,
        google_calendar_id: calendar.id,
        auto_join: false,
      });
      notifyCalendarConnectionsChanged();
      let stamp: CalendarSyncStamp = {};
      try { stamp = await syncCalendar(created.id); }
      catch (e: unknown) { stamp = { last_error: presentError(e).headline }; }
      if (stamp.last_error) setFailedAction(key);
      setStamps((s) => ({ ...s, [created.id]: stamp }));
      setNote(stamp.last_error
        ? { tone: "warn", text: `“${created.name}” connected, but its first sync needs attention.` }
        : { tone: "success", text: `“${created.name}” connected — ${(stamp.counts?.created ?? 0) + (stamp.counts?.updated ?? 0)} upcoming meetings imported. Auto-join is off.` });
      refreshMeetings();
      await refresh(stamp.last_error ? { [created.id]: stamp } : undefined);
    } catch (e: unknown) {
      setFailedAction(key);
      setErr(presentError(e).headline);
    }
    finally { setBusy(null); }
  };

  const addAllMeetingCalendars = async (
    entries: Array<{ account: GoogleCalendarAccount; calendar: GoogleCalendarAccount["calendars"][number] }>,
  ): Promise<boolean> => {
    if (batchInFlightRef.current || busy !== null) return false;
    const remainingSlots = Math.max(0, MAX_CALENDARS - (cals?.length ?? 0));
    const batch = entries.slice(0, remainingSlots);
    if (batch.length === 0) return false;
    batchInFlightRef.current = true;
    setBusy("google-batch"); setFailedAction(null); setErr(null); setNote(null);
    let addedCount = 0;
    let importedCount = 0;
    let syncFailedCount = 0;
    const stampOverrides: Record<string, CalendarSyncStamp> = {};
    try {
      for (const { account, calendar } of batch) {
        const created = await createGoogleCalendarConnection({
          name: calendar.summary || calendar.id,
          google_account_id: account.id,
          google_calendar_id: calendar.id,
          auto_join: false,
        });
        addedCount += 1;
        let stamp: CalendarSyncStamp = {};
        try { stamp = await syncCalendar(created.id); }
        catch (e: unknown) { stamp = { last_error: presentError(e).headline }; }
        if (stamp.last_error) {
          syncFailedCount += 1;
          stampOverrides[created.id] = stamp;
        } else {
          importedCount += (stamp.counts?.created ?? 0) + (stamp.counts?.updated ?? 0);
        }
        setStamps((s) => ({ ...s, [created.id]: stamp }));
      }
      notifyCalendarConnectionsChanged();
      setNote(
        syncFailedCount > 0
          ? { tone: "warn", text: `Added ${addedCount} calendar${addedCount === 1 ? "" : "s"}, but ${syncFailedCount} need attention.` }
          : { tone: "success", text: `Added ${addedCount} meeting calendar${addedCount === 1 ? "" : "s"} — ${importedCount} upcoming meetings imported. Auto-join is off.` },
      );
      refreshMeetings();
      await refresh(Object.keys(stampOverrides).length > 0 ? stampOverrides : undefined);
      return true;
    } catch (e: unknown) {
      if (addedCount > 0) {
        notifyCalendarConnectionsChanged();
        refreshMeetings();
        await refresh(Object.keys(stampOverrides).length > 0 ? stampOverrides : undefined);
      }
      setErr(presentError(e).headline);
      return false;
    } finally {
      batchInFlightRef.current = false;
      setBusy(null);
    }
  };

  const pendingMeetingCalendars = googleAccounts
    .flatMap((account) =>
      account.calendars
        .filter(
          (calendar) =>
            !isHolidayGoogleCalendar(calendar.id) &&
            !cals?.some(
              (cal) =>
                cal.provider === "google" &&
                cal.google_account_id === account.id &&
                cal.google_calendar_id === calendar.id,
            ),
        )
        .map((calendar) => ({ account, calendar })),
    )
    .sort((a, b) => (a.calendar.primary ? 0 : 1) - (b.calendar.primary ? 0 : 1));

  const disconnectGoogleAccount = async (account: GoogleCalendarAccount) => {
    setBusy(`google-account:${account.id}`); setFailedAction(null); setErr(null); setNote(null);
    try {
      await disconnectGoogleCalendarAccount(account.id);
      notifyCalendarConnectionsChanged();
      setConfirmGoogleAccount(null);
      setNote({ tone: "success", text: `Google Calendar account ${account.email} disconnected. TINA will remove its sources on the next sync; meetings with another source remain.` });
      refreshMeetings();
      await refresh();
    } catch (e: unknown) { setErr(presentError(e).headline); }
    finally { setBusy(null); }
  };

  const patch = async (cal: CalendarConnection, body: CalendarUpdateBody): Promise<boolean> => {
    setBusy(`${cal.id}:update`); setFailedAction(null); setErr(null); setNote(null);
    try {
      await updateCalendar(cal.id, body);
      notifyCalendarConnectionsChanged();
      let syncOverride: Record<string, CalendarSyncStamp> | undefined;
      if (patchNeedsSync(body)) {
        // PATCH does not reconcile existing planned meetings; the follow-up sync does.
        try {
          setStamps((s) => ({ ...s, [cal.id]: {} }));
          const st = await syncCalendar(cal.id);
          setStamps((s) => ({ ...s, [cal.id]: st }));
          if (st.last_error) syncOverride = { [cal.id]: st };
        } catch (e: unknown) {
          const failedStamp: CalendarSyncStamp = { last_error: presentError(e).headline };
          setStamps((s) => ({ ...s, [cal.id]: failedStamp }));
          syncOverride = { [cal.id]: failedStamp };
        }
        refreshMeetings();
      }
      await refresh(syncOverride);
      return true;
    } catch (e: unknown) {
      setErr(presentError(e).headline);
      return false;
    }
    finally { setBusy(null); }
  };

  const sync = async (cal: CalendarConnection) => {
    const key = `${cal.id}:sync`;
    setBusy(key); setFailedAction(null); setErr(null); setNote(null);
    try {
      const st = await syncCalendar(cal.id);
      setStamps((s) => ({ ...s, [cal.id]: st }));
      if (st.last_error) setFailedAction(key);
      refreshMeetings();
    } catch (e: unknown) {
      const headline = presentError(e).headline;
      setFailedAction(key);
      setStamps((s) => ({ ...s, [cal.id]: { ...s[cal.id], last_error: headline } }));
      setErr(headline);
    }
    finally { setBusy(null); }
  };

  const disconnect = async (cal: CalendarConnection) => {
    setBusy(`${cal.id}:delete`); setFailedAction(null); setErr(null); setNote(null);
    try {
      await deleteCalendar(cal.id);
      notifyCalendarConnectionsChanged();
      setNote({ tone: "success", text: `“${cal.name}” disconnected.` });
      refreshMeetings();
      await refresh();
    } catch (e: unknown) { setErr(presentError(e).headline); }
    finally { setBusy(null); }
  };

  const busyFor = (id: string): string | null => (busy?.startsWith(`${id}:`) ? busy.slice(id.length + 1) : busy ? "other" : null);

  return (
    <div className={styles.root}>
      {err && (
        <LucianInlineAlert
          tone="danger"
          role="alert"
          message={err}
          onDismiss={() => setErr(null)}
          dismissLabel="Dismiss calendar error"
        />
      )}
      {note && (
        <LucianInlineAlert
          tone={note.tone}
          role="status"
          message={note.text}
          onDismiss={() => setNote(null)}
          dismissLabel="Dismiss calendar notice"
        />
      )}

      <section className={styles.section} aria-label="Google Calendar accounts">
        <div className={styles.sectionHead}>
          <div className={styles.sectionTitleGroup}>
            <h3 className={styles.sectionTitle}>Google Calendar</h3>
            <p className={styles.sectionDesc}>
              TINA asks for read-only access to list your Google calendars and sync upcoming events from the calendars you add.
            </p>
          </div>
          <div className={styles.sectionHeadActions}>
            <LucianGoogleButton
              label={googleAccounts.length ? "Connect another Google account" : "Connect Google Calendar"}
              busyLabel="Opening Google…"
              busy={busy === "google-link"}
              disabled={busy !== null}
              onClick={() => void connectGoogle()}
            />
          </div>
        </div>

        {googleAccounts.length > 0 && (
          <div className={styles.accountList}>
            {googleAccounts.map((account) => (
              <div key={account.id} className={styles.accountBlock}>
                <div className={styles.accountHeader}>
                  <div className={styles.accountIdentity}>
                    {(() => {
                      const matchesAuth =
                        Boolean(authProfile?.image) &&
                        authProfile!.email === account.email.trim().toLowerCase() &&
                        !failedAvatars[account.id];
                      return (
                        <span className={styles.accountAvatar} aria-hidden="true">
                          {matchesAuth ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={authProfile!.image}
                              alt=""
                              referrerPolicy="no-referrer"
                              className={styles.accountAvatarImg}
                              onError={() =>
                                setFailedAvatars((cur) => ({ ...cur, [account.id]: true }))
                              }
                            />
                          ) : (
                            (account.email || "G").charAt(0).toUpperCase()
                          )}
                        </span>
                      );
                    })()}
                    <span className={styles.accountEmail}>{account.email}</span>
                  </div>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => setConfirmGoogleAccount(account.id)}
                    className={`${styles.btn} ${styles.btnDanger}`}
                  >
                    Disconnect account
                  </button>
                </div>

                {confirmGoogleAccount === account.id && (
                  <LucianInlineAlert
                    tone="danger"
                    role="alert"
                    message="This removes this account’s calendar sources from Meetings; events also present in another calendar or planned manually remain."
                    actions={
                      <>
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void disconnectGoogleAccount(account)}
                          className={`${styles.btn} ${styles.btnDangerSolid}`}
                        >
                          {busy === `google-account:${account.id}` ? "Disconnecting…" : "Confirm disconnect"}
                        </button>
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => setConfirmGoogleAccount(null)}
                          className={styles.btn}
                        >
                          Keep account
                        </button>
                      </>
                    }
                  />
                )}

                {(() => {
                  const unaddedCalendars = account.calendars.filter(
                    (calendar) =>
                      !cals?.some(
                        (cal) =>
                          cal.provider === "google" &&
                          cal.google_account_id === account.id &&
                          cal.google_calendar_id === calendar.id,
                      ),
                  );
                  if (unaddedCalendars.length === 0) return null;
                  const isOpen = Boolean(expandedGoogleAccounts[account.id]);
                  return (
                    <div className={styles.googleCalDisclosure}>
                      <button
                        type="button"
                        className={styles.googleCalToggle}
                        aria-expanded={isOpen}
                        onClick={() =>
                          setExpandedGoogleAccounts((cur) => ({ ...cur, [account.id]: !cur[account.id] }))
                        }
                      >
                        <span>Other calendars ({unaddedCalendars.length})</span>
                        <ChevronDown
                          size={13}
                          strokeWidth={1.85}
                          aria-hidden="true"
                          className={`${styles.googleCalChevron} ${isOpen ? styles.googleCalChevronOpen : ""}`}
                        />
                      </button>
                      {isOpen && (
                        <div className={styles.googleCalList}>
                          {unaddedCalendars.map((calendar) => {
                            const addingThis = busy === `google:${account.id}:${calendar.id}`;
                            const holiday = isHolidayGoogleCalendar(calendar.id);
                            return (
                              <div key={calendar.id} className={styles.googleCalRow}>
                                <div className={styles.googleCalInfo}>
                                  <span className={styles.googleCalName}>{calendar.summary}</span>
                                  {calendar.primary && <span className={styles.pill}>Primary</span>}
                                  {holiday && <span className={styles.pill}>Holiday</span>}
                                </div>
                                <LucianLoadingButton
                                  label="Add to TINA"
                                  busyLabel="Syncing…"
                                  busy={addingThis}
                                  failed={failedAction === `google:${account.id}:${calendar.id}`}
                                  disabled={busy !== null || atCap}
                                  onClick={() => void addGoogleCalendar(account, calendar)}
                                />
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className={styles.section} aria-label="Connected calendars">
        <div className={styles.sectionHead}>
          <div className={styles.sectionTitleGroup}>
            <h3 className={styles.sectionTitle}>Connected calendars</h3>
            <p className={styles.sectionDesc}>
              Scheduled meetings sync into Meetings; auto-join is configured per calendar.
            </p>
          </div>
          {cals !== null && cals.length > 0 && (
            <div className={styles.capacityMeta}>
              <span className={styles.capacityText}>
                {calCount} of {MAX_CALENDARS} calendars connected
              </span>
              <div className={styles.capacityTrack} aria-hidden="true">
                {Array.from({ length: MAX_CALENDARS }, (_, idx) => (
                  <span
                    key={idx}
                    className={`${styles.capacitySlot} ${
                      idx < calCount
                        ? atCap
                          ? styles.capacitySlotFull
                          : styles.capacitySlotFilled
                        : ""
                    }`}
                  />
                ))}
              </div>
            </div>
          )}
        </div>

        {cals === null ? (
          <div className={styles.stateBody}>
            <LucianSkeletonList count={2} variant="row" label="Loading calendars…" />
          </div>
        ) : cals.length === 0 ? (
          <div className={styles.stateBody}>
            {googleAccounts.length > 0 ? (
              pendingMeetingCalendars.length > 0 ? (
                <LucianEmptyState
                  title="Google account connected — add your meeting calendars"
                  doneTitle="Adding meeting calendars…"
                  description="Add your primary and non-holiday Google calendars (auto-join stays off until you turn it on), or add a secret ICS feed."
                  actionLabel={
                    busy === "google-batch"
                      ? "Adding calendars…"
                      : `Add meeting calendars (${Math.min(pendingMeetingCalendars.length, MAX_CALENDARS)})`
                  }
                  onAction={() => addAllMeetingCalendars(pendingMeetingCalendars)}
                  secondaryLabel="Add secret ICS feed"
                  onSecondaryAction={() => { setAdding(true); setNote(null); }}
                  testId="calendar-connected-empty-state"
                />
              ) : (
                <LucianEmptyState
                  title="No calendars active right now."
                  description="Your Google account is connected above. Expand Other calendars to add one back, or add a secret ICS feed."
                  actionLabel="Add secret ICS feed"
                  onAction={() => { setAdding(true); setNote(null); }}
                  testId="calendar-connected-empty-state"
                />
              )
            ) : (
              <LucianEmptyState
                title="No calendars connected yet."
                doneTitle="Opening Google Calendar…"
                description="Connect Google Calendar above or add a secret ICS feed from Outlook or Apple Calendar so TINA can sync your upcoming meetings."
                actionLabel="Connect with Google"
                onAction={() => connectGoogle()}
                secondaryLabel="Add secret ICS feed"
                onSecondaryAction={() => { setAdding(true); setNote(null); }}
                testId="calendar-empty-state"
              />
            )}
          </div>
        ) : (
          <div className={styles.calList}>
            {cals.map((c) => (
              <CalendarRow
                key={c.id}
                cal={c}
                stamp={stamps[c.id]}
                busy={busyFor(c.id)}
                syncFailed={failedAction === `${c.id}:sync`}
                onPatch={(b) => patch(c, b)}
                onSync={() => void sync(c)}
                onDisconnect={() => void disconnect(c)}
              />
            ))}
          </div>
        )}
      </section>

      <section className={styles.section} aria-label="Secret ICS feed">
        {adding ? (
          <>
            <div className={styles.sectionHead}>
              <div className={styles.sectionTitleGroup}>
                <h3 className={styles.sectionTitle}>Add a secret ICS feed</h3>
                <p className={styles.sectionDesc}>
                  Connect Outlook, Apple Calendar, or any private iCal feed. Your secret address is write-only.
                </p>
              </div>
            </div>
            <AddCalendarForm
              busy={busy === "new"}
              onAdd={(b) => void add(b)}
              onCancel={() => setAdding(false)}
            />
          </>
        ) : (
          <div className={styles.icsFooterBar}>
            <div className={styles.icsFooterCopy}>
              <strong>Secret ICS feed (Outlook, Apple Calendar, or custom)</strong>
              <p>
                {atCap
                  ? `You have all ${MAX_CALENDARS} calendars connected — disconnect one to add another.`
                  : "Prefer an iCal address instead of Google OAuth? Connect a private read-only ICS feed."}
              </p>
            </div>
            <button
              type="button"
              disabled={atCap || busy !== null}
              onClick={() => { setAdding(true); setNote(null); }}
              className={styles.btn}
            >
              + Add calendar
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
