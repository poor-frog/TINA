import { describe, expect, it } from "vitest";

import { canSaveModelPrefs, normalizeLegacyModelPrefs } from "../settingsApi";

describe("settingsApi model prefs helpers", () => {
  it("allows saving all active model modes without legacy Antigravity Terms gating", () => {
    expect(canSaveModelPrefs({ mode: "subscription" })).toBe(true);
    expect(canSaveModelPrefs({ mode: "gemini" })).toBe(true);
  });

  it("normalizes legacy saved antigravity prefs onto gemini while preserving default-meeting isolation", () => {
    const migrated = normalizeLegacyModelPrefs({
      mode: "antigravity",
      api_key: "********abcd",
      model: "gemini-3.8-flash",
      antigravity_terms_acknowledged: "true",
    });
    expect(migrated.migratedFromAntigravity).toBe(true);
    expect(migrated.values).toEqual({
      mode: "gemini",
      api_key: "********abcd",
      model: "gemini-3.8-flash",
      meeting_use_default: "true",
    });

    const regular = normalizeLegacyModelPrefs({ mode: "groq", api_key: "********1234" });
    expect(regular.migratedFromAntigravity).toBe(false);
    expect(regular.values).toEqual({ mode: "groq", api_key: "********1234" });
  });
});
