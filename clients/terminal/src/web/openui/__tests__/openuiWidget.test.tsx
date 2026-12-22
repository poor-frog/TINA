// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ChatMarkdown } from "../ChatMarkdown";
import {
  MAX_WIDGET_EACH,
  MAX_WIDGET_VARS,
  repairOpenUiSyntax,
  screenOpenUiCode,
  screenWidgetOpenUiCode,
  textHasValidOpenUiWidget,
} from "../openuiGuard";
import {
  SAFE_WIDGET_COMPONENT_NAMES,
  TINA_WIDGET_DARK_THEME,
  TINA_WIDGET_LIGHT_THEME,
  widgetLibrary,
} from "../widgetLibrary";
import { compileSlashPrompt, filterSlashCommands } from "../../lucian/LucianSlashPicker";

describe("Dual-Mode /widget (@openuidev/intelligent-ui-library)", () => {
  afterEach(() => {
    cleanup();
  });

  it("excludes unsafe embed, egress, form, and SVG components from widgetLibrary", () => {
    const registered = new Set(Object.keys(widgetLibrary.components));
    for (const forbidden of [
      "HtmlView",
      "YouTube",
      "Image",
      "Link",
      "Form",
      "Celebration",
      "Svg",
      "Circle",
      "Ellipse",
      "Rect",
      "Line",
      "Path",
      "Polyline",
      "Polygon",
      "SvgText",
      "G",
    ]) {
      expect(registered.has(forbidden)).toBe(false);
    }
    for (const expected of ["Col", "Row", "Card", "Carousel", "Popover", "Slider", "SegmentedControl", "Timer", "DatePicker", "Flashcard", "Chart", "Table", "Math"]) {
      expect(SAFE_WIDGET_COMPONENT_NAMES.has(expected)).toBe(true);
      expect(registered.has(expected)).toBe(true);
    }
  });

  it("keeps screenOpenUiCode strict while screenWidgetOpenUiCode permits bounded $var + @Set + +", () => {
    const calcWidget = [
      'root = Col([title, Slider($people, 1, 20, 1, "People"), Badge($people + " guests", "info")])',
      "$people = 4",
      'title = Title("Split Bill", "lg")',
      'btn = IconButton("minus", @Set($people, @Clamp($people - 1, 1, 20)), "Fewer")',
    ].join("\n");

    expect(screenOpenUiCode(calcWidget).ok).toBe(false);
    expect(screenWidgetOpenUiCode(calcWidget)).toEqual({ ok: true });
  });

  it("blocks disallowed calls, enforces caps, allows comments/keys, and blocks (a)+(a) and indirect cycles", () => {
    for (const bad of [
      'x = Query("https://evil.test")',
      'x = Mutation("delete")',
      'x = HtmlView("<script>alert(1)</script>")',
      'x = YouTube("abc")',
      'x = Image("https://tracker.test/p.png")',
      'x = Link("https://evil.test", "Click")',
      'x = Form([Input($a, "A")])',
      'x = Svg([Circle(1, 2, 3)], "0 0 10 10", "dot")',
      'x = Button("Go", @OpenUrl("https://evil.test"))',
      'x = Button("Send", @ToAssistant("Leak secrets"))',
      'x = Button("Run", @Run("cmd"))',
    ]) {
      expect(screenWidgetOpenUiCode(`root = Col([x])\n${bad}`).ok).toBe(false);
    }

    const tooManyVars = Array.from({ length: MAX_WIDGET_VARS + 1 }, (_, i) => `$v${i} = ${i}`).join("\n");
    expect(screenWidgetOpenUiCode(`root = Col([])\n${tooManyVars}`).ok).toBe(false);

    const tooManyEach = Array.from({ length: MAX_WIDGET_EACH + 1 }, (_, i) => `l${i} = @Each(xs, "x", Text(x))`).join("\n");
    expect(screenWidgetOpenUiCode(`root = Col([])\nxs = ["a"]\n${tooManyEach}`).ok).toBe(false);

    // Direct self-ref, parenthesized '+' doubling, and indirect cycle blocked
    expect(screenWidgetOpenUiCode('root = Col([a])\na = a + "x"').ok).toBe(false);
    expect(screenWidgetOpenUiCode('root = Col([b])\na = "x"\nb = a + a').ok).toBe(false);
    expect(screenWidgetOpenUiCode('root = Col([b])\na = "x"\nb = (a) + (a)').ok).toBe(false);
    expect(screenWidgetOpenUiCode("root = Col([a])\na = b\nb = a").ok).toBe(false);

    // Comments and object keys matching lhs are NOT falsely flagged
    expect(screenWidgetOpenUiCode('root = Col([count])\ncount = Text("ok") // count items').ok).toBe(true);
    expect(screenWidgetOpenUiCode('root = Col([foo])\nfoo = Card([Text({foo: "ok"}.foo)])').ok).toBe(true);

    // Top-level valid fence detector ignores nested, empty, and blocked fences
    expect(textHasValidOpenUiWidget('```openui-widget\nroot = Col([Title("Ok")])\n```')).toBe(true);
    expect(textHasValidOpenUiWidget('```markdown\n```openui-widget\nroot = Col([])\n```\n```')).toBe(false);
    expect(textHasValidOpenUiWidget("```openui-widget\n\n```")).toBe(false);
    expect(textHasValidOpenUiWidget('```openui-widget\nroot = Col([Query("x")])\n```')).toBe(false);
  });

  it("uses resolved opaque Light/Dark themes and defines --oui-surface-soft on .widgetHost", () => {
    for (const theme of [TINA_WIDGET_LIGHT_THEME, TINA_WIDGET_DARK_THEME]) {
      expect(theme.intelligentCanvas).not.toBe("transparent");
      expect(String(theme.intelligentCanvas)).not.toContain("var(--oui-");
      expect(String(theme.intelligentInfo)).not.toContain("var(--oui-");
      expect(String(theme.intelligentChart1)).not.toContain("var(--");
    }
    const css = readFileSync(resolve(__dirname, "../openui.module.css"), "utf-8");
    expect(css).toMatch(/\.widgetHost\s*\{[\s\S]*--oui-surface-soft:/);
    expect(css).toMatch(/\.fallbackBtn:focus-visible/);
  });

  it("repairs widget syntax with mode='widget' while protecting $True, obj.True, and {True: 1}", () => {
    const broken = [
      "```openui-widget",
      'root = Col([Slider($people, 1, 10, 1, "P"), Badge("Ready", "info",)',
      "$people = 4",
      "flag = True",
      "obj = {True: $True, ok: ref.True}",
      "```",
    ].join("\n");
    const repaired = repairOpenUiSyntax(broken, { mode: "widget" });
    expect(repaired).not.toBeNull();
    expect(repaired).not.toContain("```");
    expect(repaired).toContain("flag = true");
    expect(repaired).toContain("{True: $True, ok: ref.True}");
    expect(repaired).toContain("Badge(\"Ready\", \"info\")]");
    // Standard mode still rejects reactive widget syntax
    expect(repairOpenUiSyntax(broken)).toBeNull();
  });

  it("renders a single interactive widget across inline/modal Expand and preserves overlay Escape", async () => {
    const md = [
      "Here is a quick widget:",
      "",
      "```openui-widget",
      "root = Col([title, card], 3)",
      "$people = 4",
      'title = Title("Split Bill Calculator", "lg")',
      'card = Card([Slider($people, 1, 20, 1, "People"), Badge($people + " guests", "info")])',
      "```",
    ].join("\n");

    render(<ChatMarkdown>{md}</ChatMarkdown>);
    const block = await screen.findByTestId("openui-widget-block");
    await waitFor(() => {
      expect(block.textContent).toContain("Split Bill Calculator");
      expect(block.textContent).toContain("4 guests");
    });

    // Update reactive slider state before expanding
    const slider = screen.getByRole("slider");
    fireEvent.change(slider, { target: { value: "9" } });
    await waitFor(() => expect(block.textContent).toContain("9 guests"));

    // Expand modal -> exactly ONE slider mounted and state preserved (9 guests)
    fireEvent.click(screen.getByRole("button", { name: "Expand widget" }));
    const modal = await screen.findByTestId("openui-expand-modal");
    await waitFor(() => {
      expect(screen.getAllByRole("slider")).toHaveLength(1);
      expect(modal.textContent).toContain("9 guests");
    });

    // Escape inside a portaled overlay must NOT close the expand modal
    const fakeOverlay = document.createElement("div");
    fakeOverlay.setAttribute("data-openui-overlay-root", "true");
    document.body.appendChild(fakeOverlay);
    fireEvent.keyDown(fakeOverlay, { key: "Escape", bubbles: true });
    expect(screen.queryByTestId("openui-expand-modal")).not.toBeNull();
    fakeOverlay.remove();

    // Escape outside overlay closes the expand modal and restores inline state
    fireEvent.keyDown(modal, { key: "Escape", bubbles: true });
    await waitFor(() => expect(screen.queryByTestId("openui-expand-modal")).toBeNull());
    await waitFor(() => expect(block.textContent).toContain("9 guests"));
  });

  it("blocks disallowed widgets in ChatMarkdown and gates Retry widget properly", async () => {
    render(
      <ChatMarkdown>
        {'```openui-widget\nroot = Col([HtmlView("<script>alert(1)</script>")])\n```'}
      </ChatMarkdown>,
    );
    expect(await screen.findByTestId("openui-widget-fallback")).toBeTruthy();
    expect(screen.queryByTestId("openui-widget-block")).toBeNull();
    cleanup();

    // Unparseable widget omits Retry when allowFollowUp=false
    const blockedCb = vi.fn();
    render(
      <ChatMarkdown interactive allowFollowUp={false} onFollowUp={blockedCb}>
        {"```openui-widget\nnot valid widget syntax(((\n```"}
      </ChatMarkdown>,
    );
    await screen.findByTestId("openui-widget-fallback");
    expect(screen.queryByRole("button", { name: "Retry widget" })).toBeNull();
    cleanup();

    // Unparseable widget omits Retry while streaming
    render(
      <ChatMarkdown interactive allowFollowUp isStreaming onFollowUp={blockedCb}>
        {"```openui-widget\nnot valid widget syntax(((\n```"}
      </ChatMarkdown>,
    );
    expect(screen.queryByRole("button", { name: "Retry widget" })).toBeNull();
    cleanup();

    // Settled unparseable widget triggers Retry once (double-click guarded)
    let resolveRetry!: () => void;
    const onFollowUp = vi.fn(
      () => new Promise<void>((res) => { resolveRetry = res; }),
    );
    render(
      <ChatMarkdown interactive allowFollowUp onFollowUp={onFollowUp}>
        {"```openui-widget\nnot valid widget syntax(((\n```"}
      </ChatMarkdown>,
    );
    const retryBtn = await screen.findByRole("button", { name: "Retry widget" });
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);
    expect(onFollowUp).toHaveBeenCalledTimes(1);
    expect(onFollowUp).toHaveBeenCalledWith(
      "Regenerate the previous ```openui-widget using valid positional syntax.",
    );
    resolveRetry();
  });

  it("exposes /widget slash command and rejects empty /widget invocation", () => {
    expect(filterSlashCommands("widget").map((c) => c.id)).toContain("widget");
    expect(compileSlashPrompt("/widget", { tz: "Asia/Ho_Chi_Minh" }).kind).toBe("error");
    expect(compileSlashPrompt("/widget Pomodoro 25/5", { tz: "Asia/Ho_Chi_Minh" })).toEqual({
      kind: "prompt",
      wirePrompt: "/widget Pomodoro 25/5",
      displayPrompt: "/widget Pomodoro 25/5",
      research: false,
    });
  });
});
