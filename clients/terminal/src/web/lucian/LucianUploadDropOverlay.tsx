"use client";
// Lucian UX/UI Prompt #032 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#032
import "./lucian-032.css";

export interface LucianUploadDropOverlayProps {
  workspaceName: string;
  testId?: string;
}

export function LucianUploadDropOverlay({
  workspaceName,
  testId = "lucian-upload-drop-overlay",
}: LucianUploadDropOverlayProps) {
  return (
    <div className="ux u032-overlay" aria-hidden="true" data-testid={testId}>
      <div className="u032-card">
        <svg className="u032-dash" aria-hidden="true">
          <rect width="100%" height="100%" rx="25" />
        </svg>
        <span className="u032-orb" aria-hidden="true">
          <svg viewBox="0 0 28 28">
            <path d="M8.5 20.5H7a5 5 0 0 1-.6-10 7 7 0 0 1 13.4-1.6A5.5 5.5 0 0 1 21 20.5h-1.5M14 13v10M10.5 16.5L14 13l3.5 3.5" />
          </svg>
        </span>
        <b>
          Drop files into <em>{workspaceName}</em>
        </b>
        <small>PDF, Markdown, TXT, PNG, JPG · Tina indexes them automatically</small>
      </div>
    </div>
  );
}
