"use client";
import { RoutinesBoard } from "../surfaces/routines";
import { useState } from "react";
import { RoutineCreateDialog } from "./RoutineCreateDialog";
import { RoutineQueuePanel } from "./RoutineQueuePanel";
import { LucianSlidingTabs } from "./lucian/LucianSlidingTabs";
import { LucianSkeletonList } from "./lucian/LucianSkeletonCard";

export function RoutinesView() {
  const [creating, setCreating] = useState(false);
  const [boardRevision, setBoardRevision] = useState(0);
  const [queueRevision, setQueueRevision] = useState(0);
  return (
    <div className="tina-web-embedded-surface">
      <RoutinesBoard
        web={{
          onCreate: () => setCreating(true),
          refreshVersion: boardRevision,
          onMutated: () => setQueueRevision((value) => value + 1),
          beforeTable: (
            <RoutineQueuePanel
              revision={queueRevision}
              onMutated={() => setBoardRevision((value) => value + 1)}
            />
          ),
          loading: <LucianSkeletonList count={4} variant="row" label="Loading routines…" />,
          renderFilters: (value, onChange, counts) => (
            <LucianSlidingTabs
              ariaLabel="Filter routines"
              value={value}
              onChange={onChange}
              tabs={[
                { id: "all", label: "All", count: counts?.all },
                { id: "enabled", label: "Enabled", count: counts?.enabled },
                { id: "disabled", label: "Disabled", count: counts?.disabled },
              ]}
            />
          ),
        }}
      />
      {creating && (
        <RoutineCreateDialog
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            setBoardRevision((value) => value + 1);
            setQueueRevision((value) => value + 1);
          }}
        />
      )}
    </div>
  );
}
