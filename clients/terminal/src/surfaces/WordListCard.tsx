"use client";
/** WordListCard — Persistent user Word List for live translation & ASR homophone correction.
 *  Backed by agent-api `GET`/`PUT /api/translation-glossary` (owner-scoped SQLite store). */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { LucianTagInput } from "../web/lucian/LucianTagInput";
import { parseWordListInput } from "./transcript-batch-replace";

interface GlossaryPayload {
  terms?: string[];
  max_terms?: number;
  updated_at?: number | null;
  added?: number;
}

const DEFAULT_MAX_TERMS = 64;

export function WordListCard() {
  const [terms, setTerms] = useState<string[]>([]);
  const [maxTerms, setMaxTerms] = useState(DEFAULT_MAX_TERMS);
  const [draft, setDraft] = useState("");
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkText, setBulkText] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [shakeKey, setShakeKey] = useState(0);
  const [removingTerms, setRemovingTerms] = useState<Set<string>>(() => new Set());
  const mounted = useRef(true);

  async function loadGlossary() {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/translation-glossary", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as GlossaryPayload;
      if (!mounted.current) return;
      const list = Array.isArray(data.terms) ? data.terms.filter((t): t is string => typeof t === "string" && !!t.trim()) : [];
      setTerms(list);
      setBulkText(list.join("\n"));
      if (typeof data.max_terms === "number" && data.max_terms > 0) setMaxTerms(data.max_terms);
    } catch {
      if (mounted.current) setError("Could not load Word List right now.");
    } finally {
      if (mounted.current) setLoading(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    void loadGlossary();
    return () => { mounted.current = false; };
  }, []);

  async function persist(nextTerms: string[], message: string): Promise<boolean> {
    setSaving(true);
    setError("");
    setStatus("");
    try {
      const res = await fetch("/api/translation-glossary", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ terms: nextTerms }),
        cache: "no-store",
      });
      if (!res.ok) {
        const detail = (await res.json().catch(() => ({}))) as { detail?: string; error?: string };
        throw new Error(detail.detail || detail.error || `Failed to save (HTTP ${res.status})`);
      }
      const data = (await res.json()) as GlossaryPayload;
      if (!mounted.current) return true;
      const saved = Array.isArray(data.terms) ? data.terms : nextTerms;
      setTerms(saved);
      setBulkText(saved.join("\n"));
      setStatus(message);
      return true;
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : "Could not save Word List.");
      return false;
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  async function commitDraft() {
    if (loading || saving) return;
    if (terms.length >= maxTerms) {
      setStatus(`Word List is full (${maxTerms} terms).`);
      setShakeKey((k) => k + 1);
      return;
    }
    const added = parseWordListInput(draft, maxTerms);
    if (!added.length) {
      setStatus("Enter a term with 2–64 characters.");
      setShakeKey((k) => k + 1);
      return;
    }
    setSaving(true);
    setError("");
    setStatus("");
    try {
      // Atomic server-side merge avoids clobbering terms added from another tab or Batch Replace.
      const res = await fetch("/api/translation-glossary/terms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ terms: added }),
        cache: "no-store",
      });
      if (!res.ok) {
        const detail = (await res.json().catch(() => ({}))) as { detail?: string; error?: string };
        throw new Error(detail.detail || detail.error || `Failed to save (HTTP ${res.status})`);
      }
      const data = (await res.json()) as GlossaryPayload;
      if (!mounted.current) return;
      const saved = Array.isArray(data.terms) ? data.terms : parseWordListInput([...terms, ...added].join("\n"), maxTerms);
      setTerms(saved);
      setBulkText(saved.join("\n"));
      setDraft("");
      const countAdded = typeof data.added === "number" ? data.added : added.length;
      if (countAdded === 0) {
        setShakeKey((k) => k + 1);
      }
      setStatus(countAdded > 0 ? `Saved ${saved.length} term${saved.length === 1 ? "" : "s"}.` : "Already in Word List.");
    } catch (err) {
      if (mounted.current) {
        setError(err instanceof Error ? err.message : "Could not save Word List.");
        setShakeKey((k) => k + 1);
      }
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  async function handleAdd(event: FormEvent) {
    event.preventDefault();
    await commitDraft();
  }

  async function handleRemove(termToRemove: string) {
    setRemovingTerms((prev) => {
      const nextSet = new Set(prev);
      nextSet.add(termToRemove);
      return nextSet;
    });
    const next = terms.filter((item) => item !== termToRemove);
    try {
      await persist(next, `Removed "${termToRemove}".`);
    } finally {
      if (mounted.current) {
        setRemovingTerms((prev) => {
          if (!prev.has(termToRemove)) return prev;
          const nextSet = new Set(prev);
          nextSet.delete(termToRemove);
          return nextSet;
        });
      }
    }
  }

  async function handleBulkSave() {
    const parsed = parseWordListInput(bulkText, maxTerms);
    await persist(parsed, `Saved ${parsed.length} term${parsed.length === 1 ? "" : "s"}.`);
  }

  return (
    <section
      aria-labelledby="word-list-heading"
      style={{
        display: "grid",
        gap: 14,
        padding: 20,
        border: "1px solid var(--line)",
        borderRadius: 12,
        background: "var(--panel)",
        color: "var(--t1)",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
        <div>
          <h3 id="word-list-heading" style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>
            Word List (Live Translation &amp; ASR Glossary)
          </h3>
          <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--t2)", lineHeight: 1.5 }}>
            Add product names, teammates, and domain jargon once. TINA injects them automatically into every live translation to fix ASR homophone slips (you can also write <code>Ti na -&gt; TINA</code>).
          </p>
        </div>
        <span className={`u029-n ${terms.length >= maxTerms ? "full" : ""}`}>
          {terms.length} / {maxTerms}
        </span>
      </div>

      {error && (
        <div role="alert" style={{ padding: "10px 12px", borderRadius: 8, border: "1px solid var(--danger)", background: "var(--dangerbg)", color: "var(--danger)", fontSize: 13, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <span>{error}</span>
          <button type="button" disabled={loading || saving} onClick={() => void loadGlossary()} style={{ padding: "4px 10px", borderRadius: 6, border: "1px solid currentColor", background: "transparent", color: "inherit", cursor: "pointer", fontSize: 12 }}>
            Retry
          </button>
        </div>
      )}

      {loading && (
        <p role="status" style={{ margin: 0, fontSize: 13, color: "var(--t2)" }}>Loading Word List…</p>
      )}

      <form onSubmit={(e) => void handleAdd(e)}>
        <LucianTagInput
          tags={terms}
          draft={draft}
          onDraftChange={setDraft}
          onCommitDraft={() => void commitDraft()}
          onRemoveTag={(term) => void handleRemove(term)}
          removingTags={removingTerms}
          maxTags={maxTerms}
          disabled={loading || saving}
          inputDisabled={loading}
          inputReadOnly={saving || terms.length >= maxTerms}
          inputAriaLabel="Add glossary term"
          listAriaLabel="Saved glossary terms"
          placeholder="e.g. TINA, ECS Fargate, Minh Anh, or Ti na -> TINA"
          maxLength={256}
          shakeKey={shakeKey}
          helperText={
            !loading && terms.length === 0
              ? "No custom terms yet. Press Enter or comma to add product or teammate names."
              : "Press Enter or comma to add · Backspace twice removes the last term."
          }
          actionSlot={
            <button
              type="submit"
              disabled={loading || saving || !draft.trim() || terms.length >= maxTerms}
              style={{
                minHeight: 34,
                padding: "6px 14px",
                borderRadius: 9,
                border: "1px solid var(--accent)",
                background: "var(--accent)",
                color: "var(--on-accent)",
                fontWeight: 600,
                fontSize: 13,
                cursor: loading || saving || !draft.trim() || terms.length >= maxTerms ? "not-allowed" : "pointer",
                opacity: loading || saving || !draft.trim() || terms.length >= maxTerms ? 0.55 : 1,
                flexShrink: 0,
              }}
            >
              Add term
            </button>
          }
        />
      </form>

      <details open={bulkOpen} onToggle={(e) => setBulkOpen(e.currentTarget.open)} style={{ border: "1px solid var(--line)", borderRadius: 8, padding: "10px 12px", background: "var(--bg)" }}>
        <summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 600, color: "var(--t2)" }}>
          Bulk edit (paste one term per line or comma-separated)
        </summary>
        <div style={{ display: "grid", gap: 10, marginTop: 10 }}>
          <textarea
            aria-label="Bulk Word List"
            rows={5}
            value={bulkText}
            disabled={loading || saving}
            maxLength={4096}
            placeholder={"TINA\nECS Fargate\nTi na -> TINA"}
            onChange={(e) => setBulkText(e.target.value)}
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: "9px 11px",
              borderRadius: 8,
              border: "1px solid var(--line2)",
              background: "var(--panel)",
              color: "var(--t1)",
              fontSize: 13,
              lineHeight: 1.5,
              resize: "vertical",
            }}
          />
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <button
              type="button"
              disabled={loading || saving}
              onClick={() => void handleBulkSave()}
              style={{
                minHeight: 34,
                padding: "6px 14px",
                borderRadius: 8,
                border: "1px solid var(--line2)",
                background: "var(--panel2, var(--panel))",
                color: "var(--t1)",
                fontWeight: 600,
                fontSize: 12,
                cursor: "pointer",
              }}
            >
              {saving ? "Saving…" : "Save word list"}
            </button>
          </div>
        </div>
      </details>

      {status && <p role="status" style={{ margin: 0, fontSize: 12, color: "var(--t2)" }}>{status}</p>}
    </section>
  );
}
