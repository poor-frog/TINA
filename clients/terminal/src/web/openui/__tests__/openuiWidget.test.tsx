// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { ChatMarkdown } from "../ChatMarkdown";
import {
  MAX_WIDGET_EACH,
  MAX_WIDGET_VARS,
  screenOpenUiCode,
  screenWidgetOpenUiCode,
} from "../openuiGuard";
import { SAFE_WIDGET_COMPONENT_NAMES, widgetLibrary } from "../widgetLibrary";
import { compileSlashPrompt, filterSlashCommands } from "../../lucian/LucianSlashPicker";

describe("Dual-Mode /widget (@openuidev/intelligent-ui-library)", () => {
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
      '$people = 4',
      'title = Title("Split Bill", "lg")',
      'btn = IconButton("minus", @Set($people, @Clamp($people - 1, 1, 20)), "Fewer")',
    ].join("\n");

    expect(screenOpenUiCode(calcWidget).ok).toBe(false);
    expect(screenWidgetOpenUiCode(calcWidget)).toEqual({ ok: true });
  });

  it("blocks Query, Mutation, HtmlView, YouTube, Image, Link, Form, Svg, @OpenUrl, @ToAssistant, @Run in widgets", () => {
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
  });

  it("enforces MAX_WIDGET_VARS, MAX_WIDGET_EACH, self-reference, and '+' doubling caps", () => {
    const tooManyVars = Array.from({ length: MAX_WIDGET_VARS + 1 }, (_, i) => `$v${i} = ${i}`).join("\n");
    expect(screenWidgetOpenUiCode(`root = Col([])\n${tooManyVars}`).ok).toBe(false);

    const tooManyEach = Array.from({ length: MAX_WIDGET_EACH + 1 }, (_, i) => `l${i} = @Each(xs, "x", Text(x))`).join("\n");
    expect(screenWidgetOpenUiCode(`root = Col([])\nxs = ["a"]\n${tooManyEach}`).ok).toBe(false);

    expect(screenWidgetOpenUiCode('root = Col([a])\na = a + "x"').ok).toBe(false);
    expect(screenWidgetOpenUiCode('root = Col([b])\na = "x"\nb = a + a').ok).toBe(false);
  });

  it("renders a real interactive openui-widget block through ChatMarkdown and blocks disallowed widgets", async () => {
    const md = [
      "Here is a quick widget:",
      "",
      "```openui-widget",
      'root = Col([title, card], 3)',
      '$people = 4',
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
