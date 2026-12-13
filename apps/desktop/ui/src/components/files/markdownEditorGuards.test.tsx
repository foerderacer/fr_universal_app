import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileItemView_Serialize } from "../../bindings/tauri";

const mocks = vi.hoisted(() => ({
  readMarkdownFile: vi.fn(),
  saveMarkdownFile: vi.fn(),
  saveMarkdownCopy: vi.fn(),
  saveMarkdownDraft: vi.fn(),
  discardMarkdownDraft: vi.fn(),
  getFilePreview: vi.fn(),
  openFileInNativeApp: vi.fn(),
  getMediaProxyUrl: vi.fn(),
  uploadFileBytes: vi.fn(),
}));

vi.mock("../../lib/filesClient", () => ({
  readMarkdownFile: mocks.readMarkdownFile,
  saveMarkdownFile: mocks.saveMarkdownFile,
  saveMarkdownCopy: mocks.saveMarkdownCopy,
  saveMarkdownDraft: mocks.saveMarkdownDraft,
  discardMarkdownDraft: mocks.discardMarkdownDraft,
  getFilePreview: mocks.getFilePreview,
  openFileInNativeApp: mocks.openFileInNativeApp,
  getMediaProxyUrl: mocks.getMediaProxyUrl,
  uploadFileBytes: mocks.uploadFileBytes,
  joinCloudPath: (dir: string, name: string) =>
    `${dir === "/" ? "" : dir.replace(/\/+$/, "")}/${name.replace(/^\/+/, "")}`,
}));

vi.mock("@tiptap/react", () => ({
  useEditor: () => null,
  EditorContent: () => null,
}));

import { FilePreviewPane } from "./FilePreviewPane";
import { MarkdownEditor } from "./MarkdownEditor";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function setNativeTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeItem(id: string, path: string): FileItemView_Serialize {
  const name = path.split("/").pop() ?? "file.txt";
  return {
    entry: {
      id,
      name,
      path,
      kind: "file",
      size: 64,
      mimeType: "text/plain",
      etag: `etag-${id}`,
      modifiedAt: null,
    },
    previewKind: "plainText",
    editable: false,
  };
}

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
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("File identity, draft recovery, and stale-request guards", () => {
  it("preserves dirty state and persists newer edits with updated ETag when edited mid-save", async () => {
    let resolveSave!: (res: { path: string; etag: string }) => void;
    mocks.readMarkdownFile.mockResolvedValue({
      path: "/Projects/spec.md",
      name: "spec.md",
      content: "# Initial",
      etag: "etag-1",
      draft: null,
    });
    mocks.saveMarkdownFile.mockImplementation(
      () =>
        new Promise<{ path: string; etag: string }>((resolve) => {
          resolveSave = resolve;
        }),
    );

    const dirtyHistory: boolean[] = [];
    await act(async () => {
      root.render(
        <MarkdownEditor
          path="/Projects/spec.md"
          expectedFileId="9981"
          onDirtyChange={(d) => dirtyHistory.push(d)}
        />,
      );
    });

    // Switch to Raw Markdown mode and type edit #1.
    const rawBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Raw Markdown mode"]',
    );
    expect(rawBtn).not.toBeNull();
    await act(async () => {
      rawBtn!.click();
    });

    const textarea = host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Raw Markdown source"]',
    );
    expect(textarea).not.toBeNull();
    await act(async () => {
      setNativeTextareaValue(textarea!, "# Edit 1");
    });

    // Start save of Edit 1 (stays in flight).
    const saveBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Save note"]',
    );
    expect(saveBtn).not.toBeNull();
    await act(async () => {
      saveBtn!.click();
    });
    expect(mocks.saveMarkdownFile).toHaveBeenCalledWith(
      "/Projects/spec.md",
      "# Edit 1",
      "etag-1",
      false,
      "9981",
    );

    // User types Edit 2 while Edit 1 save is still in flight.
    await act(async () => {
      setNativeTextareaValue(textarea!, "# Edit 1 + Edit 2");
    });

    // Resolve the earlier save with new ETag.
    await act(async () => {
      resolveSave({ path: "/Projects/spec.md", etag: "etag-2" });
    });

    // Dirty state MUST remain true (never cleared), and newer edits must be persisted with etag-2.
    expect(dirtyHistory[dirtyHistory.length - 1]).toBe(true);
    expect(mocks.saveMarkdownDraft).toHaveBeenCalledWith(
      "/Projects/spec.md",
      "# Edit 1 + Edit 2",
      "etag-2",
      "9981",
    );
    expect(saveBtn!.disabled).toBe(false);
  });

  it("reports draft persistence failure accurately on identity mismatch instead of claiming safe draft", async () => {
    mocks.readMarkdownFile.mockResolvedValue({
      path: "/Projects/spec.md",
      name: "spec.md",
      content: "# Initial",
      etag: "etag-1",
      draft: null,
    });
    mocks.saveMarkdownFile.mockRejectedValue({
      code: "not_found",
      title: "Item not found",
      message: "Referenced file #9981 is no longer at /Projects/spec.md.",
      recoveryHint: null,
      technicalDetails: null,
    });
    mocks.saveMarkdownDraft.mockRejectedValue({
      code: "draft_storage_unavailable",
      title: "Local draft storage unavailable",
      message: "Your changes could not be saved to a local draft.",
      recoveryHint: null,
      technicalDetails: null,
    });

    await act(async () => {
      root.render(
        <MarkdownEditor path="/Projects/spec.md" expectedFileId="9981" />,
      );
    });

    const rawBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Raw Markdown mode"]',
    );
    await act(async () => {
      rawBtn!.click();
    });
    const textarea = host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Raw Markdown source"]',
    );
    await act(async () => {
      setNativeTextareaValue(textarea!, "# Unsaved edits");
    });

    const saveBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Save note"]',
    );
    await act(async () => {
      saveBtn!.click();
    });

    const alert = host.querySelector<HTMLElement>(
      '[role="alert"][aria-label="Referenced file moved or replaced"]',
    );
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain("Local draft storage failed");
    expect(alert!.textContent).not.toContain("kept safely in a local draft");

    const saveCopyBtn = Array.from(alert!.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Save copy"),
    );
    expect(saveCopyBtn).toBeDefined();
    expect(saveCopyBtn!.disabled).toBe(false);
  });

  it("resets openingNative on target switch so controls are never stuck disabled", async () => {
    let resolveNativeOpen!: (value: string) => void;
    mocks.getFilePreview.mockImplementation((p: string) =>
      Promise.resolve({
        entry: makeItem(p.includes("first") ? "1" : "2", p).entry,
        previewKind: "plainText",
        mediaUrl: null,
        textContent: `contents of ${p}`,
        imageDimensions: null,
        solidworks: null,
        thumbnailDataUrl: null,
        note: null,
      }),
    );
    mocks.openFileInNativeApp.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveNativeOpen = resolve;
        }),
    );

    const first = makeItem("1", "/first.txt");
    const second = makeItem("2", "/second.txt");

    await act(async () => {
      root.render(
        <FilePreviewPane
          item={first}
          expectedFileId="1"
          expanded={false}
          onToggleExpand={() => {}}
          onClose={() => {}}
          onRefreshFolder={() => {}}
        />,
      );
    });

    const openBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Open in native app"]',
    );
    expect(openBtn).not.toBeNull();
    await act(async () => {
      openBtn!.click();
    });
    expect(openBtn!.disabled).toBe(true);

    // Switch FilePreviewPane (unkeyed, as in Files/Finance) to a new file while native open is in flight.
    await act(async () => {
      root.render(
        <FilePreviewPane
          item={second}
          expectedFileId="2"
          expanded={false}
          onToggleExpand={() => {}}
          onClose={() => {}}
          onRefreshFolder={() => {}}
        />,
      );
    });

    // Control MUST be re-enabled immediately on the new target.
    expect(openBtn!.disabled).toBe(false);

    // Resolving the stale request later must not re-disable or corrupt state.
    await act(async () => {
      resolveNativeOpen("/tmp/first.txt");
    });
    expect(openBtn!.disabled).toBe(false);
  });

  it("does not leak File A edits into File B draft on unkeyed MarkdownEditor switch", async () => {
    vi.useFakeTimers();
    try {
      let resolveSecondRead!: (doc: {
        path: string;
        name: string;
        content: string;
        etag: string;
        draft: null;
      }) => void;
      mocks.readMarkdownFile.mockImplementation((p: string) => {
        if (p === "/Projects/a.md") {
          return Promise.resolve({
            path: "/Projects/a.md",
            name: "a.md",
            content: "# File A",
            etag: "etag-a",
            draft: null,
          });
        }
        return new Promise((resolve) => {
          resolveSecondRead = resolve;
        });
      });

      await act(async () => {
        root.render(<MarkdownEditor path="/Projects/a.md" expectedFileId="10" />);
      });

      const rawBtn = host.querySelector<HTMLButtonElement>(
        'button[aria-label="Raw Markdown mode"]',
      );
      await act(async () => {
        rawBtn!.click();
      });
      const textarea = host.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Raw Markdown source"]',
      );
      await act(async () => {
        setNativeTextareaValue(textarea!, "# Unsaved edits in A");
      });

      // Switch unkeyed MarkdownEditor to slow-loading File B.
      await act(async () => {
        root.render(<MarkdownEditor path="/Projects/b.md" expectedFileId="20" />);
      });

      // Advance past debounce interval while File B is still loading.
      await act(async () => {
        vi.advanceTimersByTime(1200);
      });

      // File A's draft was flushed under File A, and File B NEVER received File A's text.
      expect(mocks.saveMarkdownDraft).toHaveBeenCalledWith(
        "/Projects/a.md",
        "# Unsaved edits in A",
        "etag-a",
        "10",
      );
      expect(
        mocks.saveMarkdownDraft.mock.calls.some(
          (call) => call[0] === "/Projects/b.md",
        ),
      ).toBe(false);

      await act(async () => {
        resolveSecondRead({
          path: "/Projects/b.md",
          name: "b.md",
          content: "# File B",
          etag: "etag-b",
          draft: null,
        });
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-persists mid-save edits with updated ETag even if editor unmounts before save resolves", async () => {
    let resolveSave!: (res: { path: string; etag: string }) => void;
    mocks.readMarkdownFile.mockResolvedValue({
      path: "/Projects/spec.md",
      name: "spec.md",
      content: "# Initial",
      etag: "etag-1",
      draft: null,
    });
    mocks.saveMarkdownFile.mockImplementation(
      () =>
        new Promise<{ path: string; etag: string }>((resolve) => {
          resolveSave = resolve;
        }),
    );

    await act(async () => {
      root.render(
        <MarkdownEditor path="/Projects/spec.md" expectedFileId="9981" />,
      );
    });

    const rawBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Raw Markdown mode"]',
    );
    await act(async () => {
      rawBtn!.click();
    });
    const textarea = host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Raw Markdown source"]',
    );
    await act(async () => {
      setNativeTextareaValue(textarea!, "# Edit 1");
    });

    const saveBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Save note"]',
    );
    await act(async () => {
      saveBtn!.click();
    });

    // Type Edit 2 while save is in flight, then unmount before save resolves.
    await act(async () => {
      setNativeTextareaValue(textarea!, "# Edit 1 + Edit 2");
    });
    mocks.saveMarkdownDraft.mockClear();
    await act(async () => {
      root.render(<div />);
    });

    // Resolving the earlier save after unmount must still persist Edit 2 with etag-2.
    await act(async () => {
      resolveSave({ path: "/Projects/spec.md", etag: "etag-2" });
    });

    expect(mocks.saveMarkdownDraft).toHaveBeenCalledWith(
      "/Projects/spec.md",
      "# Edit 1 + Edit 2",
      "etag-2",
      "9981",
    );
  });

  it("warns before closing FilePreviewPane when Markdown draft persistence failed", async () => {
    mocks.readMarkdownFile.mockResolvedValue({
      path: "/Projects/spec.md",
      name: "spec.md",
      content: "# Initial",
      etag: "etag-1",
      draft: null,
    });
    mocks.saveMarkdownFile.mockRejectedValue({
      code: "not_found",
      title: "Item not found",
      message: "Referenced file moved",
      recoveryHint: null,
      technicalDetails: null,
    });
    mocks.saveMarkdownDraft.mockRejectedValue({
      code: "draft_storage_unavailable",
      title: "Local draft storage unavailable",
      message: "Draft failed",
      recoveryHint: null,
      technicalDetails: null,
    });

    const mdItem: FileItemView_Serialize = {
      ...makeItem("9981", "/Projects/spec.md"),
      previewKind: "markdown",
      editable: true,
    };
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <FilePreviewPane
          item={mdItem}
          expectedFileId="9981"
          expanded={false}
          onToggleExpand={() => {}}
          onClose={onClose}
          onRefreshFolder={() => {}}
        />,
      );
    });

    // Wait for lazy MarkdownEditor suspense boundary to resolve.
    await act(async () => {
      await Promise.resolve();
    });

    const rawBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Raw Markdown mode"]',
    );
    expect(rawBtn).not.toBeNull();
    await act(async () => {
      rawBtn!.click();
    });
    const textarea = host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Raw Markdown source"]',
    );
    await act(async () => {
      setNativeTextareaValue(textarea!, "# Unsaved edits");
    });

    // Trigger save failure + draft persistence failure.
    const saveBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Save note"]',
    );
    await act(async () => {
      saveBtn!.click();
    });

    // Clicking Close preview must NOT close immediately; it must warn the user first.
    const closeBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Close preview"]',
    );
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn!.click();
    });
    expect(onClose).not.toHaveBeenCalled();

    const confirmBanner = host.querySelector<HTMLElement>(
      '[role="alert"][aria-label="Confirm closing unsaved note"]',
    );
    expect(confirmBanner).not.toBeNull();
    expect(confirmBanner!.textContent).toContain("Local draft storage failed");

    // Confirming Discard & close invokes onClose.
    const discardBtn = Array.from(confirmBanner!.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Discard & close"),
    );
    expect(discardBtn).toBeDefined();
    await act(async () => {
      discardBtn!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
