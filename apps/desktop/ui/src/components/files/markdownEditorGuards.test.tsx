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

  it("does not overwrite a newer draft when a stale save resolves after unmount", async () => {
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
      setNativeTextareaValue(textarea!, "# Edit A");
    });

    const saveBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Save note"]',
    );
    await act(async () => {
      saveBtn!.click();
    });

    // Type Edit B while save(A) is in flight, then unmount (flushes B once on unmount).
    await act(async () => {
      setNativeTextareaValue(textarea!, "# Edit B");
    });
    mocks.saveMarkdownDraft.mockClear();
    await act(async () => {
      root.render(<div />);
    });
    expect(mocks.saveMarkdownDraft).toHaveBeenCalledTimes(1);
    expect(mocks.saveMarkdownDraft).toHaveBeenCalledWith(
      "/Projects/spec.md",
      "# Edit B",
      "etag-1",
      "9981",
    );

    // Suppose the user reopened the note and saved newer draft C before save(A) resolved.
    // Resolving the stale unmounted save(A) must NOT overwrite C with B.
    mocks.saveMarkdownDraft.mockClear();
    await act(async () => {
      resolveSave({ path: "/Projects/spec.md", etag: "etag-2" });
    });

    expect(mocks.saveMarkdownDraft).not.toHaveBeenCalled();
  });

  it("disables editing after a failed document load so edits cannot be silently discarded", async () => {
    mocks.readMarkdownFile.mockRejectedValue({
      code: "network",
      title: "Connection error",
      message: "Could not load document",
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

    // Editable textarea must NOT be rendered when the document failed to load.
    expect(
      host.querySelector('textarea[aria-label="Raw Markdown source"]'),
    ).toBeNull();
    expect(host.textContent).toContain(
      "Editing is disabled until this document loads successfully.",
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

  it("awaits confirmed draft flush before closing when leaving before the 800ms debounce", async () => {
    mocks.readMarkdownFile.mockResolvedValue({
      path: "/Projects/spec.md",
      name: "spec.md",
      content: "# Initial",
      etag: "etag-1",
      draft: null,
    });
    mocks.saveMarkdownDraft.mockRejectedValueOnce({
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
    await act(async () => {
      await Promise.resolve();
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
      setNativeTextareaValue(textarea!, "# Quick unsaved edit before debounce");
    });

    // Click Close immediately (before the 800ms debounce has ever attempted draft persistence).
    const closeBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Close preview"]',
    );
    await act(async () => {
      closeBtn!.click();
    });
    expect(onClose).not.toHaveBeenCalled();

    const confirmBanner = host.querySelector<HTMLElement>(
      '[role="alert"][aria-label="Confirm closing unsaved note"]',
    );
    expect(confirmBanner).not.toBeNull();
    const keepDraftCloseBtn = Array.from(
      confirmBanner!.querySelectorAll("button"),
    ).find((b) => b.textContent?.includes("Close & keep draft"));
    expect(keepDraftCloseBtn).toBeDefined();

    // Clicking "Close & keep draft" must await saveMarkdownDraft; when it fails,
    // close is aborted and the banner switches to explicit Discard & close.
    await act(async () => {
      keepDraftCloseBtn!.click();
    });
    expect(mocks.saveMarkdownDraft).toHaveBeenCalledWith(
      "/Projects/spec.md",
      "# Quick unsaved edit before debounce",
      "etag-1",
      "9981",
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(confirmBanner!.textContent).toContain("Local draft storage failed");

    const discardBtn = Array.from(confirmBanner!.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Discard & close"),
    );
    expect(discardBtn).toBeDefined();
    await act(async () => {
      discardBtn!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("aborts conflict reload and preserves newer edits typed while pre-reload draft save is pending", async () => {
    let resolveReloadDraft!: () => void;
    mocks.readMarkdownFile.mockResolvedValue({
      path: "/Projects/spec.md",
      name: "spec.md",
      content: "# Initial",
      etag: "etag-1",
      draft: null,
    });
    mocks.saveMarkdownFile.mockRejectedValue({
      code: "conflict",
      title: "Conflict",
      message: "Remote file changed",
      recoveryHint: null,
      technicalDetails: null,
    });
    // First draft save (on conflict) resolves immediately; second (pre-reload) stays pending.
    mocks.saveMarkdownDraft
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveReloadDraft = resolve;
          }),
      )
      .mockResolvedValue(undefined);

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
      setNativeTextareaValue(textarea!, "# Conflict edit 1");
    });

    // Trigger HTTP 412 conflict banner.
    const saveBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Save note"]',
    );
    await act(async () => {
      saveBtn!.click();
    });
    expect(mocks.readMarkdownFile).toHaveBeenCalledTimes(1);

    const conflictAlert = host.querySelector<HTMLElement>(
      '[role="alert"][aria-label="Remote file conflict"]',
    );
    expect(conflictAlert).not.toBeNull();
    const reloadBtn = Array.from(conflictAlert!.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Reload"),
    );
    expect(reloadBtn).toBeDefined();

    // Start Reload latest (pre-reload saveMarkdownDraft is now pending).
    await act(async () => {
      reloadBtn!.click();
    });

    // User types newer text while pre-reload draft save is still pending.
    await act(async () => {
      setNativeTextareaValue(textarea!, "# Conflict edit 1 + concurrent edit 2");
    });

    // Resolve pre-reload draft save; reload MUST abort instead of wiping concurrent edit 2.
    await act(async () => {
      resolveReloadDraft();
    });

    expect(mocks.readMarkdownFile).toHaveBeenCalledTimes(1);
    expect(textarea!.value).toBe("# Conflict edit 1 + concurrent edit 2");
    expect(mocks.saveMarkdownDraft).toHaveBeenLastCalledWith(
      "/Projects/spec.md",
      "# Conflict edit 1 + concurrent edit 2",
      "etag-1",
      "9981",
    );
  });

  it("ignores stale deferred close flush after cancellation and target switch to another file", async () => {
    let resolveFlushA!: () => void;
    mocks.readMarkdownFile.mockImplementation((p: string) =>
      Promise.resolve({
        path: p,
        name: p.split("/").pop() ?? "doc.md",
        content: `# Content of ${p}`,
        etag: p.includes("a.md") ? "etag-a" : "etag-b",
        draft: null,
      }),
    );
    // Use mockImplementationOnce so unmount cleanup cannot overwrite resolveFlushA.
    mocks.saveMarkdownDraft.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFlushA = resolve;
        }),
    );

    const itemA: FileItemView_Serialize = {
      ...makeItem("101", "/Projects/a.md"),
      previewKind: "markdown",
      editable: true,
    };
    const itemB: FileItemView_Serialize = {
      ...makeItem("202", "/Projects/b.md"),
      previewKind: "markdown",
      editable: true,
    };
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <FilePreviewPane
          item={itemA}
          expectedFileId="101"
          expanded={false}
          onToggleExpand={() => {}}
          onClose={onClose}
          onRefreshFolder={() => {}}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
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
      setNativeTextareaValue(textarea!, "# Unsaved A");
    });

    // Click Close -> opens standalone close confirmation, then click "Close & keep draft" (flush stays pending).
    const closeBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Close preview"]',
    );
    await act(async () => {
      closeBtn!.click();
    });
    const confirmBanner = host.querySelector<HTMLElement>(
      '[role="alert"][aria-label="Confirm closing unsaved note"]',
    );
    expect(confirmBanner).not.toBeNull();
    const confirmCloseBtn = Array.from(
      confirmBanner!.querySelectorAll("button"),
    ).find((b) => b.textContent?.includes("Close & keep draft"));
    await act(async () => {
      confirmCloseBtn!.click();
    });

    // Cancel via "Keep editing" and switch the unkeyed pane to File B while A's flush is still pending.
    const keepEditingBtn = Array.from(
      confirmBanner!.querySelectorAll("button"),
    ).find((b) => b.textContent?.includes("Keep editing"));
    expect(keepEditingBtn).toBeDefined();
    await act(async () => {
      keepEditingBtn!.click();
    });
    await act(async () => {
      root.render(
        <FilePreviewPane
          item={itemB}
          expectedFileId="202"
          expanded={false}
          onToggleExpand={() => {}}
          onClose={onClose}
          onRefreshFolder={() => {}}
        />,
      );
    });

    // Resolving A's stale flush MUST NOT invoke onClose on B.
    await act(async () => {
      resolveFlushA();
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("serializes per-draft writes so a slow earlier flush A cannot overwrite a newer flush B", async () => {
    const storedDrafts = new Map<string, string>();
    let releaseWriteA!: () => void;
    let firstWrite = true;

    mocks.readMarkdownFile.mockResolvedValue({
      path: "/Projects/spec.md",
      name: "spec.md",
      content: "# Initial",
      etag: "etag-1",
      draft: null,
    });
    mocks.saveMarkdownDraft.mockImplementation(
      (p: string, content: string, _etag: string | null, fileId: string | null) => {
        const key = fileId ? `file-id:${fileId}` : `path:${p}`;
        if (firstWrite) {
          firstWrite = false;
          return new Promise<void>((resolve) => {
            releaseWriteA = () => {
              storedDrafts.set(key, content);
              resolve();
            };
          });
        }
        storedDrafts.set(key, content);
        return Promise.resolve();
      },
    );

    let flushRef: (() => Promise<boolean>) | null = null;
    await act(async () => {
      root.render(
        <MarkdownEditor
          path="/Projects/spec.md"
          expectedFileId="9981"
          onRegisterFlushDraft={(fn) => {
            flushRef = fn;
          }}
        />,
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

    // Edit A and initiate flush A (stays pending).
    await act(async () => {
      setNativeTextareaValue(textarea!, "# Draft A");
    });
    const flushAPromise = flushRef!();

    // User cancels leave, edits B, initiates flush B, and unmounts before A completes.
    await act(async () => {
      setNativeTextareaValue(textarea!, "# Draft B");
    });
    const flushBPromise = flushRef!();
    await act(async () => {
      root.render(<div />);
    });

    // Now A's slow write completes; B's serialized write runs AFTER A, so final stored draft is B.
    await act(async () => {
      releaseWriteA();
      await Promise.all([flushAPromise, flushBPromise]);
    });

    expect(storedDrafts.get("file-id:9981")).toBe("# Draft B");
  });

  it("awaits pending draft mutations before reading recovery state on remount so Restore never overwrites newer edits", async () => {
    const storedDrafts = new Map<string, { content: string; baseEtag: string | null }>();
    let releaseWriteA!: () => void;
    let firstWrite = true;

    mocks.saveMarkdownDraft.mockImplementation(
      (p: string, content: string, baseEtag: string | null, fileId: string | null) => {
        const key = fileId ? `file-id:${fileId}` : `path:${p}`;
        if (firstWrite) {
          firstWrite = false;
          return new Promise<void>((resolve) => {
            releaseWriteA = () => {
              storedDrafts.set(key, { content, baseEtag });
              resolve();
            };
          });
        }
        storedDrafts.set(key, { content, baseEtag });
        return Promise.resolve();
      },
    );
    mocks.readMarkdownFile.mockImplementation((p: string, fileId: string | null) => {
      const key = fileId ? `file-id:${fileId}` : `path:${p}`;
      const existing = storedDrafts.get(key);
      return Promise.resolve({
        path: p,
        name: "spec.md",
        content: "# Initial",
        etag: "etag-1",
        draft: existing
          ? {
              path: p,
              content: existing.content,
              baseEtag: existing.baseEtag,
              updatedAtMs: 1700000000000,
            }
          : null,
      });
    });

    let flushRef: (() => Promise<boolean>) | null = null;
    await act(async () => {
      root.render(
        <MarkdownEditor
          key="mount-1"
          path="/Projects/spec.md"
          expectedFileId="9981"
          onRegisterFlushDraft={(fn) => {
            flushRef = fn;
          }}
        />,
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

    // Flush A remains pending; user edits B and unmounts (queuing B behind A).
    await act(async () => {
      setNativeTextareaValue(textarea!, "# Draft A");
    });
    const flushAPromise = flushRef!();
    await act(async () => {
      setNativeTextareaValue(textarea!, "# Draft B");
    });
    await act(async () => {
      root.render(<div />);
    });

    // Remount immediately while A is still pending: readMarkdownFile MUST wait for A -> B.
    mocks.readMarkdownFile.mockClear();
    await act(async () => {
      root.render(
        <MarkdownEditor
          key="mount-2"
          path="/Projects/spec.md"
          expectedFileId="9981"
        />,
      );
    });
    expect(mocks.readMarkdownFile).not.toHaveBeenCalled();

    // Release A so A -> B completes, then remount reads B (not A).
    await act(async () => {
      releaseWriteA();
      await flushAPromise;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.readMarkdownFile).toHaveBeenCalledTimes(1);
    expect(storedDrafts.get("file-id:9981")?.content).toBe("# Draft B");

    // Restoring the displayed draft must restore B (never A) and leave storage at B.
    const restoreBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Restore",
    );
    expect(restoreBtn).toBeDefined();
    await act(async () => {
      restoreBtn!.click();
    });
    const rawBtn2 = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Raw Markdown mode"]',
    );
    await act(async () => {
      rawBtn2!.click();
    });
    const textarea2 = host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Raw Markdown source"]',
    );
    expect(textarea2!.value).toBe("# Draft B");
    expect(storedDrafts.get("file-id:9981")?.content).toBe("# Draft B");
  });

  it("prevents remote Save and Save copy from resurrecting stale pending or queued drafts", async () => {
    for (const mode of ["save", "copy"] as const) {
      const storedDrafts = new Map<string, { content: string; baseEtag: string | null }>();
      let releaseWriteA!: () => void;
      let firstWrite = true;
      let serverContent = "# Initial";
      let serverEtag = "etag-1";

      mocks.saveMarkdownDraft.mockReset();
      mocks.discardMarkdownDraft.mockReset();
      mocks.readMarkdownFile.mockReset();
      mocks.saveMarkdownFile.mockReset();
      mocks.saveMarkdownCopy.mockReset();

      mocks.saveMarkdownDraft.mockImplementation(
        (p: string, content: string, baseEtag: string | null, fileId: string | null) => {
          const key = fileId ? `file-id:${fileId}` : `path:${p}`;
          if (firstWrite) {
            firstWrite = false;
            return new Promise<void>((resolve) => {
              releaseWriteA = () => {
                storedDrafts.set(key, { content, baseEtag });
                resolve();
              };
            });
          }
          storedDrafts.set(key, { content, baseEtag });
          return Promise.resolve();
        },
      );
      mocks.discardMarkdownDraft.mockImplementation(
        (p: string, fileId: string | null) => {
          const key = fileId ? `file-id:${fileId}` : `path:${p}`;
          storedDrafts.delete(key);
          return Promise.resolve();
        },
      );
      mocks.readMarkdownFile.mockImplementation(
        (p: string, fileId: string | null) => {
          const key = fileId ? `file-id:${fileId}` : `path:${p}`;
          const existing = storedDrafts.get(key);
          return Promise.resolve({
            path: p,
            name: "spec.md",
            content: serverContent,
            etag: serverEtag,
            draft: existing
              ? {
                  path: p,
                  content: existing.content,
                  baseEtag: existing.baseEtag,
                  updatedAtMs: 1700000000000,
                }
              : null,
          });
        },
      );
      mocks.saveMarkdownFile.mockImplementation(
        (p: string, content: string, _etag: string | null, _force: boolean, fileId: string | null) => {
          if (mode === "copy") {
            return Promise.reject({
              code: "conflict",
              title: "Conflict",
              message: "Remote updated",
              recoveryHint: null,
              technicalDetails: null,
            });
          }
          const key = fileId ? `file-id:${fileId}` : `path:${p}`;
          serverContent = content;
          serverEtag = "etag-2";
          storedDrafts.delete(key);
          return Promise.resolve({ path: p, etag: serverEtag });
        },
      );
      mocks.saveMarkdownCopy.mockImplementation(
        (p: string, _content: string, fileId: string | null) => {
          const key = fileId ? `file-id:${fileId}` : `path:${p}`;
          storedDrafts.delete(key);
          return Promise.resolve({
            path: "/Projects/spec (copy).md",
            etag: "etag-copy",
          });
        },
      );

      let flushRef: (() => Promise<boolean>) | null = null;
      await act(async () => {
        root.render(
          <MarkdownEditor
            key={`run-${mode}-1`}
            path="/Projects/spec.md"
            expectedFileId="9981"
            onRegisterFlushDraft={(fn) => {
              flushRef = fn;
            }}
          />,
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

      // Enqueue pending A and queued B before remote save/copy of C.
      await act(async () => {
        setNativeTextareaValue(textarea!, "# Draft A");
      });
      const flushAPromise = flushRef!();
      await act(async () => {
        setNativeTextareaValue(textarea!, "# Draft B");
      });
      const flushBPromise = flushRef!();

      // Edit to C and execute remote Save (or trigger conflict -> Save copy).
      await act(async () => {
        setNativeTextareaValue(textarea!, "# Final C");
      });
      const saveBtn = host.querySelector<HTMLButtonElement>(
        'button[aria-label="Save note"]',
      );
      if (mode === "save") {
        await act(async () => {
          saveBtn!.click();
        });
      } else {
        // Trigger conflict panel (without blocking on pending draft queue).
        // Let's release A after clicking Save copy; first open conflict banner by clicking Save.
        // Note: on conflict, handleSave awaits saveMarkdownDraftSerialized before opening conflictOpen,
        // so we trigger Save copy via identity mismatch or release A only after queuing B & C.
        // Instead, trigger conflict with fast first save, then enqueue pending A & queued B while conflict banner is open, then click Save copy!
        releaseWriteA();
        await act(async () => {
          await Promise.all([flushAPromise, flushBPromise]);
        });
        await act(async () => {
          saveBtn!.click();
        });
        // Now conflict banner is open; queue a new pending A2 + queued B2 before clicking Save copy!
        firstWrite = true;
        await act(async () => {
          setNativeTextareaValue(textarea!, "# Copy Draft A");
        });
        const copyFlushA = flushRef!();
        await act(async () => {
          setNativeTextareaValue(textarea!, "# Copy Draft B");
        });
        const copyFlushB = flushRef!();
        await act(async () => {
          setNativeTextareaValue(textarea!, "# Copy Final C");
        });
        const saveCopyBtn = Array.from(host.querySelectorAll("button")).find(
          (b) => b.textContent?.includes("Save copy"),
        );
        expect(saveCopyBtn).toBeDefined();
        await act(async () => {
          saveCopyBtn!.click();
        });
        await act(async () => {
          releaseWriteA();
          await Promise.all([copyFlushA, copyFlushB]);
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(storedDrafts.has("file-id:9981")).toBe(false);

        // Reopening after Save copy MUST NOT show a resurrected recovery draft banner.
        await act(async () => {
          root.render(
            <MarkdownEditor
              key={`run-${mode}-2`}
              path="/Projects/spec.md"
              expectedFileId="9981"
            />,
          );
        });
        await act(async () => {
          await Promise.resolve();
        });
        expect(host.textContent).not.toContain("Unsaved local draft found");
        continue;
      }

      // Release A after remote Save C succeeded: B MUST be skipped and A cleaned up.
      await act(async () => {
        releaseWriteA();
        await Promise.all([flushAPromise, flushBPromise]);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(storedDrafts.has("file-id:9981")).toBe(false);

      // Reopening MUST NOT show a resurrected recovery draft banner.
      await act(async () => {
        root.render(
          <MarkdownEditor
            key={`run-${mode}-2`}
            path="/Projects/spec.md"
            expectedFileId="9981"
          />,
        );
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(host.textContent).not.toContain("Unsaved local draft found");
    }
  });

  it("cleans up obsolete drafts drained mid-save AND mid-save 800ms debounce writes for both Save and Save copy", async () => {
    for (const mode of ["save", "copy"] as const) {
      // Scenario A: debounced queue (A -> B) drains while deferred remote Save/Save copy of C is still in flight.
      vi.useFakeTimers();
      try {
        const storedDrafts = new Map<
          string,
          { content: string; baseEtag: string | null; updatedAtMs: number }
        >();
        let clock = 1000;
        let releaseWriteA!: () => void;
        let resolveRemote!: () => void;
        let holdNextDraft = false;

        mocks.saveMarkdownDraft.mockReset();
        mocks.discardMarkdownDraft.mockReset();
        mocks.readMarkdownFile.mockReset();
        mocks.saveMarkdownFile.mockReset();
        mocks.saveMarkdownCopy.mockReset();

        mocks.saveMarkdownDraft.mockImplementation(
          (
            p: string,
            content: string,
            baseEtag: string | null,
            fileId: string | null,
          ) => {
            const key = fileId ? `file-id:${fileId}` : `path:${p}`;
            if (holdNextDraft) {
              holdNextDraft = false;
              return new Promise<void>((resolve) => {
                releaseWriteA = () => {
                  clock += 10;
                  storedDrafts.set(key, {
                    content,
                    baseEtag,
                    updatedAtMs: clock,
                  });
                  resolve();
                };
              });
            }
            clock += 10;
            storedDrafts.set(key, { content, baseEtag, updatedAtMs: clock });
            return Promise.resolve();
          },
        );
        mocks.discardMarkdownDraft.mockImplementation(
          (p: string, fileId: string | null) => {
            const key = fileId ? `file-id:${fileId}` : `path:${p}`;
            storedDrafts.delete(key);
            return Promise.resolve();
          },
        );
        mocks.readMarkdownFile.mockImplementation(
          (p: string, fileId: string | null) => {
            const key = fileId ? `file-id:${fileId}` : `path:${p}`;
            const existing = storedDrafts.get(key);
            return Promise.resolve({
              path: p,
              name: "spec.md",
              content: "# Server",
              etag: "etag-1",
              draft: existing
                ? {
                    path: p,
                    content: existing.content,
                    baseEtag: existing.baseEtag,
                    updatedAtMs: existing.updatedAtMs,
                  }
                : null,
            });
          },
        );
        mocks.saveMarkdownFile.mockImplementation(
          (
            p: string,
            content: string,
            _etag: string | null,
            _force: boolean,
            fileId: string | null,
          ) => {
            if (mode === "copy") {
              return Promise.reject({
                code: "conflict",
                title: "Conflict",
                message: "Remote updated",
                recoveryHint: null,
                technicalDetails: null,
              });
            }
            const saveStartedAt = clock;
            const key = fileId ? `file-id:${fileId}` : `path:${p}`;
            return new Promise<{ path: string; etag: string }>((resolve) => {
              resolveRemote = () => {
                // Simulate cache.rs SQLite predicate: preserves draft written after saveStartedAt with different content.
                const cur = storedDrafts.get(key);
                if (
                  cur &&
                  (cur.content === content || cur.updatedAtMs < saveStartedAt)
                ) {
                  storedDrafts.delete(key);
                } else if (cur && cur.baseEtag === "etag-1") {
                  cur.baseEtag = "etag-2";
                }
                resolve({ path: p, etag: "etag-2" });
              };
            });
          },
        );
        mocks.saveMarkdownCopy.mockImplementation(
          (p: string, content: string, fileId: string | null) => {
            const saveStartedAt = clock;
            const key = fileId ? `file-id:${fileId}` : `path:${p}`;
            return new Promise<{ path: string; etag: string }>((resolve) => {
              resolveRemote = () => {
                const cur = storedDrafts.get(key);
                if (
                  cur &&
                  (cur.content === content || cur.updatedAtMs < saveStartedAt)
                ) {
                  storedDrafts.delete(key);
                }
                resolve({
                  path: "/Projects/spec (copy).md",
                  etag: "etag-copy",
                });
              };
            });
          },
        );

        await act(async () => {
          root.render(
            <MarkdownEditor
              key={`drain-${mode}-1`}
              path="/Projects/spec.md"
              expectedFileId={`drain-${mode}`}
            />,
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

        if (mode === "copy") {
          await act(async () => {
            setNativeTextareaValue(textarea!, "# Trigger conflict");
          });
          const saveBtn = host.querySelector<HTMLButtonElement>(
            'button[aria-label="Save note"]',
          );
          await act(async () => {
            saveBtn!.click();
          });
        }

        // Fire debounced A (held pending) and debounced B (queued behind A), then edit C and start deferred Save/Save copy C.
        holdNextDraft = true;
        await act(async () => {
          setNativeTextareaValue(textarea!, "# Drained A");
        });
        await act(async () => {
          vi.advanceTimersByTime(850);
        });
        await act(async () => {
          setNativeTextareaValue(textarea!, "# Drained B");
        });
        await act(async () => {
          vi.advanceTimersByTime(850);
        });
        await act(async () => {
          setNativeTextareaValue(textarea!, "# Saved C");
        });

        const triggerBtn =
          mode === "save"
            ? host.querySelector<HTMLButtonElement>(
                'button[aria-label="Save note"]',
              )
            : Array.from(host.querySelectorAll("button")).find((b) =>
                b.textContent?.includes("Save copy"),
              );
        expect(triggerBtn).toBeTruthy();
        await act(async () => {
          triggerBtn!.click();
        });

        // Drain A -> B completely BEFORE remote Save/Save copy resolves (queue is now empty and SQLite holds "# Drained B").
        await act(async () => {
          releaseWriteA();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(storedDrafts.get(`file-id:drain-${mode}`)?.content).toBe(
          "# Drained B",
        );

        // Now resolve remote Save/Save copy C: post-save cleanup MUST remove obsolete B.
        await act(async () => {
          resolveRemote();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(storedDrafts.has(`file-id:drain-${mode}`)).toBe(false);

        // Reopen and verify no recovery prompt appears.
        await act(async () => {
          root.render(
            <MarkdownEditor
              key={`drain-${mode}-2`}
              path="/Projects/spec.md"
              expectedFileId={`drain-${mode}`}
            />,
          );
        });
        await act(async () => {
          await Promise.resolve();
        });
        expect(host.textContent).not.toContain("Unsaved local draft found");
      } finally {
        vi.useRealTimers();
      }

      // Scenario B: 800ms debounce fires AFTER remote Save/Save copy C starts, and finishes AFTER save succeeds.
      vi.useFakeTimers();
      try {
        const storedDrafts = new Map<string, string>();
        let resolveRemote!: () => void;
        let releaseDebounceDraft!: () => void;
        let holdDebounceDraft = false;

        mocks.saveMarkdownDraft.mockReset();
        mocks.discardMarkdownDraft.mockReset();
        mocks.readMarkdownFile.mockReset();
        mocks.saveMarkdownFile.mockReset();
        mocks.saveMarkdownCopy.mockReset();

        mocks.saveMarkdownDraft.mockImplementation(
          (
            p: string,
            content: string,
            _baseEtag: string | null,
            fileId: string | null,
          ) => {
            const key = fileId ? `file-id:${fileId}` : `path:${p}`;
            if (holdDebounceDraft) {
              holdDebounceDraft = false;
              return new Promise<void>((resolve) => {
                releaseDebounceDraft = () => {
                  storedDrafts.set(key, content);
                  resolve();
                };
              });
            }
            storedDrafts.set(key, content);
            return Promise.resolve();
          },
        );
        mocks.discardMarkdownDraft.mockImplementation(
          (p: string, fileId: string | null) => {
            const key = fileId ? `file-id:${fileId}` : `path:${p}`;
            storedDrafts.delete(key);
            return Promise.resolve();
          },
        );
        mocks.readMarkdownFile.mockImplementation(
          (p: string, fileId: string | null) => {
            const key = fileId ? `file-id:${fileId}` : `path:${p}`;
            const existing = storedDrafts.get(key);
            return Promise.resolve({
              path: p,
              name: "spec.md",
              content: "# Server",
              etag: "etag-1",
              draft: existing
                ? {
                    path: p,
                    content: existing,
                    baseEtag: "etag-1",
                    updatedAtMs: 1700000000000,
                  }
                : null,
            });
          },
        );
        mocks.saveMarkdownFile.mockImplementation((p: string) => {
          if (mode === "copy") {
            return Promise.reject({
              code: "conflict",
              title: "Conflict",
              message: "Remote updated",
              recoveryHint: null,
              technicalDetails: null,
            });
          }
          return new Promise<{ path: string; etag: string }>((resolve) => {
            resolveRemote = () => resolve({ path: p, etag: "etag-2" });
          });
        });
        mocks.saveMarkdownCopy.mockImplementation(
          () =>
            new Promise<{ path: string; etag: string }>((resolve) => {
              resolveRemote = () =>
                resolve({
                  path: "/Projects/spec (copy).md",
                  etag: "etag-copy",
                });
            }),
        );

        await act(async () => {
          root.render(
            <MarkdownEditor
              key={`debounce-${mode}-1`}
              path="/Projects/spec.md"
              expectedFileId={`debounce-${mode}`}
            />,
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

        if (mode === "copy") {
          await act(async () => {
            setNativeTextareaValue(textarea!, "# Trigger conflict");
          });
          const saveBtn = host.querySelector<HTMLButtonElement>(
            'button[aria-label="Save note"]',
          );
          await act(async () => {
            saveBtn!.click();
          });
        }

        await act(async () => {
          setNativeTextareaValue(textarea!, "# Debounced Final C");
        });

        // Start deferred remote Save / Save copy BEFORE the 800ms debounce fires.
        const triggerBtn =
          mode === "save"
            ? host.querySelector<HTMLButtonElement>(
                'button[aria-label="Save note"]',
              )
            : Array.from(host.querySelectorAll("button")).find((b) =>
                b.textContent?.includes("Save copy"),
              );
        expect(triggerBtn).toBeTruthy();
        await act(async () => {
          triggerBtn!.click();
        });

        // Now advance 800ms while remote Save / Save copy is STILL in flight, holding the debounce write pending.
        holdDebounceDraft = true;
        await act(async () => {
          vi.advanceTimersByTime(850);
        });

        // Resolve remote Save / Save copy BEFORE the debounce write completes, then release the debounce write.
        await act(async () => {
          resolveRemote();
          await Promise.resolve();
        });
        await act(async () => {
          releaseDebounceDraft();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(storedDrafts.has(`file-id:debounce-${mode}`)).toBe(false);

        // Reopen and verify no resurrected draft prompt appears.
        await act(async () => {
          root.render(
            <MarkdownEditor
              key={`debounce-${mode}-2`}
              path="/Projects/spec.md"
              expectedFileId={`debounce-${mode}`}
            />,
          );
        });
        await act(async () => {
          await Promise.resolve();
        });
        expect(host.textContent).not.toContain("Unsaved local draft found");
      } finally {
        vi.useRealTimers();
      }
    }
  });
});
