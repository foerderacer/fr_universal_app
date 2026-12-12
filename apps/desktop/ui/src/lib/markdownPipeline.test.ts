import { describe, expect, it } from "vitest";
import {
  computeDocStats,
  computeOutlineBackspace,
  computeOutlineEnter,
  computeOutlineTab,
  extractFootnotes,
  extractHeadings,
  fromRoman,
  renderMarkdownPipeline,
  toggleCheckboxAtLine,
  toRoman,
} from "./markdownPipeline";

describe("markdownPipeline sanitization & rendering", () => {
  it("strips dangerous tags, event handlers, inline styles, srcset, and unsafe protocols", () => {
    const malicious = [
      '<script>alert("xss")</script>',
      '<img src="x" onerror="alert(1)" srcset="https://evil.example/a.png 2x">',
      '<iframe src="https://evil.example"></iframe>',
      '<div style="position:fixed;inset:0;z-index:99999">Overlay</div>',
      '<a href="javascript:alert(1)">Bad link</a>',
      '<img src="//evil.example/leak.png">',
      '<img src="/\\evil.example/leak.png">',
      "<button onclick='evil()'>Fake button</button>",
      '<input type="checkbox" checked>',
    ].join("\n\n");

    const res = renderMarkdownPipeline(malicious);
    expect(res.html).not.toContain("<script");
    expect(res.html).not.toContain("onerror");
    expect(res.html).not.toContain("<iframe");
    expect(res.html).not.toContain("position:fixed");
    expect(res.html).not.toContain("srcset");
    expect(res.html).not.toContain("javascript:");
    expect(res.html).not.toContain("evil.example");
    expect(res.html).not.toContain("<button");
    expect(res.html).not.toContain("<input");
  });

  it("renders KaTeX inline and block math while blocking LaTeX trust/XSS macros", () => {
    const md = [
      "Inline math $F = m \\cdot a$ and currency $5 to $10.",
      "",
      "$$",
      "\\int_0^\\infty e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}",
      "$$",
      "",
      "$\\href{javascript:alert(1)}{click}$",
    ].join("\n");

    const res = renderMarkdownPipeline(md);
    expect(res.html).toContain("katex");
    expect(res.html).toContain("fr-math-block");
    expect(res.html).toContain("$5 to $10");
    expect(res.html).not.toMatch(/<a\b/i);
    expect(res.html).not.toMatch(/\bhref\s*=/i);
  });

  it("extracts Mermaid blocks into side-table without injecting raw HTML", () => {
    const md = [
      "# Diagram",
      "",
      "```mermaid",
      "flowchart LR",
      "  A[Start] --> B[End]",
      "```",
    ].join("\n");

    const res = renderMarkdownPipeline(md);
    expect(res.mermaidBlocks).toHaveLength(1);
    expect(res.mermaidBlocks[0]?.source).toContain("flowchart LR");
    expect(res.mermaidBlocks[0]?.line).toBe(3);
    expect(res.html).toContain("fr-mermaid-block");
  });

  it("renders syntax-highlighted code blocks with copy button and GFM footnotes", () => {
    const md = [
      "Reference[^1].",
      "",
      "```ts",
      "const x: number = 42;",
      "```",
      "",
      "[^1]: Engineering note.",
    ].join("\n");

    const res = renderMarkdownPipeline(md);
    expect(res.codeBlocks).toHaveLength(1);
    expect(res.codeBlocks[0]?.lang).toBe("ts");
    expect(res.html).toContain("fr-code-copy");
    expect(res.html).toContain("hljs-keyword");
    expect(res.html).toContain("footnotes");

    const footnotes = extractFootnotes(md);
    expect(footnotes).toEqual([
      { id: "1", text: "Engineering note.", line: 7 },
    ]);
  });
});

describe("toggleCheckboxAtLine", () => {
  it("toggles unordered, ordered, and blockquoted checkboxes without altering other lines", () => {
    const md = [
      "# Tasks",
      "- [ ] First item",
      "- [x] Second item",
      "1. [ ] Ordered task",
      "> - [X] Quoted done",
      "Untouched line [ ]",
    ].join("\r\n");

    const t1 = toggleCheckboxAtLine(md, 2);
    expect(t1.split("\r\n")[1]).toBe("- [x] First item");
    expect(t1.split("\r\n")[2]).toBe("- [x] Second item");

    const t2 = toggleCheckboxAtLine(t1, 3);
    expect(t2.split("\r\n")[2]).toBe("- [ ] Second item");

    const t3 = toggleCheckboxAtLine(t2, 4);
    expect(t3.split("\r\n")[3]).toBe("1. [x] Ordered task");

    const t4 = toggleCheckboxAtLine(t3, 5);
    expect(t4.split("\r\n")[4]).toBe("> - [ ] Quoted done");

    // Non-task line stays untouched
    expect(toggleCheckboxAtLine(t4, 6)).toBe(t4);
  });
});

describe("extractHeadings & computeDocStats", () => {
  it("skips fenced code blocks and deduplicates slugs matching rendered IDs", () => {
    const md = [
      "# Overview",
      "",
      "```md",
      "# Fake Heading Inside Code",
      "```",
      "",
      "## Details",
      "## Details",
    ].join("\n");

    const headings = extractHeadings(md);
    expect(headings).toEqual([
      { level: 1, text: "Overview", slug: "overview", line: 1 },
      { level: 2, text: "Details", slug: "details", line: 7 },
      { level: 2, text: "Details", slug: "details-1", line: 8 },
    ]);

    const rendered = renderMarkdownPipeline(md);
    expect(rendered.headings).toEqual(headings);
    expect(rendered.html).toContain('id="overview"');
    expect(rendered.html).toContain('id="details"');
    expect(rendered.html).toContain('id="details-1"');

    const stats = computeDocStats(md);
    expect(stats.lines).toBe(8);
    expect(stats.words).toBeGreaterThan(5);
    expect(stats.readingMinutes).toBe(1);
  });
});

describe("outline numbering", () => {
  it("converts Roman numerals accurately", () => {
    expect(toRoman(4)).toBe("IV");
    expect(toRoman(14)).toBe("XIV");
    expect(fromRoman("XIV")).toBe(14);
    expect(fromRoman("IIII")).toBeNull();
  });

  it("handles Numeric mode Enter, Tab, Shift+Tab, and Backspace", () => {
    const enter = computeOutlineEnter("1.2. Torque check", 17, "numeric");
    expect(enter?.insert).toBe("\n1.3. ");

    const exit = computeOutlineEnter("1.3. ", 5, "numeric");
    expect(exit).toEqual({
      fromOffset: 0,
      toOffset: 5,
      insert: "",
      cursorOffset: 0,
    });

    const tab = computeOutlineTab("1. Section", "numeric", false);
    expect(tab?.insert).toBe("  1.1. ");

    const outdent = computeOutlineTab("  1.1. Sub", "numeric", true);
    expect(outdent?.insert).toBe("1. ");

    const bs = computeOutlineBackspace("1.1. ", 5, "numeric");
    expect(bs?.insert).toBe("");
  });

  it("handles Mixed and Roman mode hierarchies", () => {
    expect(computeOutlineTab("1. Top", "mixed", false)?.insert).toBe("  a. ");
    expect(computeOutlineTab("  a. Mid", "mixed", false)?.insert).toBe(
      "    I. ",
    );
    expect(computeOutlineEnter("  a. Alpha", 10, "mixed")?.insert).toBe(
      "\n  b. ",
    );
    expect(computeOutlineEnter("III. Third", 10, "roman")?.insert).toBe(
      "\nIV. ",
    );
    expect(computeOutlineTab("I. Top", "roman", false)?.insert).toBe("  A. ");
  });
});
