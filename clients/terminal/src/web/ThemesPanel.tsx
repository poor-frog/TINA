"use client";
/** ThemesPanel — Switch between Default UI and festive Modern Oriental themes ("Tết" 2027),
 *  with live visual previews, day/night pairing, Con Lân mascot preview, and motion controls. */
import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { applyTheme, UI_THEMES, useTetEffects, useTheme, useUiTheme, type UiThemeId } from "../app/theme";
import { WebIcon } from "./Icons";
import { LucianDayNightSwitch } from "./lucian/LucianDayNightSwitch";
import { TinaPetAvatar } from "../ui-kit/TinaPetAvatar";
import {
  TetApricotIcon,
  TetCloudIcon,
  TetDongSonIcon,
  TetEnvelopeIcon,
  TetLanternIcon,
  TetLionIcon,
  TetPeachIcon,
  TetSealIcon,
} from "./tet/TetIcons";

export function ThemesPanel() {
  const [uiTheme, setUiTheme] = useUiTheme();
  const [colorMode] = useTheme();
  const [effectsEnabled, setEffectsEnabled] = useTetEffects();
  const radioRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const handleRadioKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (!["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
    const nextEntry = UI_THEMES[(idx + delta + UI_THEMES.length) % UI_THEMES.length]!;
    setUiTheme(nextEntry.id);
    radioRefs.current[nextEntry.id]?.focus();
  };

  return (
    <div className="tina-web-settings-stack">
      <section className="tina-web-settings-card" aria-labelledby="tina-themes-heading">
        <div className="tina-web-settings-card-head tina-web-theme-head">
          <div>
            <h3 id="tina-themes-heading">UI Themes</h3>
            <p>
              Chọn nhanh giữa <strong>Default</strong> và chủ đề <strong>Tết</strong> (Đinh Mùi 2027 · Modern Oriental). Bạn cũng có thể đổi ngay ở thanh bên trái.
            </p>
          </div>
        </div>

        <div className="tina-themes-grid" role="radiogroup" aria-label="UI Theme">
          {UI_THEMES.map((item, idx) => {
            const selected = uiTheme === item.id;
            const isTet = item.id === "tet-2027";
            return (
              <button
                key={item.id}
                ref={(node) => {
                  radioRefs.current[item.id] = node;
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                className={`tina-theme-card${isTet ? " tina-theme-card--tet" : ""}${selected ? " is-selected" : ""}`}
                onClick={() => setUiTheme(item.id)}
                onKeyDown={(e) => handleRadioKeyDown(e, idx)}
              >
                <div className={`tina-theme-mockup tina-theme-mockup--${isTet ? "tet" : "default"}`} aria-hidden="true">
                  <div className="tina-theme-mockup-head">
                    <span className="tina-theme-mockup-dots">
                      <i style={{ background: isTet ? "#B91C1C" : "#43D279" }} />
                      <i style={{ background: isTet ? "#D97706" : "#91D7BE" }} />
                      <i style={{ background: isTet ? "#E6DAC8" : "#475569" }} />
                    </span>
                    <span className="tina-theme-mockup-pill">
                      {isTet ? "Lunar New Year · 2027" : "Graphite Emerald"}
                    </span>
                  </div>
                  <div className="tina-theme-mockup-body">
                    <div className="tina-theme-mockup-lines">
                      <span className="tina-theme-mockup-line" style={{ width: "78%" }} />
                      <span className="tina-theme-mockup-line" style={{ width: "54%" }} />
                    </div>
                    <span className="tina-theme-mockup-cta">
                      {isTet ? <TetLanternIcon size={12} /> : <WebIcon name="sparkleSmall" size={11} />}
                      <span>{isTet ? "Khai Xuân" : "Capture"}</span>
                    </span>
                  </div>
                </div>

                <div className="tina-theme-card-meta">
                  <div className="tina-theme-card-title">
                    <strong>
                      {isTet ? <TetSealIcon size={18} /> : <WebIcon name="layers" size={16} />}
                      <span>{item.name}</span>
                    </strong>
                    <span className="tina-theme-active-chip">
                      {selected ? "Đang dùng" : item.badge}
                    </span>
                  </div>
                  <p className="tina-theme-card-desc">{item.description}</p>
                  <div className="tina-theme-swatches" aria-label={`Palette for ${item.name}`}>
                    {item.swatches.map((hex) => (
                      <span
                        key={hex}
                        className="tina-theme-swatch"
                        style={{ backgroundColor: hex }}
                        title={hex}
                      />
                    ))}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      <section className="tina-web-settings-card" aria-labelledby="tina-themes-tuning-heading">
        <div className="tina-web-settings-card-head">
          <div>
            <h3 id="tina-themes-tuning-heading">Tùy chỉnh không khí &amp; linh vật</h3>
            <p>
              Khi bật theme <strong>Tết</strong>, trợ lý Ask Tina cũng hóa thân thành bé Lân múa Tết (bấm thử vào bé Lân bên dưới!).
            </p>
          </div>
          <div className="tina-themes-mascot-stage" title="Bấm để vuốt ve linh vật TINA">
            <TinaPetAvatar size={36} state="idle" animated interactive />
          </div>
        </div>

        <div className="tina-themes-row">
          <div>
            <h4>
              Chế độ nền ({uiTheme === "tet-2027"
                ? colorMode === "light" ? "Giấy Dó Sáng" : "Sơn Mài Đêm Xuân"
                : colorMode === "light" ? "Paper Light" : "Obsidian Dark"})
            </h4>
            <p>
              {uiTheme === "tet-2027"
                ? "Mặc định Tết dùng nền giấy dó ấm #FAF7F2; bạn có thể chuyển sang Sơn Mài tối bất cứ lúc nào."
                : "Chuyển nhanh giữa Obsidian Dark và Paper Light."}
            </p>
          </div>
          <LucianDayNightSwitch
            checked={colorMode === "dark"}
            ariaLabel="Dark mode"
            onChange={(nextIsDark) => applyTheme(nextIsDark ? "dark" : "light")}
          />
        </div>

        <div className="tina-themes-row">
          <div>
            <h4>Hiệu ứng Tết (Hoa mai/đào rơi, Trống đồng xoay &amp; Lồng đèn đung đưa)</h4>
            <p>
              Thuần CSS/SVG siêu nhẹ, không che chữ và luôn tôn trọng chế độ giảm chuyển động của hệ điều hành.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={effectsEnabled}
            aria-label="Hiệu ứng hoa rơi và lồng đèn Tết"
            className="tina-themes-switch"
            onClick={() => setEffectsEnabled(!effectsEnabled)}
          />
        </div>

        <div className="tina-themes-icons-strip" aria-label="Bộ biểu tượng Tết Đinh Mùi 2027">
          <span className="tina-themes-icon-chip">
            <TetLionIcon size={15} />
            <span>Bé Lân Múa Tết</span>
          </span>
          <span className="tina-themes-icon-chip">
            <TetDongSonIcon size={16} />
            <span>Trống Đồng Đông Sơn</span>
          </span>
          <span className="tina-themes-icon-chip">
            <TetLanternIcon size={15} />
            <span>Đèn lồng đỏ son</span>
          </span>
          <span className="tina-themes-icon-chip">
            <TetApricotIcon size={15} />
            <span>Hoa mai vàng</span>
          </span>
          <span className="tina-themes-icon-chip">
            <TetPeachIcon size={15} />
            <span>Hoa đào phai</span>
          </span>
          <span className="tina-themes-icon-chip">
            <TetCloudIcon size={17} style={{ color: "#B45309" }} />
            <span>Vân mây cát tường</span>
          </span>
          <span className="tina-themes-icon-chip">
            <TetEnvelopeIcon size={15} />
            <span>Lì xì đầu xuân</span>
          </span>
          <span className="tina-themes-icon-chip">
            <TetSealIcon size={15} />
            <span>Ấn triện Đinh Mùi 2027</span>
          </span>
        </div>
      </section>
    </div>
  );
}
