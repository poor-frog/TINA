# `src/web/tet/`

Modern Oriental seasonal theme pack for **Tết Nguyên Đán Đinh Mùi 2027**, strictly scoped under `html[data-ui-theme="tet-2027"]` so the default Graphite Emerald / Porcelain Teal theme (`data-ui-theme="default"`) remains unchanged.

## Contents

- `TetIcons.tsx` — Lightweight bespoke inline SVG icons (`TetLanternIcon`, `TetApricotIcon`, `TetPeachIcon`, `TetCloudIcon`, `TetEnvelopeIcon`, `TetSealIcon`, `TetDongSonIcon`, `TetBrandLogo`, `TetLionIcon`) with per-instance gradient IDs (`useId()`).
- `TetDecorations.tsx` — Pure CSS/SVG festive layers (`TetHeaderLanterns`, `TetHeroDecor` featuring a 14-ray Trống Đồng Đông Sơn medallion + apricot/peach blossom branch + auspicious cloud, interactive `TetGreetingBadge`, sparse 18-petal `TetPetalsLayer`, and `TetQuickToggle`). All decorative layers use `pointer-events: none` and respect both the user's effects toggle (`data-tet-effects`) and `prefers-reduced-motion`.
- `tet-2027.css` — Three-layer semantic palette overrides for Giấy Dó Light (`#FAF7F2`, crimson `#B91C1C`, antique gold `#D97706`) and Sơn Mài Đêm Xuân Dark (`#160E0D`), Vietnamese-first typography (`Be Vietnam Pro` + `Newsreader`), left-sidebar theme switcher popover, and Settings → Themes showcase styles.
