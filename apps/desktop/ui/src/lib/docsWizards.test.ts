import { describe, expect, it } from "vitest";
import {
  appendFootnoteDefinition,
  buildFlowchartMermaidSource,
  buildFormulaSnippet,
  buildGanttMermaidSource,
  buildMarkdownImage,
  buildMarkdownLink,
  buildMarkdownTable,
  computeNextFootnoteNumber,
  formatFootnoteCitation,
} from "./docsWizards";
import { validateMermaidSource } from "./markdownPipeline";

describe("docsWizards Markdown & diagram generators", () => {
  it("builds GFM tables with alignment markers and escaped pipes", () => {
    const md = buildMarkdownTable(
      ["Parameter", "Value | Unit", "Margin"],
      [
        ["Mass", "185 kg", "+4%"],
        ["Torque", "420 Nm", "OK"],
      ],
      ["left", "right", "center"],
    );
    expect(md).toContain("| Parameter | Value \\| Unit | Margin |");
    expect(md).toContain("| --- | ---: | :---: |");
    expect(md).toContain("| Mass | 185 kg | +4% |");
  });

  it("formats inline and block KaTeX formula snippets cleanly", () => {
    expect(buildFormulaSnippet("  F = m a ", "inline")).toBe("$F = m a$");
    expect(buildFormulaSnippet("a +\nb", "inline")).toBe("$a + b$");
    expect(buildFormulaSnippet("\\sigma = \\frac{M y}{I}", "block")).toBe(
      "\n$$\n\\sigma = \\frac{M y}{I}\n$$\n",
    );
  });

  it("generates safe Mermaid flowchart and Gantt sources passing validateMermaidSource", () => {
    const flow = buildFlowchartMermaidSource(
      "LR",
      [
        { id: "1-start", label: 'Start "Init" %%{bad}%%', shape: "stadium" },
        { id: "check", label: "Voltage > 60V?", shape: "diamond" },
        { id: "run", label: "Drive Active", shape: "rect" },
      ],
      [
        { from: "1-start", to: "check", label: "boot", style: "solid" },
        { from: "check", to: "run", label: "yes | ok", style: "thick" },
      ],
    );
    expect(validateMermaidSource(flow)).toBeNull();
    expect(flow).toContain("flowchart LR");
    expect(flow).toContain("N_1_start");
    expect(flow).not.toContain("%%{");

    const gantt = buildGanttMermaidSource("FSG Season", "YYYY-MM-DD", [
      {
        name: "Chassis: Aero",
        tasks: [
          {
            id: "cad:freeze",
            label: "CAD Freeze",
            status: "done",
            startOrAfter: "2026-01-10",
            duration: "14d",
          },
          {
            id: "cad_freeze",
            label: "Stress Check",
            status: "done",
            startOrAfter: "after cad:freeze",
            duration: "4d",
          },
          {
            id: "layup",
            label: "Carbon Layup",
            status: "active",
            startOrAfter: "after cad:freeze, cad_freeze",
            duration: "21d",
          },
          {
            id: "qa",
            label: "Final QA",
            status: "",
            startOrAfter: "after cad, fea",
            duration: "2d",
          },
        ],
      },
    ]);
    expect(validateMermaidSource(gantt)).toBeNull();
    expect(gantt).toContain("gantt");
    expect(gantt).toContain("CAD Freeze :done, cad_freeze, 2026-01-10, 14d");
    expect(gantt).toContain("Stress Check :done, cad_freeze_2, after cad_freeze, 4d");
    expect(gantt).toContain("Carbon Layup :active, layup, after cad_freeze cad_freeze_2, 21d");
    expect(gantt).toContain("Final QA :qa, after cad fea, 2d");
  });

  it("computes next footnote number and formats safe citations", () => {
    const doc = "Claim[^1] and second[^2].\n\n[^1]: First\n[^2]: Second\n";
    expect(computeNextFootnoteNumber(doc)).toBe("3");

    const cite = formatFootnoteCitation({
      author: "Milliken & Milliken",
      title: "Race Car Vehicle Dynamics",
      year: "1995",
      url: "https://example.com/rcvd",
      note: "Ch. 14",
    });
    expect(cite).toBe(
      "Milliken & Milliken (1995). *Race Car Vehicle Dynamics*. <https://example.com/rcvd> Ch. 14",
    );

    const citeWithSpaces = formatFootnoteCitation({
      author: "FSG",
      title: "",
      year: "2026",
      url: "https://example.com/rules (2026).pdf",
      note: "",
    });
    expect(citeWithSpaces).toBe(
      "FSG (2026). <https://example.com/rules%20%282026%29.pdf>",
    );

    const relCite = formatFootnoteCitation({
      author: "Team",
      title: "",
      year: "",
      url: "./specs/chassis [rev4].md",
      note: "",
    });
    expect(relCite).toBe(
      "Team. [./specs/chassis \\[rev4\\].md](./specs/chassis%20[rev4].md)",
    );

    // Unsafe javascript: URL is dropped from citation
    const unsafeCite = formatFootnoteCitation({
      author: "Test",
      title: "",
      year: "",
      url: "javascript:alert(1)",
      note: "Note",
    });
    expect(unsafeCite).not.toContain("javascript:");

    const appended = appendFootnoteDefinition("# Doc", "3", cite);
    expect(appended).toContain("\n\n[^3]: Milliken & Milliken");
  });

  it("builds safe Markdown images and links with escaped brackets and encoded paths", () => {
    expect(
      buildMarkdownImage("Chart [Q4]", "./assets/plot (1).png"),
    ).toBe("![Chart \\[Q4\\]](./assets/plot%20%281%29.png)");
    expect(buildMarkdownImage("Bad", "javascript:alert(1)")).toBeNull();
    expect(buildMarkdownImage("Bad", "//evil.example/a.png")).toBeNull();

    expect(
      buildMarkdownLink("Spec [v2]", "https://example.com/spec (2).pdf"),
    ).toBe("[Spec \\[v2\\]](https://example.com/spec%20%282%29.pdf)");
    expect(
      buildMarkdownLink("", "https://example.com/spec[2].pdf"),
    ).toBe("[https://example.com/spec\\[2\\].pdf](https://example.com/spec[2].pdf)");
    expect(buildMarkdownLink("Bad", "javascript:alert(1)")).toBeNull();
  });
});
