import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileToBase64, MAX_DOC_ASSET_BYTES } from "../../lib/docsClient";
import { DocsContextMenu } from "./DocsContextMenu";
import { FootnoteWizardModal } from "./wizards/FootnoteWizardModal";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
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
});
