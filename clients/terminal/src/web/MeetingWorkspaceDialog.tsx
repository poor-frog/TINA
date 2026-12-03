"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, getJson, presentError } from "../surfaces/apiClient";
import {
  createSharedWorkspace,
  listSharedMemberships,
  readActiveSet,
  readAttachedWorkspaces,
  shareEnableWorkspace,
} from "../surfaces/workspaceApi";
import type { MeetingMock } from "../surfaces/meetingModel";

interface WorkspaceChoice {
  value: string;
  id: string;
  label: string;
  kind: "shared" | "slot";
}

export function canSetMeetingWorkspace(meeting: MeetingMock): boolean {
  return !meeting.shared && /^[1-9]\d*$/.test(meeting.id) &&
    (meeting.live_status === "completed" || meeting.live_status === "stopped");
}

export function MeetingWorkspaceDialog({ meeting, onClose, onSaved }: {
  meeting: MeetingMock;
  onClose: () => void;
  onSaved: (workspace: string | null) => void;
}) {
  const current = meeting.workspace_id ?? "";
  const modal = useRef<HTMLDialogElement>(null);
  const [selection, setSelection] = useState(current ? `shared:${current}` : "");
  const [choices, setChoices] = useState<WorkspaceChoice[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");

  useEffect(() => {
    const element = modal.current;
    element?.showModal();
    let active = true;
    void Promise.all([
      listSharedMemberships().catch(() => []),
      readAttachedWorkspaces().catch(() => null),
      readActiveSet().catch(() => null),
    ])
      .then(([memberships, attached, activeSet]) => {
        if (!active) return;
        const primarySlug = activeSet?.active.find((m) => m.primary)?.slug ?? "seed";
        const sharedChoices: WorkspaceChoice[] = memberships
          .filter(({ role }) => role === "owner" || role === "contributor")
          .map(({ workspace_id: id }) => ({
            value: `shared:${id}`,
            id,
            label: attached?.slots[id]?.name?.trim() || id,
            kind: "shared",
          }));
        const slotChoices: WorkspaceChoice[] = Object.entries(attached?.slots ?? {})
          .filter(([slug, slot]) => slug !== "seed" && slug !== primarySlug && !slot.archived && !sharedChoices.some((c) => c.id === slug))
          .map(([slug, slot]) => ({
            value: `slot:${slug}`,
            id: slug,
            label: slot.name?.trim() || slug,
            kind: "slot",
          }));
        setChoices([...sharedChoices, ...slotChoices]);
      })
      .catch((error: unknown) => {
        if (active) setLoadError(presentError(error).headline);
      });
    return () => {
      active = false;
      element?.close();
    };
  }, []);

  const sharedChoices = (choices ?? []).filter((c) => c.kind === "shared");
  const slotChoices = (choices ?? []).filter((c) => c.kind === "slot");
  const currentValue = current ? `shared:${current}` : "";

  const createNewWorkspace = async () => {
    const trimmed = newName.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setSaveError("");
    try {
      const created = await createSharedWorkspace(trimmed.slice(0, 60));
      const added: WorkspaceChoice = {
        value: `shared:${created.workspace_id}`,
        id: created.workspace_id,
        label: created.name || trimmed,
        kind: "shared",
      };
      setChoices((prev) => [...(prev ?? []), added]);
      setSelection(added.value);
      setNewName("");
      setCreating(false);
    } catch (error) {
      setSaveError(presentError(error).headline);
    } finally {
      setSaving(false);
    }
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || currentValue === selection || (selection && !choices?.some(({ value }) => value === selection))) return;
    setSaving(true);
    setSaveError("");
    try {
      let targetWorkspaceId: string | null = null;
      let label: string | null = null;
      if (selection.startsWith("shared:")) {
        targetWorkspaceId = selection.slice("shared:".length);
        label = choices?.find(({ value }) => value === selection)?.label ?? targetWorkspaceId;
      } else if (selection.startsWith("slot:")) {
        const slug = selection.slice("slot:".length);
        const promoted = await shareEnableWorkspace(slug);
        targetWorkspaceId = promoted.workspace_id;
        label = choices?.find(({ value }) => value === selection)?.label ?? targetWorkspaceId;
      }
      const result = await getJson<{ workspace_id: string | null }>(`/api/meetings/${meeting.id}/workspace`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace_id: targetWorkspaceId, expected_workspace_id: current || null }),
      });
      onSaved(result.workspace_id ? (label ?? result.workspace_id) : null);
    } catch (error) {
      setSaveError(error instanceof ApiError && error.status === 403
        ? "You need contributor or owner access to the selected workspace."
        : presentError(error).headline);
      setSaving(false);
    }
  };

  return (
    <dialog
      className="tina-web-modal tina-web-meeting-workspace-dialog"
      ref={modal}
      aria-labelledby="meeting-workspace-dialog-title"
      onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }}
    >
      <form onSubmit={(event) => void save(event)}>
        <div className="tina-web-modal-head">
          <h2 id="meeting-workspace-dialog-title">{current ? "Change workspace" : "Add to workspace"}</h2>
        </div>
        <div className="tina-web-modal-body">
          <p>{meeting.title_custom ?? meeting.title}</p>
          <label className="tina-web-field">
            <span>Workspace</span>
            <select value={selection} onChange={(e) => setSelection(e.target.value)} disabled={saving}>
              <option value="">My Space · Private</option>
              {current && !choices?.some(({ value }) => value === currentValue) && <option value={currentValue}>{current}</option>}
              {sharedChoices.length > 0 && (
                <optgroup label="Shared workspaces">
                  {sharedChoices.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
                </optgroup>
              )}
              {slotChoices.length > 0 && (
                <optgroup label="Your other workspaces (enables sharing)">
                  {slotChoices.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
                </optgroup>
              )}
            </select>
          </label>
          {!creating ? (
            <div>
              <button type="button" className="tina-web-btn-ghost" disabled={saving} onClick={() => setCreating(true)}>
                + New workspace
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <input
                type="text"
                aria-label="New workspace name"
                placeholder="Workspace name…"
                maxLength={60}
                value={newName}
                disabled={saving}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void createNewWorkspace();
                  }
                }}
              />
              <button type="button" className="tina-web-btn-primary" disabled={saving || !newName.trim()} onClick={() => void createNewWorkspace()}>
                Create
              </button>
              <button type="button" className="tina-web-btn-ghost" disabled={saving} onClick={() => { setCreating(false); setNewName(""); }}>
                Cancel
              </button>
            </div>
          )}
          <p>Workspace members can view this meeting and its transcript. Recording access is managed separately.</p>
          {choices === null && !loadError && <p role="status">Loading workspaces…</p>}
          {loadError && <p role="alert">{loadError}</p>}
          {saveError && <p role="alert">{saveError}</p>}
          <div className="tina-web-modal-actions">
            <button className="tina-web-btn-ghost" type="button" onClick={onClose} disabled={saving}>Cancel</button>
            <button className="tina-web-btn-primary" type="submit" disabled={saving || currentValue === selection}>
              {saving ? "Saving…" : selection ? "Save workspace" : "Remove from workspace"}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
