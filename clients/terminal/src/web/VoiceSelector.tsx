"use client";
/** VoiceSelector — Searchable, region-filterable TTS voice catalog with radio selection
 *  and per-voice inline sample preview (Play / Loading / Stop). */
import { useEffect, useId, useMemo, useState } from "react";
import { WebIcon } from "./Icons";
import styles from "./VoiceSelector.module.css";

export interface VoiceSelectorOption {
  value: string;
  label: string;
  region?: string;
  isDefault?: boolean;
}

export interface VoiceSelectorProps {
  options: ReadonlyArray<VoiceSelectorOption>;
  value: string;
  onChange: (value: string) => void;
  ariaLabel?: string;
  disabled?: boolean;
  profilesDisabled?: boolean;
  canPreview?: boolean;
  previewingVoice?: string | null;
  playingVoice?: string | null;
  onPreviewVoice?: (value: string) => void;
  compact?: boolean;
  /** Hide the separate "Default" pill when formatLabel already appends a default suffix. */
  hideDefaultTag?: boolean;
  /** Optional display formatter (e.g. append "· default" in compact mode to avoid duplicate plain text). */
  formatLabel?: (option: VoiceSelectorOption) => string;
}

export function VoiceSelector({
  options,
  value,
  onChange,
  ariaLabel = "Voice preset",
  disabled = false,
  profilesDisabled = false,
  canPreview = false,
  previewingVoice = null,
  playingVoice = null,
  onPreviewVoice,
  compact = false,
  hideDefaultTag = false,
  formatLabel,
}: VoiceSelectorProps) {
  const groupName = useId();
  const [query, setQuery] = useState("");
  const [regionFilter, setRegionFilter] = useState("all");

  const regions = useMemo(() => {
    const set = new Set<string>();
    for (const opt of options) {
      const r = opt.region?.trim();
      if (r) set.add(r);
    }
    return Array.from(set);
  }, [options]);

  const showToolbar = options.length > 3 || regions.length > 1;

  useEffect(() => {
    if (regionFilter !== "all" && !regions.includes(regionFilter)) {
      setRegionFilter("all");
    }
  }, [regionFilter, regions]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return options.filter((opt) => {
      if (regionFilter !== "all" && (opt.region?.trim() || "") !== regionFilter) {
        return false;
      }
      if (!q) return true;
      const haystack = `${opt.label} ${opt.region ?? ""} ${opt.isDefault ? "default" : ""}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [options, query, regionFilter]);

  return (
    <div className={`${styles.wrap} ${compact ? styles.compact : ""}`} data-testid="voice-selector">
      {showToolbar && (
        <div className={styles.toolbar}>
          {options.length > 3 && (
            <label className={styles.search}>
              <WebIcon name="search" size={13} />
              <input
                type="search"
                aria-label="Search voices"
                placeholder="Filter voices…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
          )}
          {regions.length > 1 && (
            <div className={styles.regions} role="group" aria-label="Filter voices by region">
              <button
                type="button"
                className={`${styles.regionBtn} ${regionFilter === "all" ? styles.regionBtnActive : ""}`}
                aria-pressed={regionFilter === "all"}
                onClick={() => setRegionFilter("all")}
              >
                All
              </button>
              {regions.map((region) => (
                <button
                  key={region}
                  type="button"
                  className={`${styles.regionBtn} ${regionFilter === region ? styles.regionBtnActive : ""}`}
                  aria-pressed={regionFilter === region}
                  onClick={() => setRegionFilter(region)}
                >
                  {region}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className={styles.empty}>
          <span>No voices match your filter.</span>
          <button
            type="button"
            className={styles.clearBtn}
            onClick={() => {
              setQuery("");
              setRegionFilter("all");
            }}
          >
            Clear filters
          </button>
        </div>
      ) : (
        <div className={styles.list} role="radiogroup" aria-label={ariaLabel} aria-disabled={disabled || undefined}>
          {filtered.map((opt, idx) => {
            const selected = opt.value === value;
            const itemDisabled = disabled || (profilesDisabled && opt.value !== "auto");
            const isLoading = previewingVoice === opt.value;
            const isPlaying = playingVoice === opt.value;
            const displayLabel = formatLabel ? formatLabel(opt) : opt.label;
            const radioId = `${groupName}-${idx}`;

            return (
              <div
                key={opt.value}
                className={`${styles.row} ${selected ? styles.rowSelected : ""} ${itemDisabled ? styles.rowDisabled : ""}`}
                data-voice-id={opt.value}
              >
                <label htmlFor={radioId} className={styles.rowLabel}>
                  <input
                    id={radioId}
                    type="radio"
                    name={groupName}
                    value={opt.value}
                    checked={selected}
                    disabled={itemDisabled}
                    className={styles.radioInput}
                    onChange={() => onChange(opt.value)}
                  />
                  <span className={styles.radioDot} aria-hidden="true" />
                  <span className={styles.rowCopy}>
                    <span className={styles.nameRow}>
                      <span className={styles.name}>{displayLabel}</span>
                      {opt.isDefault && !hideDefaultTag && <span className={styles.defaultTag}>Default</span>}
                      {opt.region && <span className={styles.regionTag}>{opt.region}</span>}
                    </span>
                  </span>
                </label>

                {onPreviewVoice && (
                  <button
                    type="button"
                    className={`${styles.previewBtn} ${isPlaying ? styles.previewBtnPlaying : ""}`}
                    disabled={itemDisabled || !canPreview || (Boolean(previewingVoice) && !isLoading)}
                    aria-label={
                      isLoading
                        ? `Preparing sample for ${opt.label}`
                        : isPlaying
                          ? `Stop sample for ${opt.label}`
                          : `Play sample for ${opt.label}`
                    }
                    aria-pressed={isPlaying}
                    title={isPlaying ? "Stop sample" : `Preview ${opt.label}`}
                    onClick={() => onPreviewVoice(opt.value)}
                  >
                    {isLoading ? (
                      <span className={styles.spinner} aria-hidden="true" />
                    ) : isPlaying ? (
                      <>
                        <span className={styles.eq} aria-hidden="true">
                          <i />
                          <i />
                          <i />
                        </span>
                        <span className={styles.previewLabel}>Stop</span>
                      </>
                    ) : (
                      <>
                        <WebIcon name="play" size={11} />
                        <span className={styles.previewLabel}>Sample</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
