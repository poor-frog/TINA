"use client";
/** WebTopBar — Global Production User UI header with Cmd+K search, live-meeting pill,
 *  and Split-Button `Capture ▾` (Join live now | Plan / Schedule | Connect Calendar). */
import { WebIcon } from "./Icons";
import { LucianCommandKButton } from "./lucian/LucianCommandKButton";
import { LucianCaptureSplitButton } from "./lucian/LucianCaptureSplitButton";
import { LucianDynamicIsland } from "./lucian/LucianDynamicIsland";
import { LucianCaptureModal, type CaptureModalMode } from "./lucian/LucianCaptureModal";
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
          {title && <span>{title}</span>}
          {!wsConnected && (
            <span style={{ fontSize: 11.5, color: "var(--tw-text-4)" }} title="Live meeting updates reconnecting">
              · syncing…
            </span>
          )}
        </div>

        <div className="tina-web-search-wrap">
          <LucianCommandKButton onTrigger={onOpenSearch} />
        </div>

        <div className="tina-web-topbar-right">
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
