import { describe, expect, it } from "vitest";
import {
  computeDocStats,
  computeOutlineBackspace,
  computeOutlineEnter,
  computeOutlineTab,
  createMermaidSafeConfig,
  extractFootnotes,
  extractHeadings,
  fromRoman,
  renderMarkdownPipeline,
  sanitizeMermaidSvg,
  toggleCheckboxAtLine,
  toggleCheckboxAtOffset,
  toRoman,
  validateMermaidSource,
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

  it("strips raw HTML Tailwind/app classes, forged data-source-line, and colliding footnote IDs even with footnote classes", () => {
    const crafted = [
      '<div class="fixed inset-0 z-50 bg-black" data-source-line="999" id="fn1">Spoof</div>',
      '<li class="footnote-item" id="fn1">Class Spoof</li>',
      '<sup class="footnote-ref"><a id="fnref1" href="#fn1">SpoofRef</a></sup>',
      "",
      "Footnote ref[^1].",
      "",
      "[^1]: Real footnote.",
    ].join("\n");

    const res = renderMarkdownPipeline(crafted);
    const doc = new DOMParser().parseFromString(res.html, "text/html");
    const spoofDiv = Array.from(doc.querySelectorAll("div")).find(
      (d) => d.textContent === "Spoof",
    );
    expect(spoofDiv).toBeTruthy();
    expect(spoofDiv?.getAttribute("class")).toBeNull();
    expect(spoofDiv?.getAttribute("data-source-line")).toBeNull();
    expect(spoofDiv?.getAttribute("id")).toBeNull();

    // Real footnote anchor & ref remain strictly unique and belong to the real footnote
    const fnTargets = doc.querySelectorAll('[id="fn1"]');
    expect(fnTargets).toHaveLength(1);
    expect(fnTargets[0]?.textContent).toContain("Real footnote.");

    const fnRefs = doc.querySelectorAll('[id="fnref1"]');
    expect(fnRefs).toHaveLength(1);
    expect(fnRefs[0]?.textContent).not.toContain("SpoofRef");
  });

  it("validates Mermaid source before render and sanitizes root SVG, descendant URLs, and escaping CSS selectors", () => {
    expect(validateMermaidSource("flowchart LR\n  A --> B")).toBeNull();
    expect(
      validateMermaidSource('flowchart LR\n  A@{ img: "http://127.0.0.1:9000/hit.png" }'),
    ).not.toBeNull();
    expect(
      validateMermaidSource('flowchart LR\n  A@{ shape: image, label: "x" }'),
    ).not.toBeNull();
    expect(
      validateMermaidSource("%%{init: {'themeCSS': 'body{display:none}'}}%%\nflowchart LR\n  A-->B"),
    ).not.toBeNull();
    expect(
      validateMermaidSource("---\nconfig:\n  themeCSS: body{display:none}\n---\nflowchart LR\n  A-->B"),
    ).not.toBeNull();
    expect(
      validateMermaidSource('flowchart LR\n  A-->B\n  click A "http://127.0.0.1:8080/leak"'),
    ).not.toBeNull();
    expect(
      validateMermaidSource("flowchart LR\n  A-->B\n  style A fill:url(http://127.0.0.1/x)"),
    ).not.toBeNull();

    const unsafeSvg = [
      '<svg id="fr-mmd-7" xmlns="http://www.w3.org/2000/svg" style="position:fixed;background:image-set(\'http://127.0.0.1/root\');background-image:url(http://127.0.0.1/root);max-width:100%" href="http://127.0.0.1/root-href" fill="url(http://127.0.0.1/root-fill)">',
      "<style>",
      "  body { display: none; }",
      "  #fr-mmd-7 ~ * { display: none; }",
      "  #fr-mmd-7 + div { opacity: 0; }",
      '  #fr-mmd-7[x="]"] + div { opacity: 0; }',
      '  #fr-mmd-7[a="("] ~ * { display: none; }',
      "  #fr-mmd-7\\2b div { opacity: 0; }",
      "  #fr-mmd-7:has(~ div) { opacity: 0; }",
      '  #fr-mmd-7 .node rect { fill: #5562cc; background: image-set("http://127.0.0.1/img"); cursor: url("http://127.0.0.1/cur"), auto; border-image: url("http://127.0.0.1/b"); position: fixed; }',
      "  #fr-mmd-7 .unterminated { fill: url(/leak-relative; stroke: url(#unfinished; }",
      "  #fr-mmd-7 .edge { marker-end: url(#fr-mmd-7_arrow); cursor: pointer; }",
      "</style>",
      '<image href="http://127.0.0.1:9999/secret.png" width="10" height="10"/>',
      '<foreignObject><div>XSS</div></foreignObject>',
      '<a href="http://127.0.0.1:8080/local"><rect width="10" height="10" fill="url(http://127.0.0.1/f)"/></a>',
      '<a href="https://example.com/docs"><path d="M0 0" marker-end="url(#fr-mmd-7_arrow)"/></a>',
      "</svg>",
    ].join("");

    const safeSvg = sanitizeMermaidSvg(unsafeSvg, "fr-mmd-7");
    expect(safeSvg).not.toContain("<image");
    expect(safeSvg).not.toContain("<foreignObject");
    expect(safeSvg).not.toContain("127.0.0.1");
    expect(safeSvg).not.toContain("body");
    expect(safeSvg).not.toContain("~ *");
    expect(safeSvg).not.toContain("+ div");
    expect(safeSvg).not.toContain("\\2b");
    expect(safeSvg).not.toContain(":has(");
    expect(safeSvg).not.toContain("image-set");
    expect(safeSvg).not.toContain("border-image");
    expect(safeSvg).not.toContain("leak-relative");
    expect(safeSvg).not.toContain("unfinished");
    expect(safeSvg).not.toContain("position:fixed");
    expect(safeSvg).not.toContain("background-image");
    // Root safe style, svg-anchored scoped node styles, keyword cursor, local marker fragment, and safe external link survive
    expect(safeSvg).toContain("max-width:100%");
    expect(safeSvg).toContain("svg#fr-mmd-7 .node rect");
    expect(safeSvg).toContain("cursor:pointer");
    expect(safeSvg).toContain("url(#fr-mmd-7_arrow)");
    expect(safeSvg).toContain('href="https://example.com/docs"');
  });

  it("renders native SVG labels for flowchart and classDiagram without foreignObject loss", async () => {
    // Stub SVG measurement APIs missing in jsdom so Mermaid's real layout engine runs end-to-end
    const svgProto = SVGElement.prototype as unknown as {
      getBBox?: () => { x: number; y: number; width: number; height: number };
      getComputedTextLength?: () => number;
    };
    const origGetBBox = svgProto.getBBox;
    const origTextLen = svgProto.getComputedTextLength;
    svgProto.getBBox = () => ({ x: 0, y: 0, width: 80, height: 24 });
    svgProto.getComputedTextLength = () => 60;

    try {
      const mermaidMod = await import("mermaid");
      const mermaid = mermaidMod.default;
      mermaid.initialize(createMermaidSafeConfig("default"));

      const flowOut = await mermaid.render(
        "fr-test-flow",
        "flowchart LR\n  A[Battery Pack] --> B[Inverter Unit]",
      );
      const safeFlow = sanitizeMermaidSvg(flowOut.svg, "fr-test-flow");
      expect(safeFlow.toLowerCase()).not.toContain("<foreignobject");
      const flowDoc = new DOMParser().parseFromString(safeFlow, "text/html");
      const flowLabels = Array.from(flowDoc.querySelectorAll("svg text")).map(
        (el) => el.textContent ?? "",
      );
      expect(flowLabels.join(" ")).toContain("Battery Pack");
      expect(flowLabels.join(" ")).toContain("Inverter Unit");

      const classOut = await mermaid.render(
        "fr-test-class",
        "classDiagram\n  class Drivetrain {\n    +int torqueNm\n  }",
      );
      const safeClass = sanitizeMermaidSvg(classOut.svg, "fr-test-class");
      expect(safeClass.toLowerCase()).not.toContain("<foreignobject");
      const classDoc = new DOMParser().parseFromString(safeClass, "text/html");
      const classLabels = Array.from(classDoc.querySelectorAll("svg text")).map(
        (el) => el.textContent ?? "",
      );
      expect(classLabels.join(" ")).toContain("Drivetrain");
      expect(classLabels.join(" ")).toContain("torqueNm");
    } finally {
      svgProto.getBBox = origGetBBox;
      svgProto.getComputedTextLength = origTextLen;
    }
  }, 15_000);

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

  it("toggles continuation-line and same-line nested task checkboxes via exact offsets", () => {
    const md = [
      "-",
      "  [ ] Continuation task",
      "- - [ ] Same-line nested task",
      "> -",
      ">   [x] Quoted continuation",
    ].join("\r\n");

    const rendered = renderMarkdownPipeline(md);
    expect(rendered.taskCheckboxes).toHaveLength(3);

    const first = rendered.taskCheckboxes[0]!;
    const second = rendered.taskCheckboxes[1]!;
    const third = rendered.taskCheckboxes[2]!;

    const after1 = toggleCheckboxAtOffset(md, first.markerOffset);
    expect(after1.split("\r\n")[1]).toBe("  [x] Continuation task");

    const after2 = toggleCheckboxAtOffset(after1, second.markerOffset);
    expect(after2.split("\r\n")[2]).toBe("- - [x] Same-line nested task");

    const after3 = toggleCheckboxAtOffset(after2, third.markerOffset);
    expect(after3.split("\r\n")[4]).toBe(">   [ ] Quoted continuation");
  });

  it("maps checkbox offsets accurately across mixed CR, CRLF, and LF line endings", () => {
    const md = "- [ ] First\r- [ ] Second\r\n- [ ] Third\n";
    const rendered = renderMarkdownPipeline(md);
    expect(rendered.taskCheckboxes).toHaveLength(3);

    const toggledFirst = toggleCheckboxAtOffset(
      md,
      rendered.taskCheckboxes[0]!.markerOffset,
    );
    expect(toggledFirst).toBe("- [x] First\r- [ ] Second\r\n- [ ] Third\n");

    const toggledSecond = toggleCheckboxAtOffset(
      md,
      rendered.taskCheckboxes[1]!.markerOffset,
    );
    expect(toggledSecond).toBe("- [ ] First\r- [x] Second\r\n- [ ] Third\n");

    const toggledThird = toggleCheckboxAtOffset(
      md,
      rendered.taskCheckboxes[2]!.markerOffset,
    );
    expect(toggledThird).toBe("- [ ] First\r- [ ] Second\r\n- [x] Third\n");
  });
});

describe("extractHeadings & computeDocStats", () => {
  it("matches parser headings (Setext, quoted, entity-encoded, skips raw HTML) and avoids slug & footnote collisions", () => {
    const md = [
      "Setext Title",
      "============",
      "",
      "> # Quoted Heading",
      "",
      "# A&#66;",
      "",
      "<div>",
      "# Not A Heading In Raw HTML",
      "</div>",
      "",
      "```md",
      "# Fake Heading Inside Code",
      "```",
      "",
      "## A",
      "## A",
      "## A-1",
      "## fn1",
      "## FR Setup",
      "## fr-mmd-1",
      "## fr-mermaid-abc-0",
      "",
      "[Jump](#fr-setup) and note[^1].",
      "",
      "[^1]: Footnote body",
    ].join("\n");

    const headings = extractHeadings(md);
    const rendered = renderMarkdownPipeline(md);
    expect(rendered.headings).toEqual(headings);
    expect(headings.map((h) => ({ level: h.level, text: h.text, slug: h.slug }))).toEqual([
      { level: 1, text: "Setext Title", slug: "setext-title" },
      { level: 1, text: "Quoted Heading", slug: "quoted-heading" },
      { level: 1, text: "AB", slug: "ab" },
      { level: 2, text: "A", slug: "a" },
      { level: 2, text: "A", slug: "a-1" },
      { level: 2, text: "A-1", slug: "a-1-1" },
      { level: 2, text: "fn1", slug: "fn1-1" },
      { level: 2, text: "FR Setup", slug: "fr-setup" },
      { level: 2, text: "fr-mmd-1", slug: "heading-fr-mmd-1" },
      { level: 2, text: "fr-mermaid-abc-0", slug: "heading-fr-mermaid-abc-0" },
    ]);

    const doc = new DOMParser().parseFromString(rendered.html, "text/html");
    // Every ID in the rendered document must be strictly unique
    const allIds = Array.from(doc.querySelectorAll("[id]")).map((el) =>
      el.getAttribute("id"),
    );
    expect(new Set(allIds).size).toBe(allIds.length);
    // Entity-encoded heading ID matches TOC slug
    expect(doc.getElementById("ab")?.tagName.toLowerCase()).toBe("h1");
    // #fn1 must resolve to the footnote <li>, NOT the heading
    expect(doc.getElementById("fn1")?.tagName.toLowerCase()).toBe("li");
    expect(doc.getElementById("fn1-1")?.tagName.toLowerCase()).toBe("h2");
    // Normal `FR Setup` heading keeps `#fr-setup` so fragment links stay intact
    expect(doc.getElementById("fr-setup")?.tagName.toLowerCase()).toBe("h2");
    expect(doc.querySelector('a[href="#fr-setup"]')).not.toBeNull();
    // Internal Mermaid ID prefixes remain reserved
    expect(doc.getElementById("fr-mmd-1")).toBeNull();
    expect(doc.getElementById("heading-fr-mmd-1")?.tagName.toLowerCase()).toBe("h2");
    expect(doc.getElementById("fr-mermaid-abc-0")).toBeNull();
    expect(doc.getElementById("heading-fr-mermaid-abc-0")?.tagName.toLowerCase()).toBe("h2");

    const stats = computeDocStats(md);
    expect(stats.lines).toBe(26);
    expect(stats.words).toBeGreaterThan(10);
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
    // Level 1 `  I.` in Roman mode is alphabetic (after H.), NOT Roman numeral I
    expect(computeOutlineEnter("  I. Ninth letter", 17, "roman")?.insert).toBe(
      "\n  J. ",
    );
    expect(computeOutlineTab("  I. Ninth letter", "roman", false)?.insert).toBe(
      "    1. ",
    );
  });
});
