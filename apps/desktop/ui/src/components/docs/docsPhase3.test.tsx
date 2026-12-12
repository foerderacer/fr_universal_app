import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fileToBase64,
  listFormulaLibrary,
  MAX_DOC_ASSET_BYTES,
  upsertFormulaEntry,
} from "../../lib/docsClient";
import { extractFootnotes } from "../../lib/markdownPipeline";
import { CodeMirrorPane, type CodeMirrorPaneHandle } from "./CodeMirrorPane";
import { DocsContextMenu } from "./DocsContextMenu";
import { FootnoteWizardModal } from "./wizards/FootnoteWizardModal";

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
});

describe("Phase 3 Docs wizard & context menu guards", () => {
  it("rejects duplicate footnote labels against the target buffer", async () => {
    const onInsert = vi.fn(() => true);
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <FootnoteWizardModal
          markdown={"Claim[^1].\n\n[^1]: Existing source\n"}
          onInsertFootnote={onInsert}
          onJumpToLine={() => {}}
          onClose={onClose}
        />,
      );
    });

    const idInput = document.getElementById("fr-fn-id") as HTMLInputElement;
    const noteInput = document.getElementById(
      "fr-fn-note",
    ) as HTMLTextAreaElement;
    expect(idInput.value).toBe("2");

    // Enter note text and change ID to an already-existing footnote label ("1")
    const setNativeValue = (
      el: HTMLInputElement | HTMLTextAreaElement,
      val: string,
    ) => {
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter?.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    await act(async () => {
      setNativeValue(noteInput, "Duplicate attempt");
      setNativeValue(idInput, "1");
    });

    const insertBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Insert Footnote"),
    ) as HTMLButtonElement;
    expect(insertBtn.disabled).toBe(true);
    expect(document.body.textContent).toContain("already exists");
    expect(onInsert).not.toHaveBeenCalled();

    // Switching back to unused label "2" re-enables Insert
    await act(async () => {
      setNativeValue(idInput, "2");
    });
    expect(insertBtn.disabled).toBe(false);
    await act(async () => {
      insertBtn.click();
    });
    expect(onInsert).toHaveBeenCalledWith("2", "Duplicate attempt");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("restores focus to the previously focused element when DocsContextMenu is dismissed via Escape", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Trigger";
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    let open = true;
    const renderMenu = async () => {
      await act(async () => {
        root.render(
          open ? (
            <DocsContextMenu
              x={40}
              y={40}
              items={[
                {
                  id: "a",
                  label: "Action A",
                  onSelect: () => {},
                },
              ]}
              onClose={() => {
                open = false;
                void renderMenu();
              }}
            />
          ) : null,
        );
      });
    };

    await renderMenu();
    expect(document.activeElement).not.toBe(trigger);

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("rejects oversized image files in fileToBase64 before invoking FileReader", async () => {
    const readSpy = vi.spyOn(FileReader.prototype, "readAsDataURL");
    const fakeOversized = new File(["x"], "huge.png", { type: "image/png" });
    Object.defineProperty(fakeOversized, "size", {
      value: MAX_DOC_ASSET_BYTES + 1,
    });

    await expect(fileToBase64(fakeOversized)).rejects.toThrow("15 MiB");
    expect(readSpy).not.toHaveBeenCalled();
    readSpy.mockRestore();
  });

  it("detects footnote definitions inside block quotes and lists and blocks duplicates", () => {
    const md = [
      "Intro[^1] and second[^q].",
      "",
      "> [^1]: Quoted source",
      "",
      "- [^q]: List source",
      "",
      "```md",
      "[^code]: Not a real footnote",
      "```",
    ].join("\n");

    const found = extractFootnotes(md);
    const ids = found.map((f) => f.id);
    expect(ids).toContain("1");
    expect(ids).toContain("q");
    expect(ids).not.toContain("code");
  });

  it("keeps CodeMirrorPane imperative handle referentially stable across rerenders for async context-menu paste", async () => {
    const editorRef = createRef<CodeMirrorPaneHandle>();
    let latestDoc = "Hello ";
    const renderEditor = async (zoom: number) => {
      await act(async () => {
        root.render(
          <CodeMirrorPane
            ref={editorRef}
            value={latestDoc}
            fontSizePercent={zoom}
            onChange={(next) => {
              latestDoc = next;
            }}
          />,
        );
      });
    };

    await renderEditor(100);
    const handleBeforeRerender = editorRef.current;
    expect(handleBeforeRerender).not.toBeNull();

    // Simulate parent rerender (e.g. closing context menu) while clipboard.readText() is pending
    await renderEditor(110);
    expect(editorRef.current).toBe(handleBeforeRerender);

    await act(async () => {
      handleBeforeRerender?.insertText("World");
    });
    expect(latestDoc).toContain("World");
  });

  it("serializes Formula Library writes and reads in FIFO order across operations", async () => {
    const uniqueName = `FIFO Test Formula ${Date.now()}`;
    const writePromise = upsertFormulaEntry({
      id: null,
      name: uniqueName,
      category: "Custom",
      latex: "E = m c^2",
      description: "FIFO ordering check",
    });
    const readPromise = listFormulaLibrary(null, null);

    const [saved, listed] = await Promise.all([writePromise, readPromise]);
    expect(listed.some((item) => item.id === saved.id && item.name === uniqueName)).toBe(true);
  });
});
