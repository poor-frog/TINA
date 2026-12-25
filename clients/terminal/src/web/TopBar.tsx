"use client";
/** WebTopBar — Global Production User UI header with page title, live-meeting pill,
 *  mobile search trigger, and Split-Button `Capture ▾` (Join live now | Plan / Schedule | Connect Calendar). */
import { Search } from "lucide-react";
import { WebIcon } from "./Icons";
import { LucianCaptureSplitButton } from "./lucian/LucianCaptureSplitButton";
import { LucianDynamicIsland } from "./lucian/LucianDynamicIsland";
import { LucianCaptureModal, type CaptureModalMode } from "./lucian/LucianCaptureModal";
import { TetHeaderLanterns } from "./tet/TetDecorations";
import type { MeetingMock } from "../surfaces/meetingModel";

export type { CaptureModalMode };

export function WebTopBar({
  title,
  liveMeeting,
  liveMeetings,
  wsConnected,
  meetingsOnly = false,
  hideBar = false,
  onOpenMobileNav,
  onOpenSearch,
  onOpenMeeting,
  onOpenCalendarSettings,
  captureOpen,
  captureMode = "live",
  onOpenCapture,
  onCloseCapture,
}: {
  title: string;
  liveMeeting?: MeetingMock;
  liveMeetings?: MeetingMock[];
  wsConnected: boolean;
  meetingsOnly?: boolean;
  hideBar?: boolean;
  onOpenMobileNav: () => void;
  onOpenSearch: () => void;
  onOpenMeeting: (meetingId: string, opts?: { startBrief?: boolean }) => void;
  onOpenCalendarSettings: () => void;
  captureOpen: boolean;
  captureMode?: CaptureModalMode;
  onOpenCapture: (mode?: CaptureModalMode) => void;
  onCloseCapture: () => void;
}) {
  return (
    <>
      {!hideBar && <header className="tina-web-topbar">
        <div className="tina-web-topbar-left">
          <button
            type="button"
            className="tina-web-mobile-menu"
            aria-label="Open navigation"
            onClick={onOpenMobileNav}
          >
            <WebIcon name="menu" size={18} />
          </button>
          <nav className="tina-web-breadcrumb" aria-label="Breadcrumb">
            <span className="tina-web-crumb-root">{meetingsOnly ? "MeetTINA" : "TINA"}</span>
            <span className="tina-web-crumb-sep" aria-hidden="true">/</span>
            <span className="tina-web-crumb-current" aria-current="page">
              {title || "Ask Tina"}
            </span>
          </nav>
          {!wsConnected && (
            <span
              className="tina-web-sync-pill"
              role="status"
              title="Live meeting updates reconnecting"
            >
              Syncing…
            </span>
          )}
        </div>

        <div className="tina-web-topbar-right">
          <TetHeaderLanterns variant="app" />
          <button
            type="button"
            className="tina-web-mobile-search"
            aria-label="Search meetings and tasks"
            title="Search… (⌘K)"
            onClick={onOpenSearch}
          >
            <Search size={16} strokeWidth={1.85} aria-hidden="true" />
          </button>
          <LucianDynamicIsland
            liveMeetings={liveMeetings && liveMeetings.length > 0 ? liveMeetings : liveMeeting ? [liveMeeting] : []}
            onOpenMeeting={onOpenMeeting}
          />
          <LucianCaptureSplitButton
            onJoin={() => onOpenCapture("live")}
            onSchedule={() => onOpenCapture("schedule")}
            onConnectCalendar={onOpenCalendarSettings}
          />
        </div>
      </header>}

      {captureOpen && (
        <LucianCaptureModal
          initialMode={captureMode}
          meetingsOnly={meetingsOnly}
          onClose={onCloseCapture}
          onCaptured={(meetingId, opts) => {
            onCloseCapture();
            if (meetingId) onOpenMeeting(meetingId, opts);
          }}
        />
      )}
    </>
  );
}
