"use client";
import { RoutinesBoard } from "../surfaces/routines";
import { useState } from "react";
import { RoutineCreateDialog } from "./RoutineCreateDialog";
import { LucianSlidingTabs } from "./lucian/LucianSlidingTabs";
import { LucianSkeletonList } from "./lucian/LucianSkeletonCard";

export function RoutinesView() {
  const [creating, setCreating] = useState(false);
  const [revision, setRevision] = useState(0);
  return (
    <div className="tina-web-embedded-surface">
      <RoutinesBoard
        key={revision}
        web={{
          onCreate: () => setCreating(true),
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
          onSaved={() => { setCreating(false); setRevision((value) => value + 1); }}
        />
      )}
    </div>
  );
}
