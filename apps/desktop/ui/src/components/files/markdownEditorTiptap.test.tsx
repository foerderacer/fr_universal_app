import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readMarkdownFile: vi.fn(),
  saveMarkdownFile: vi.fn(),
  saveMarkdownCopy: vi.fn(),
  saveMarkdownDraft: vi.fn(),
  discardMarkdownDraft: vi.fn(),
  getMediaProxyUrl: vi.fn(),
  uploadFileBytes: vi.fn(),
}));

vi.mock("../../lib/filesClient", () => ({
  readMarkdownFile: mocks.readMarkdownFile,
  saveMarkdownFile: mocks.saveMarkdownFile,
  saveMarkdownCopy: mocks.saveMarkdownCopy,
  saveMarkdownDraft: mocks.saveMarkdownDraft,
  discardMarkdownDraft: mocks.discardMarkdownDraft,
  getMediaProxyUrl: mocks.getMediaProxyUrl,
  uploadFileBytes: mocks.uploadFileBytes,
  joinCloudPath: (dir: string, name: string) =>
    `${dir === "/" ? "" : dir.replace(/\/+$/, "")}/${name.replace(/^\/+/, "")}`,
}));

import { MarkdownEditor } from "./MarkdownEditor";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.saveMarkdownDraft.mockResolvedValue(undefined);
  mocks.discardMarkdownDraft.mockResolvedValue(undefined);
  mocks.getMediaProxyUrl.mockResolvedValue(null);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("MarkdownEditor with real TipTap instance", () => {
  it("does not mark untouched document dirty or overwrite recoverable draft when transitioning editable after load", async () => {
    vi.useFakeTimers();
    mocks.readMarkdownFile.mockResolvedValue({
      path: "/Projects/spec.md",
      name: "spec.md",
      content: "# Server version\n\nOriginal server content.",
      etag: "etag-1",
      draft: {
        path: "/Projects/spec.md",
        content: "# Unsaved local draft\n\nDo not overwrite me.",
        baseEtag: "etag-1",
        updatedAtMs: 1700000000000,
      },
    });

    const dirtyStates: boolean[] = [];
    await act(async () => {
      root.render(
        <MarkdownEditor
          path="/Projects/spec.md"
          expectedFileId="9981"
          onDirtyChange={(d) => dirtyStates.push(d)}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Wait well past the 800ms draft autosave debounce.
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });

    // While a recovery draft awaits Restore/Discard, editing AND all formatting
    // toolbar controls MUST remain disabled so the server doc cannot be mutated.
    const proseMirror = host.querySelector<HTMLElement>(".ProseMirror");
    expect(proseMirror).not.toBeNull();
    expect(proseMirror!.getAttribute("contenteditable")).toBe("false");
    const initialHtml = proseMirror!.innerHTML;

    const bulletListBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Bullet list"]',
    );
    expect(bulletListBtn).not.toBeNull();
    expect(bulletListBtn!.disabled).toBe(true);
    await act(async () => {
      bulletListBtn!.click();
    });
    const moreBlocksBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === "More blocks & insert",
    );
    expect(moreBlocksBtn).toBeDefined();
    expect(moreBlocksBtn!.disabled).toBe(true);

    expect(proseMirror!.innerHTML).toBe(initialHtml);
    expect(dirtyStates.includes(true)).toBe(false);
    expect(mocks.saveMarkdownDraft).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Unsaved local draft");

    // Pressing Ctrl+S on an untouched document MUST NOT submit server content
    // (which would delete the recoverable draft on the backend).
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(mocks.saveMarkdownFile).not.toHaveBeenCalled();
    expect(mocks.saveMarkdownDraft).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Unsaved local draft");

    // Explicitly discarding the recovery draft unlocks real TipTap editing cleanly
    // without emitting onUpdate, marking dirty, or scheduling an autosave.
    const discardTrigger = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Discard",
    );
    expect(discardTrigger).toBeDefined();
    await act(async () => {
      discardTrigger!.click();
    });
    const discardGroup = host.querySelector<HTMLElement>(
      '[role="group"][aria-label="Confirm discard local draft"]',
    );
    expect(discardGroup).not.toBeNull();
    const discardConfirm = Array.from(
      discardGroup!.querySelectorAll("button"),
    ).find((b) => b.textContent?.trim() === "Discard");
    expect(discardConfirm).toBeDefined();
    await act(async () => {
      discardConfirm!.click();
    });
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });

    expect(mocks.discardMarkdownDraft).toHaveBeenCalledWith(
      "/Projects/spec.md",
      "9981",
    );
    expect(proseMirror!.getAttribute("contenteditable")).toBe("true");
    expect(proseMirror!.innerHTML).toBe(initialHtml);
    expect(bulletListBtn!.disabled).toBe(false);
    expect(dirtyStates.includes(true)).toBe(false);
    expect(mocks.saveMarkdownDraft).not.toHaveBeenCalled();

    // Switching to Raw mode confirms raw Markdown equals the untouched server document.
    const rawBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Raw Markdown mode"]',
    );
    await act(async () => {
      rawBtn!.click();
    });
    const textarea = host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Raw Markdown source"]',
    );
    expect(textarea!.value).toBe(
      "# Server version\n\nOriginal server content.",
    );
    const saveBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Save note"]',
    );
    expect(saveBtn!.disabled).toBe(true);

    // Ctrl+S on the now-editable yet untouched document still must not save.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(mocks.saveMarkdownFile).not.toHaveBeenCalled();
  });
});
