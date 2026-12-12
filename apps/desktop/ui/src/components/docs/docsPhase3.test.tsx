import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauriMockState = vi.hoisted(() => ({ isTauri: false }));

vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/core")>();
  return {
    ...actual,
    isTauri: () => tauriMockState.isTauri,
  };
});

import { commands, type FormulaEntry } from "../../bindings/tauri";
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
import { FormulaWizardModal } from "./wizards/FormulaWizardModal";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  tauriMockState.isTauri = false;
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
  tauriMockState.isTauri = false;
  vi.restoreAllMocks();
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

  it("detects footnote definitions inside block quotes/lists and reports exact definition lines for multiline and empty entries", () => {
    const md = [
      "Intro[^1], [^q], [^multi], [^empty].", // line 1
      "", // line 2
      "```md", // line 3
      "[^empty]: Fenced fake example", // line 4
      "[^code]: Not a real footnote", // line 5
      "```", // line 6
      "", // line 7
      "> [^1]: Quoted source", // line 8
      "", // line 9
      "- [^q]: List source", // line 10
      "", // line 11
      "[^multi]:", // line 12
      "", // line 13
      "    Body starts on line 14", // line 14
      "", // line 15
      "[^empty]:", // line 16
    ].join("\n");

    const found = extractFootnotes(md);
    const byId = new Map(found.map((f) => [f.id, f]));
    expect(byId.get("1")?.line).toBe(8);
    expect(byId.get("q")?.line).toBe(10);
    expect(byId.get("multi")?.line).toBe(12);
    expect(byId.get("multi")?.text).toBe("Body starts on line 14");
    expect(byId.get("empty")?.line).toBe(16);
    expect(byId.has("code")).toBe(false);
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

  it("serializes deferred async Tauri Formula Library writes before subsequent reads", async () => {
    tauriMockState.isTauri = true;
    const stored: FormulaEntry[] = [];
    const callOrder: string[] = [];

    let resolveWrite!: (entry: FormulaEntry) => void;
    const writeDeferred = new Promise<FormulaEntry>((resolve) => {
      resolveWrite = resolve;
    });

    vi.spyOn(commands, "upsertFormulaEntry").mockImplementation(async (req) => {
      callOrder.push("upsert:start");
      const saved = await writeDeferred;
      stored.push(saved);
      callOrder.push("upsert:end");
      return { ...saved, name: req.name };
    });

    const listSpy = vi
      .spyOn(commands, "listFormulaLibrary")
      .mockImplementation(async () => {
        callOrder.push("list:run");
        return [...stored];
      });

    const writePromise = upsertFormulaEntry({
      id: null,
      name: "Deferred Formula",
      category: "Custom",
      latex: "E = m c^2",
      description: "Deferred IPC FIFO test",
    });
    const readPromise = listFormulaLibrary(null, null);

    // Yield microtasks: listFormulaLibrary must wait behind the in-flight upsert
    await Promise.resolve();
    await Promise.resolve();
    expect(callOrder).toEqual(["upsert:start"]);
    expect(listSpy).not.toHaveBeenCalled();

    resolveWrite({
      id: "usr-deferred",
      name: "Deferred Formula",
      category: "Custom",
      latex: "E = m c^2",
      description: "Deferred IPC FIFO test",
      isBuiltin: false,
      updatedAt: "2026-12-12T00:00:00Z",
    });

    const [saved, listed] = await Promise.all([writePromise, readPromise]);
    expect(callOrder).toEqual(["upsert:start", "upsert:end", "list:run"]);
    expect(listed.some((item) => item.id === saved.id)).toBe(true);
  });

  it("blocks FormulaWizardModal Insert close while a library delete mutation is pending", async () => {
    tauriMockState.isTauri = true;
    const sample: FormulaEntry = {
      id: "usr-1",
      name: "Wheel Torque",
      category: "Mechanics",
      latex: "\\tau = F r",
      description: "Torque",
      isBuiltin: false,
      updatedAt: "2026-12-12T00:00:00Z",
    };

    vi.spyOn(commands, "listFormulaLibrary").mockResolvedValue([sample]);
    let resolveDelete!: (ok: boolean) => void;
    vi.spyOn(commands, "deleteFormulaEntry").mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveDelete = resolve;
        }),
    );

    const onInsert = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <FormulaWizardModal onInsert={onInsert} onClose={onClose} />,
      );
    });

    // Switch to Formula Library tab
    const libTabBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Formula Library"),
    ) as HTMLButtonElement;
    await act(async () => {
      libTabBtn.click();
    });

    // Arm and confirm delete so a delete mutation is in flight
    const armBtn = document.querySelector(
      'button[aria-label="Delete formula Wheel Torque"]',
    ) as HTMLButtonElement;
    await act(async () => {
      armBtn.click();
    });
    const confirmDeleteBtn = Array.from(
      document.querySelectorAll("button"),
    ).find((b) => b.textContent?.trim() === "Delete") as HTMLButtonElement;
    await act(async () => {
      confirmDeleteBtn.click();
    });

    // Insert button in library row must be disabled and must NOT close the modal
    const rowInsertBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Insert",
    ) as HTMLButtonElement;
    expect(rowInsertBtn.disabled).toBe(true);
    await act(async () => {
      rowInsertBtn.click();
    });
    expect(onInsert).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Switching to the LaTeX Editor tab while the delete is still pending must keep Insert Formula disabled
    const editorTabBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "LaTeX Editor",
    ) as HTMLButtonElement;
    await act(async () => {
      editorTabBtn.click();
    });
    const editorInsertBtn = Array.from(
      document.querySelectorAll("button"),
    ).find((b) => b.textContent?.trim() === "Insert Formula") as HTMLButtonElement;
    expect(editorInsertBtn.disabled).toBe(true);
    await act(async () => {
      editorInsertBtn.click();
    });
    expect(onInsert).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // Once the deferred delete settles, Insert Formula becomes enabled and works normally
    await act(async () => {
      resolveDelete(true);
    });
    expect(editorInsertBtn.disabled).toBe(false);
    await act(async () => {
      editorInsertBtn.click();
    });
    expect(onInsert).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
