// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { applyTetEffectsEnabled, applyTheme, applyUiTheme } from "../../app/theme";
import {
  TetGreetingBadge,
  TetHeaderLanterns,
  TetHeroDecor,
  TetPetalsLayer,
  TetQuickToggle,
} from "../tet/TetDecorations";
import { SidebarThemeSwitcher } from "../SidebarThemeSwitcher";
import { TinaPetAvatar } from "../../ui-kit/TinaPetAvatar";
import { ThemesPanel } from "../ThemesPanel";
import { SettingsView } from "../SettingsView";

describe("Tết Nguyên Đán Đinh Mùi 2027 UI Theme, Con Lân Mascot & Sidebar Switcher", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.setAttribute("data-theme", "dark");
    document.documentElement.setAttribute("data-ui-theme", "default");
    document.documentElement.setAttribute("data-tet-effects", "on");
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("renders zero Tết decorations and keeps Teeny mascot when Default theme is active", () => {
    const { container } = render(
      <>
        <TetHeaderLanterns />
        <TetHeroDecor />
        <TetGreetingBadge />
        <TetPetalsLayer />
        <TinaPetAvatar />
        <TetQuickToggle />
      </>,
    );
    expect(container.querySelector(".tet-header-lanterns")).toBeNull();
    expect(container.querySelector(".tet-hero-decor")).toBeNull();
    expect(container.querySelector(".tet-greeting-badge")).toBeNull();
    expect(container.querySelector(".tet-petals-layer")).toBeNull();
    expect(screen.getByTestId("tina-pet-avatar").getAttribute("data-mascot")).toBe("teeny");
    expect(screen.getByRole("button", { name: /Bật giao diện Tết/i }).getAttribute("aria-pressed")).toBe("false");
  });

  it("toggles Tết on/off, renders Đông Sơn drum + Lunar New Year badge + Con Lân mascot, and restores dark mode", () => {
    const { container } = render(
      <>
        <TetHeaderLanterns />
        <TetHeroDecor />
        <TetGreetingBadge lang="vi" />
        <TetPetalsLayer />
        <TinaPetAvatar />
        <TetQuickToggle />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Bật giao diện Tết/i }));

    expect(document.documentElement.getAttribute("data-ui-theme")).toBe("tet-2027");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(container.querySelector(".tet-header-lanterns")).not.toBeNull();
    expect(container.querySelector(".tet-dong-son-drum")).not.toBeNull();
    expect(container.querySelector(".tet-hero-branch")).not.toBeNull();
    expect(screen.getByText(/Chúc Mừng Năm Mới 2027 · Đinh Mùi/i)).toBeTruthy();
    expect(screen.getByText(/Happy Lunar New Year/i)).toBeTruthy();
    expect(container.querySelectorAll(".tet-petal").length).toBe(18);
    expect(container.querySelectorAll(".tet-golden-mote").length).toBe(6);
    expect(screen.getByTestId("tina-pet-avatar").getAttribute("data-mascot")).toBe("tet-lion");

    // Returning to Default restores dark mode and Teeny mascot
    fireEvent.click(screen.getByRole("button", { name: /Tắt giao diện Tết/i }));
    expect(document.documentElement.getAttribute("data-ui-theme")).toBe("default");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(container.querySelector(".tet-petals-layer")).toBeNull();
    expect(screen.getByTestId("tina-pet-avatar").getAttribute("data-mascot")).toBe("teeny");
  });

  it("switches themes from the Left Sidebar Theme Switcher popover and navigates to Settings -> Themes", () => {
    const onOpenSettings = vi.fn();
    render(<SidebarThemeSwitcher onOpenThemeSettings={onOpenSettings} />);

    const trigger = screen.getByRole("button", { name: /Themes \(Default\)/i });
    fireEvent.click(trigger);

    const tetItem = screen.getByRole("menuitemradio", { name: /Tết/i });
    fireEvent.click(tetItem);

    expect(document.documentElement.getAttribute("data-ui-theme")).toBe("tet-2027");

    // Reopen popover while Tết is active to test inline effects toggle & Settings shortcut
    fireEvent.click(screen.getByRole("button", { name: /Themes \(Tết\)/i }));
    const effectsToggle = screen.getByRole("switch", { name: /Bật tắt hiệu ứng hoa rơi/i });
    fireEvent.click(effectsToggle);
    expect(document.documentElement.getAttribute("data-tet-effects")).toBe("off");

    fireEvent.click(screen.getByRole("menuitem", { name: /Tùy chỉnh trong Settings/i }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("lets users disable falling petals, drum rotation, and lantern sway via ThemesPanel", () => {
    applyTheme("dark");
    applyUiTheme("tet-2027");
    applyTetEffectsEnabled(true);

    const { container } = render(
      <>
        <TetHeaderLanterns />
        <TetHeroDecor />
        <TetPetalsLayer />
        <ThemesPanel />
      </>,
    );

    expect(container.querySelectorAll(".tet-petal").length).toBe(18);
    expect(container.querySelector(".tet-header-lanterns")?.classList.contains("is-static")).toBe(false);
    expect(container.querySelector(".tet-hero-decor")?.classList.contains("is-static")).toBe(false);

    fireEvent.click(screen.getByRole("switch", { name: /Hiệu ứng hoa rơi và lồng đèn Tết/i }));

    expect(document.documentElement.getAttribute("data-tet-effects")).toBe("off");
    expect(container.querySelector(".tet-petals-layer")).toBeNull();
    expect(container.querySelector(".tet-header-lanterns")?.classList.contains("is-static")).toBe(true);
    expect(container.querySelector(".tet-hero-decor")?.classList.contains("is-static")).toBe(true);
  });

  it("exposes Default and Tết inside SettingsView -> Themes while preserving Appearance", async () => {
    window.history.replaceState({}, "", "/?nav=settings&settingsWorkspace=personal&settingsSection=themes");
    render(<SettingsView />);

    expect(await screen.findByRole("heading", { name: "Themes", level: 1 })).toBeTruthy();
    const tetOption = screen.getByRole("radio", { name: /Tết/i });
    const defaultOption = screen.getByRole("radio", { name: /Default/i });
    expect(defaultOption.getAttribute("aria-checked")).toBe("true");
    expect(tetOption.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(tetOption);
    expect(tetOption.getAttribute("aria-checked")).toBe("true");
    expect(document.documentElement.getAttribute("data-ui-theme")).toBe("tet-2027");
  });
});
