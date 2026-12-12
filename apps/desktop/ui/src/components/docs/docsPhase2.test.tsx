import { EditorView } from "@codemirror/view";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodeMirrorPane } from "./CodeMirrorPane";
import { DocsOutlineInspector } from "./DocsOutlineInspector";
import {
  MarkdownPreviewPane,
  type PreviewCheckboxTogglePayload,
} from "./MarkdownPreviewPane";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
  }
  if (typeof Range !== "undefined" && !Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  }
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  vi.useRealTimers();
});

describe("Phase 2 Docs component guards", () => {
  it("clears stale preview checkboxes on tab switch and rejects stale clicks", async () => {
    vi.useFakeTimers();
    const toggles: PreviewCheckboxTogglePayload[] = [];

    await act(async () => {
      root.render(
        <MarkdownPreviewPane
          docPath="/notes/a.md"
          markdown="- [ ] Task A"
          onToggleCheckbox={(payload) => toggles.push(payload)}
        />,
      );
    });

    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });

    const boxA = host.querySelector<HTMLInputElement>("input.fr-task-checkbox");
    expect(boxA).not.toBeNull();

    // Valid click on current rendered snapshot fires with exact docPath & expectedMarkdown
    await act(async () => {
      boxA!.click();
    });
    expect(toggles).toHaveLength(1);
    expect(toggles[0]?.docPath).toBe("/notes/a.md");
    expect(toggles[0]?.expectedMarkdown).toBe("- [ ] Task A");

    // Edit content without waiting for the 150ms debounce: clicking stale DOM box must be ignored
    await act(async () => {
      root.render(
        <MarkdownPreviewPane
          docPath="/notes/a.md"
          markdown="- [ ] Task A edited"
          onToggleCheckbox={(payload) => toggles.push(payload)}
        />,
      );
    });

    const staleBoxA = host.querySelector<HTMLInputElement>(
      "input.fr-task-checkbox",
    );
    await act(async () => {
      staleBoxA?.click();
    });
    expect(toggles).toHaveLength(1);

    // Switch tab: previous tab's checkboxes are immediately cleared before debounce completes
    await act(async () => {
      root.render(
        <MarkdownPreviewPane
          docPath="/notes/b.md"
          markdown="- [ ] Task B"
          onToggleCheckbox={(payload) => toggles.push(payload)}
        />,
      );
    });
    expect(host.querySelector("input.fr-task-checkbox")).toBeNull();
    expect(toggles).toHaveLength(1);
  });

  it("blocks outline Enter edits when CodeMirrorPane is read-only", async () => {
    const onChange = vi.fn();
    await act(async () => {
      root.render(
        <CodeMirrorPane
          value="1. First item"
          readOnly
          outlineMode="numeric"
          onChange={onChange}
        />,
      );
    });

    const cmContent = host.querySelector<HTMLElement>(".cm-content");
    expect(cmContent).not.toBeNull();

    await act(async () => {
      cmContent!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(onChange).not.toHaveBeenCalled();
    expect(cmContent?.textContent).toBe("1. First item");
  });

  it("does not trigger outline numbering inside fenced or indented code blocks, while still working outside", async () => {
    let fencedDoc = "```\n1. example\n```";
    await act(async () => {
      root.render(
        <CodeMirrorPane
          key="fenced"
          value={fencedDoc}
          outlineMode="numeric"
          onChange={(next) => {
            fencedDoc = next;
          }}
        />,
      );
    });

    const fencedContent = host.querySelector<HTMLElement>(".cm-content")!;
    const fencedView = EditorView.findFromDOM(fencedContent)!;
    // Place cursor at the exact end of `1. example` (line 2)
    await act(async () => {
      const line2 = fencedView.state.doc.line(2);
      fencedView.dispatch({ selection: { anchor: line2.to } });
      fencedContent.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(fencedDoc).toBe("```\n1. example\n\n```");

    let indentedDoc = "Paragraph\n\n    1. indented";
    await act(async () => {
      root.render(
        <CodeMirrorPane
          key="indented"
          value={indentedDoc}
          outlineMode="numeric"
          onChange={(next) => {
            indentedDoc = next;
          }}
        />,
      );
    });
    const indentedContent = host.querySelector<HTMLElement>(".cm-content")!;
    const indentedView = EditorView.findFromDOM(indentedContent)!;
    // Tab at column 0 of the first line of an indented code block must NOT renumber to 1.1.
    await act(async () => {
      const line3 = indentedView.state.doc.line(3);
      indentedView.dispatch({ selection: { anchor: line3.from } });
      indentedContent.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          code: "Tab",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(indentedDoc).not.toContain("1.1.");

    await act(async () => {
      const line3 = indentedView.state.doc.line(3);
      indentedView.dispatch({ selection: { anchor: line3.to } });
      indentedContent.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(indentedDoc).not.toContain("2. ");

    // Outside code blocks, outline Enter DOES insert `2. `
    let normalDoc = "1. example";
    await act(async () => {
      root.render(
        <CodeMirrorPane
          key="normal"
          value={normalDoc}
          outlineMode="numeric"
          onChange={(next) => {
            normalDoc = next;
          }}
        />,
      );
    });
    const normalContent = host.querySelector<HTMLElement>(".cm-content")!;
    const normalView = EditorView.findFromDOM(normalContent)!;
    await act(async () => {
      const line1 = normalView.state.doc.line(1);
      normalView.dispatch({ selection: { anchor: line1.to } });
      normalContent.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(normalDoc).toBe("1. example\n2. ");

    // Outline item ending with inline code backticks still supports Tab (even at col 0) and Enter
    let inlineCodeDoc = "1. item ending with `inline code`";
    await act(async () => {
      root.render(
        <CodeMirrorPane
          key="inline-code"
          value={inlineCodeDoc}
          outlineMode="numeric"
          onChange={(next) => {
            inlineCodeDoc = next;
          }}
        />,
      );
    });
    const inlineContent = host.querySelector<HTMLElement>(".cm-content")!;
    const inlineView = EditorView.findFromDOM(inlineContent)!;
    await act(async () => {
      const line1 = inlineView.state.doc.line(1);
      inlineView.dispatch({ selection: { anchor: line1.from } });
      inlineContent.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          code: "Tab",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(inlineCodeDoc).toBe("  1.1. item ending with `inline code`");

    await act(async () => {
      const line1 = inlineView.state.doc.line(1);
      inlineView.dispatch({ selection: { anchor: line1.to } });
      inlineContent.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(inlineCodeDoc).toBe("  1.1. item ending with `inline code`\n  1.2. ");
  });

  it("resets TOC filter on document switch so headings are never stuck hidden", async () => {
    const headings4 = [
      { level: 1, text: "Alpha", slug: "alpha", line: 1 },
      { level: 2, text: "Beta", slug: "beta", line: 2 },
      { level: 2, text: "Gamma", slug: "gamma", line: 3 },
      { level: 2, text: "Delta", slug: "delta", line: 4 },
    ];
    const headings2 = [
      { level: 1, text: "Summary", slug: "summary", line: 1 },
      { level: 2, text: "Results", slug: "results", line: 2 },
    ];

    const baseProps = {
      etag: null,
      loaded: true,
      dirty: false,
      footnotes: [],
      stats: { lines: 10, words: 20, chars: 100, readingMinutes: 1 },
      cursorLine: 1,
      cursorCol: 1,
      viewModeLabel: "SPLIT",
      onJumpToHeading: vi.fn(),
      onJumpToLine: vi.fn(),
      onRevealInFiles: vi.fn(),
    };

    await act(async () => {
      root.render(
        <DocsOutlineInspector
          {...baseProps}
          path="/docs/a.md"
          headings={headings4}
        />,
      );
    });

    const input = host.querySelector<HTMLInputElement>(
      'input[aria-label="Filter table of contents"]',
    );
    expect(input).not.toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(input, "Gamma");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host.textContent).toContain("Gamma");
    expect(host.textContent).not.toContain("Alpha");

    // Switching to a document with 2 headings clears the filter so all headings appear
    await act(async () => {
      root.render(
        <DocsOutlineInspector
          {...baseProps}
          path="/docs/b.md"
          headings={headings2}
        />,
      );
    });
    expect(host.textContent).toContain("Summary");
    expect(host.textContent).toContain("Results");
  });
});
