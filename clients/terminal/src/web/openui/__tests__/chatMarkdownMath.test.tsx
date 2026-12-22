import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Markdown } from "../../../ui-kit/Markdown";
import { ChatMarkdown } from "../ChatMarkdown";

afterEach(() => {
  cleanup();
});

describe("ChatMarkdown LaTeX (KaTeX)", () => {
  it("renders inline ($...$, \\(...\\)) and display ($$...$$, \\[...\\]) math in ChatMarkdown", () => {
    const sample = [
      "Einstein wrote $E = mc^2$ and also \\(\\alpha + \\beta\\).",
      "",
      "$$",
      "\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}",
      "$$",
      "",
      "\\[x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}\\]",
      "",
      "| Formula | Value |",
      "| --- | --- |",
      "| Area | $\\pi r^2$ |",
    ].join("\n");

    const { container } = render(<ChatMarkdown>{sample}</ChatMarkdown>);
    expect(screen.getAllByTestId("math-inline")).toHaveLength(3);
    expect(screen.getAllByTestId("math-block")).toHaveLength(2);
    expect(container.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(5);
  });

  it("avoids false positives on currency, code spans, and unclosed streaming blocks", () => {
    const sample = [
      "Price is $5 and $10 today; inline code `$E = mc^2$` stays literal.",
      "",
      "$$",
      "\\frac{1}{2}",
    ].join("\n");

    const { container } = render(<ChatMarkdown isStreaming>{sample}</ChatMarkdown>);
    expect(screen.queryByTestId("math-inline")).toBeNull();
    expect(screen.queryByTestId("math-block")).toBeNull();
    expect(container.textContent).toContain("$5 and $10");
    expect(container.textContent).toContain("$E = mc^2$");
  });

  it("keeps plain ui-kit Markdown isolated when enableMath is omitted", () => {
    render(<Markdown>{"Inline $E = mc^2$ stays plain text."}</Markdown>);
    expect(screen.queryByTestId("math-inline")).toBeNull();
    expect(screen.getByText(/\$E = mc\^2\$/)).toBeTruthy();
  });

  it("blocks untrusted KaTeX commands like \\href{javascript:...}", () => {
    const { container } = render(
      <ChatMarkdown>{"$\\href{javascript:alert(1)}{click}$"}</ChatMarkdown>,
    );
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
  });
});
