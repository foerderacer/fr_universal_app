import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  FileItemView_Serialize,
  TalkMessage_Serialize,
  TalkRoom_Serialize,
} from "../bindings/tauri";

const mocks = vi.hoisted(() => ({
  getTalkCapabilities: vi.fn(),
  listTalkRooms: vi.fn(),
  getTalkMessages: vi.fn(),
  getTalkDraft: vi.fn(),
  saveTalkDraft: vi.fn(),
  markTalkRead: vi.fn(),
  startTalkPolling: vi.fn(),
  stopTalkPolling: vi.fn(),
  createTalkRoom: vi.fn(),
  resolveTalkFileReference: vi.fn(),
  readMarkdownFile: vi.fn(),
  saveMarkdownFile: vi.fn(),
  saveMarkdownCopy: vi.fn(),
  saveMarkdownDraft: vi.fn(),
  discardMarkdownDraft: vi.fn(),
  getFilePreview: vi.fn(),
  openFileInNativeApp: vi.fn(),
  getMediaProxyUrl: vi.fn(),
  uploadFileBytes: vi.fn(),
  listFiles: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

vi.mock("../lib/talkClient", () => ({
  getTalkCapabilities: mocks.getTalkCapabilities,
  listTalkRooms: mocks.listTalkRooms,
  getTalkMessages: mocks.getTalkMessages,
  getTalkDraft: mocks.getTalkDraft,
  saveTalkDraft: mocks.saveTalkDraft,
  markTalkRead: mocks.markTalkRead,
  startTalkPolling: mocks.startTalkPolling,
  stopTalkPolling: mocks.stopTalkPolling,
  createTalkRoom: mocks.createTalkRoom,
  resolveTalkFileReference: mocks.resolveTalkFileReference,
  sendTalkMessage: vi.fn(),
  editTalkMessage: vi.fn(),
  deleteTalkMessage: vi.fn(),
  shareTalkFileReference: vi.fn(),
  toggleTalkReaction: vi.fn(),
  toggleTalkRoomFavorite: vi.fn(),
  uploadTalkAttachment: vi.fn(),
}));

vi.mock("../lib/filesClient", () => ({
  listFiles: mocks.listFiles,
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

vi.mock("../lib/workspaceClient", () => ({
  openExternalUrl: vi.fn(),
  formatBytes: (n: number) => `${n} B`,
  toUserFacingError: (err: unknown) =>
    err && typeof err === "object" && "code" in err
      ? err
      : {
          code: "other",
          title: "Error",
          message: String(err),
          recoveryHint: null,
          technicalDetails: null,
        },
}));

vi.mock("@tiptap/react", () => ({
  useEditor: () => null,
  EditorContent: () => null,
}));

import "../components/files/MarkdownEditor";
import { TalkView } from "./TalkView";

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

function setNativeInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

const roomA: TalkRoom_Serialize = {
  token: "room-a",
  name: "engineering",
  displayName: "Engineering",
  roomType: "group",
  description: "",
  unreadMessages: 0,
  unreadMention: false,
  isFavorite: false,
  lastActivity: 1700000000,
  lastMessagePreview: null,
  lastMessageActor: null,
  lastReadMessage: 1,
  readOnly: false,
  canLeave: true,
};

const roomB: TalkRoom_Serialize = {
  token: "room-b",
  name: "new-room",
  displayName: "New Room",
  roomType: "group",
  description: "",
  unreadMessages: 0,
  unreadMention: false,
  isFavorite: false,
  lastActivity: 1700000001,
  lastMessagePreview: null,
  lastMessageActor: null,
  lastReadMessage: null,
  readOnly: false,
  canLeave: true,
};

const fileMsg: TalkMessage_Serialize = {
  id: 10,
  token: "room-a",
  actorType: "users",
  actorId: "alice",
  actorDisplayName: "Alice",
  timestamp: 1700000000,
  message: "{object}",
  messageType: "comment",
  systemMessage: "",
  isReplyable: true,
  deleted: false,
  referenceId: "ref-1",
  parent: null,
  reactions: {},
  reactionsSelf: [],
  fileReference: {
    fileId: "9981",
    name: "spec.md",
    path: "/Projects/spec.md",
    size: 120,
    mimeType: "text/markdown",
    link: null,
  },
};

const resolvedMdItem: FileItemView_Serialize = {
  entry: {
    id: "9981",
    name: "spec.md",
    path: "/Projects/spec.md",
    kind: "file",
    size: 120,
    mimeType: "text/markdown",
    etag: "etag-1",
    modifiedAt: null,
  },
  previewKind: "markdown",
  editable: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  mocks.getTalkCapabilities.mockResolvedValue({
    enabled: true,
    apiVersion: "v4",
    chatV1: true,
    reactions: true,
    editMessages: true,
    deleteMessages: true,
    richObjectSharing: true,
  });
  mocks.listTalkRooms.mockResolvedValue({
    rooms: [roomA],
    fromCache: false,
  });
  mocks.getTalkMessages.mockResolvedValue({
    messages: [fileMsg],
    lastKnownMessageId: 10,
    fromCache: false,
  });
  mocks.getTalkDraft.mockResolvedValue(null);
  mocks.saveTalkDraft.mockResolvedValue(undefined);
  mocks.markTalkRead.mockResolvedValue(undefined);
  mocks.startTalkPolling.mockResolvedValue(undefined);
  mocks.stopTalkPolling.mockResolvedValue(undefined);
  mocks.createTalkRoom.mockResolvedValue(roomB);
  mocks.resolveTalkFileReference.mockResolvedValue(resolvedMdItem);
  mocks.readMarkdownFile.mockResolvedValue({
    path: "/Projects/spec.md",
    name: "spec.md",
    content: "# Initial",
    etag: "etag-1",
    draft: null,
  });
  mocks.saveMarkdownDraft.mockResolvedValue(undefined);
  mocks.discardMarkdownDraft.mockResolvedValue(undefined);
  mocks.getMediaProxyUrl.mockResolvedValue(null);
  mocks.listFiles.mockResolvedValue({
    path: "/",
    items: [],
    fromCache: false,
  });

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

async function openDirtyTalkMarkdownPreview() {
  await act(async () => {
    root.render(
      <TalkView
        isNextcloudConnected={true}
        currentActorId="alice"
        sidebarOpen={true}
        onToggleSidebar={() => {}}
        inspectorOpen={true}
        onToggleInspector={() => {}}
        onSetInspectorOpen={() => {}}
      />,
    );
  });
  // Allow room selection effect + getTalkMessages promise to settle.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  // Click the shared Markdown file card in chat.
  const fileCardBtn = Array.from(host.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("spec.md"),
  );
  expect(fileCardBtn).toBeDefined();
  await act(async () => {
    fileCardBtn!.click();
  });
  // Allow lazy MarkdownEditor Suspense boundary and readMarkdownFile to resolve.
  await act(async () => {
    await Promise.resolve();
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
  expect(textarea).not.toBeNull();
  await act(async () => {
    setNativeTextareaValue(textarea!, "# Unsaved chat doc edit");
  });
}

describe("TalkView expanded preview and navigation draft guards", () => {
  it("renders confirmation outside hidden main canvas when closing expanded preview and requires confirmed flush", async () => {
    mocks.saveMarkdownDraft.mockRejectedValueOnce({
      code: "draft_storage_unavailable",
      title: "Local draft storage unavailable",
      message: "Draft storage failed",
      recoveryHint: null,
      technicalDetails: null,
    });

    await openDirtyTalkMarkdownPreview();

    // Expand the preview drawer so <main> becomes hidden.
    const expandBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Expand preview"]',
    );
    expect(expandBtn).not.toBeNull();
    await act(async () => {
      expandBtn!.click();
    });

    const mainEl = host.querySelector<HTMLElement>("main#fr-main-content");
    expect(mainEl).not.toBeNull();
    expect(mainEl!.className).toContain("hidden");

    // Click Close preview while expanded (before 800ms debounce).
    const closeBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Close preview"]',
    );
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn!.click();
    });

    // Confirmation banner MUST be rendered outside the hidden <main> element.
    const confirmBanner = host.querySelector<HTMLElement>(
      '[role="alert"][aria-label="Confirm leaving unsaved note"]',
    );
    expect(confirmBanner).not.toBeNull();
    expect(mainEl!.contains(confirmBanner)).toBe(false);

    // Clicking "Leave & keep draft" awaits saveMarkdownDraft; on failure, preview stays open
    // and banner switches to explicit Discard & leave.
    const leaveBtn = Array.from(confirmBanner!.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Leave & keep draft"),
    );
    expect(leaveBtn).toBeDefined();
    await act(async () => {
      leaveBtn!.click();
    });

    expect(
      host.querySelector('textarea[aria-label="Raw Markdown source"]'),
    ).not.toBeNull();
    expect(confirmBanner!.textContent).toContain("Local draft storage failed");

    // Explicitly clicking "Discard & leave" closes the preview.
    const discardBtn = Array.from(
      confirmBanner!.querySelectorAll("button"),
    ).find((b) => b.textContent?.includes("Discard & leave"));
    expect(discardBtn).toBeDefined();
    await act(async () => {
      discardBtn!.click();
    });
    expect(
      host.querySelector('textarea[aria-label="Raw Markdown source"]'),
    ).toBeNull();
  });

  it("guards room creation instead of unmounting a dirty Markdown preview", async () => {
    await openDirtyTalkMarkdownPreview();

    // Open New conversation modal.
    const newRoomBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="New conversation"]',
    );
    expect(newRoomBtn).not.toBeNull();
    await act(async () => {
      newRoomBtn!.click();
    });

    const dialog = document.body.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="New Talk Conversation"]',
    );
    expect(dialog).not.toBeNull();
    const nameInput = dialog!.querySelector<HTMLInputElement>("#talk-room-name");
    expect(nameInput).not.toBeNull();
    await act(async () => {
      setNativeInputValue(nameInput!, "New Room");
    });

    const form = nameInput!.closest("form");
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });

    // Room creation MUST NOT immediately switch rooms / unmount the dirty preview.
    expect(mocks.createTalkRoom).toHaveBeenCalledTimes(1);
    expect(
      host.querySelector('textarea[aria-label="Raw Markdown source"]'),
    ).not.toBeNull();
    const confirmBanner = host.querySelector<HTMLElement>(
      '[role="alert"][aria-label="Confirm leaving unsaved note"]',
    );
    expect(confirmBanner).not.toBeNull();

    // Confirming "Leave & keep draft" flushes the draft and completes the room switch.
    const leaveBtn = Array.from(confirmBanner!.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Leave & keep draft"),
    );
    expect(leaveBtn).toBeDefined();
    await act(async () => {
      leaveBtn!.click();
    });

    expect(mocks.saveMarkdownDraft).toHaveBeenCalledWith(
      "/Projects/spec.md",
      "# Unsaved chat doc edit",
      "etag-1",
      "9981",
    );
    expect(
      host.querySelector('textarea[aria-label="Raw Markdown source"]'),
    ).toBeNull();
  });

  it("guards refresh-driven room disappearance and disabled capabilities instead of unmounting a dirty preview", async () => {
    await openDirtyTalkMarkdownPreview();

    // Refresh returns only roomB (roomA disappeared): must guard instead of auto-switching.
    mocks.listTalkRooms.mockResolvedValueOnce({
      rooms: [roomB],
      fromCache: false,
    });
    const refreshBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh conversations"]',
    );
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      host.querySelector('textarea[aria-label="Raw Markdown source"]'),
    ).not.toBeNull();
    let confirmBanner = host.querySelector<HTMLElement>(
      '[role="alert"][aria-label="Confirm leaving unsaved note"]',
    );
    expect(confirmBanner).not.toBeNull();

    // Dismiss banner ("Stay") and test disabled-capabilities refresh transition.
    const stayBtn = Array.from(confirmBanner!.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Stay"),
    );
    expect(stayBtn).toBeDefined();
    await act(async () => {
      stayBtn!.click();
    });

    mocks.getTalkCapabilities.mockResolvedValueOnce({
      enabled: false,
      apiVersion: "v4",
      chatV1: false,
      reactions: false,
      editMessages: false,
      deleteMessages: false,
      richObjectSharing: false,
    });
    await act(async () => {
      refreshBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Dirty preview MUST stay mounted behind the confirmation banner even when Talk reports disabled.
    expect(
      host.querySelector('textarea[aria-label="Raw Markdown source"]'),
    ).not.toBeNull();
    confirmBanner = host.querySelector<HTMLElement>(
      '[role="alert"][aria-label="Confirm leaving unsaved note"]',
    );
    expect(confirmBanner).not.toBeNull();

    // Dismiss banner, refresh to an empty room list, and confirm leaving:
    // confirming navigation with zero rooms MUST flush the draft AND unmount the old preview.
    const stayAfterDisabled = Array.from(
      confirmBanner!.querySelectorAll("button"),
    ).find((b) => b.textContent?.includes("Stay"));
    expect(stayAfterDisabled).toBeDefined();
    await act(async () => {
      stayAfterDisabled!.click();
    });

    mocks.listTalkRooms.mockResolvedValueOnce({
      rooms: [],
      fromCache: false,
    });
    await act(async () => {
      refreshBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    confirmBanner = host.querySelector<HTMLElement>(
      '[role="alert"][aria-label="Confirm leaving unsaved note"]',
    );
    expect(confirmBanner).not.toBeNull();
    const leaveEmptyBtn = Array.from(
      confirmBanner!.querySelectorAll("button"),
    ).find((b) => b.textContent?.includes("Leave & keep draft"));
    expect(leaveEmptyBtn).toBeDefined();
    await act(async () => {
      leaveEmptyBtn!.click();
    });

    expect(mocks.saveMarkdownDraft).toHaveBeenCalledWith(
      "/Projects/spec.md",
      "# Unsaved chat doc edit",
      "etag-1",
      "9981",
    );
    expect(
      host.querySelector('textarea[aria-label="Raw Markdown source"]'),
    ).toBeNull();
  });

  it("cancels Talk navigation confirmation on Escape and ignores stale flush after switching previews in the same room", async () => {
    const fileMsgB: TalkMessage_Serialize = {
      ...fileMsg,
      id: 11,
      referenceId: "ref-2",
      fileReference: {
        fileId: "9982",
        name: "notes.md",
        path: "/Projects/notes.md",
        size: 90,
        mimeType: "text/markdown",
        link: null,
      },
    };
    const resolvedMdItemB: FileItemView_Serialize = {
      entry: {
        id: "9982",
        name: "notes.md",
        path: "/Projects/notes.md",
        kind: "file",
        size: 90,
        mimeType: "text/markdown",
        etag: "etag-b1",
        modifiedAt: null,
      },
      previewKind: "markdown",
      editable: true,
    };

    mocks.getTalkMessages.mockResolvedValue({
      messages: [fileMsg, fileMsgB],
      lastKnownMessageId: 11,
      fromCache: false,
    });
    mocks.resolveTalkFileReference.mockImplementation((fileId: string) =>
      Promise.resolve(fileId === "9982" ? resolvedMdItemB : resolvedMdItem),
    );
    mocks.readMarkdownFile.mockImplementation((p: string) =>
      Promise.resolve(
        p.includes("notes.md")
          ? {
              path: "/Projects/notes.md",
              name: "notes.md",
              content: "# Notes B",
              etag: "etag-b1",
              draft: null,
            }
          : {
              path: "/Projects/spec.md",
              name: "spec.md",
              content: "# Initial",
              etag: "etag-1",
              draft: null,
            },
      ),
    );
    mocks.saveMarkdownFile.mockResolvedValue({
      path: "/Projects/spec.md",
      etag: "etag-2",
    });

    await openDirtyTalkMarkdownPreview();

    // 1) Open close confirmation, focus Stay, and press Escape -> banner MUST dismiss.
    const closeBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Close preview"]',
    );
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      closeBtn!.click();
    });
    let confirmBanner = host.querySelector<HTMLElement>(
      '[role="alert"][aria-label="Confirm leaving unsaved note"]',
    );
    expect(confirmBanner).not.toBeNull();
    const stayBtn = Array.from(confirmBanner!.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Stay"),
    );
    expect(stayBtn).toBeDefined();
    stayBtn!.focus();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(
      host.querySelector(
        '[role="alert"][aria-label="Confirm leaving unsaved note"]',
      ),
    ).toBeNull();
    expect(
      host.querySelector('textarea[aria-label="Raw Markdown source"]'),
    ).not.toBeNull();

    // 2) Defer A's close flush, save A cleanly, open & edit B, then resolve A's stale flush -> B MUST stay open.
    let resolveFlushA!: () => void;
    mocks.saveMarkdownDraft.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFlushA = resolve;
        }),
    );

    await act(async () => {
      closeBtn!.click();
    });
    confirmBanner = host.querySelector<HTMLElement>(
      '[role="alert"][aria-label="Confirm leaving unsaved note"]',
    );
    expect(confirmBanner).not.toBeNull();
    const leaveBtn = Array.from(confirmBanner!.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Leave & keep draft"),
    );
    await act(async () => {
      leaveBtn!.click();
    });

    // Save A while A's close flush is still pending (clears dirty and invalidates A's pending close).
    const saveBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Save note"]',
    );
    await act(async () => {
      saveBtn!.click();
    });

    // Open B in the same room and edit B.
    const fileCardB = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("notes.md"),
    );
    expect(fileCardB).toBeDefined();
    await act(async () => {
      fileCardB!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const rawBtnB = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Raw Markdown mode"]',
    );
    await act(async () => {
      rawBtnB!.click();
    });
    const textareaB = host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Raw Markdown source"]',
    );
    expect(textareaB).not.toBeNull();
    await act(async () => {
      setNativeTextareaValue(textareaB!, "# Unsaved B");
    });

    // Resolving A's stale deferred flush MUST NOT close B.
    await act(async () => {
      resolveFlushA();
    });
    expect(
      host.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Raw Markdown source"]',
      )?.value,
    ).toBe("# Unsaved B");
  });
});
