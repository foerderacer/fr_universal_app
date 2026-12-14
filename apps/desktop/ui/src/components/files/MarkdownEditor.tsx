import Image from "@tiptap/extension-image";
import Placeholder from "@tiptap/extension-placeholder";
import { Table } from "@tiptap/extension-table";
import TableCell from "@tiptap/extension-table-cell";
import TableHeader from "@tiptap/extension-table-header";
import TableRow from "@tiptap/extension-table-row";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import DOMPurify from "dompurify";
import {
  AlertTriangle,
  Bold,
  Check,
  Code,
  FileCode2,
  FileText,
  Heading1,
  Heading2,
  ImagePlus,
  Italic,
  List,
  ListChecks,
  ListOrdered,
  MoreHorizontal,
  Quote,
  RotateCcw,
  Save,
  Table as TableIcon,
} from "lucide-react";
import { marked } from "marked";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import TurndownService from "turndown";
import type {
  Etag,
  MarkdownDocument_Serialize,
  UserFacingError,
} from "../../bindings/tauri";
import {
  discardMarkdownDraft,
  getMediaProxyUrl,
  joinCloudPath,
  readMarkdownFile,
  saveMarkdownCopy,
  saveMarkdownDraft,
  saveMarkdownFile,
  uploadFileBytes,
} from "../../lib/filesClient";
import { MOD_KEY } from "../../lib/platform";
import { handleToolbarKeyDown, hasActiveOverlay } from "../../lib/shortcuts";
import { toUserFacingError } from "../../lib/workspaceClient";
import { ErrorBanner } from "../ErrorBanner";
import { InlineDeleteConfirm } from "../ui/InlineDeleteConfirm";
import { IconButton } from "../ui/Tooltip";

interface MarkdownEditorProps {
  path: string;
  expectedFileId?: string | null;
  onSaved?: (newPath: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onDraftPersistFailedChange?: (failed: boolean) => void;
  onRegisterFlushDraft?: (flush: (() => Promise<boolean>) | null) => void;
  onIdentityError?: (
    error: UserFacingError,
    sourceFileId?: string | null,
  ) => void;
}

const draftMutationQueues = new Map<string, Promise<void>>();
const draftEditGenerations = new Map<string, number>();
const draftSavedGenerations = new Map<string, number>();

function draftQueueKey(path: string, expectedFileId: string | null): string {
  return expectedFileId ? `file-id:${expectedFileId}` : `path:${path}`;
}

function currentDraftEditGeneration(
  path: string,
  expectedFileId: string | null,
): number {
  return draftEditGenerations.get(draftQueueKey(path, expectedFileId)) ?? 0;
}

function nextDraftEditGeneration(
  path: string,
  expectedFileId: string | null,
): number {
  const key = draftQueueKey(path, expectedFileId);
  const next = (draftEditGenerations.get(key) ?? 0) + 1;
  draftEditGenerations.set(key, next);
  return next;
}

function enqueueDraftMutation<T>(
  path: string,
  expectedFileId: string | null,
  op: () => Promise<T>,
  options?: { minUnSavedEditGeneration?: number },
): Promise<T | undefined> {
  const key = draftQueueKey(path, expectedFileId);
  const run = (): Promise<T | undefined> => {
    if (
      options?.minUnSavedEditGeneration !== undefined &&
      options.minUnSavedEditGeneration <= (draftSavedGenerations.get(key) ?? 0)
    ) {
      return Promise.resolve(undefined);
    }
    return op();
  };
  const prev = draftMutationQueues.get(key);
  const next = prev ? prev.catch(() => undefined).then(run) : run();
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  draftMutationQueues.set(key, tail);
  void tail.finally(() => {
    if (draftMutationQueues.get(key) === tail) {
      draftMutationQueues.delete(key);
    }
  });
  return next;
}

async function awaitPendingDraftMutations(
  path: string,
  expectedFileId: string | null,
): Promise<void> {
  const key = draftQueueKey(path, expectedFileId);
  while (true) {
    const pending = draftMutationQueues.get(key);
    if (!pending) return;
    await pending;
    if (draftMutationQueues.get(key) === pending) return;
  }
}

function reconcileDraftQueueAfterRemoteSave(
  path: string,
  expectedFileId: string | null,
  savedEditGeneration: number,
): void {
  const key = draftQueueKey(path, expectedFileId);
  const prevSaved = draftSavedGenerations.get(key) ?? 0;
  if (savedEditGeneration > prevSaved) {
    draftSavedGenerations.set(key, savedEditGeneration);
  }
  // Unconditionally queue post-save draft cleanup behind any in-flight or queued
  // draft writes so obsolete snapshots (whether drained during save or written by
  // a debounce firing with the same edit generation) are deleted, while genuinely
  // newer edit generations (> savedEditGeneration) are always preserved.
  void enqueueDraftMutation(path, expectedFileId, () => {
    if ((draftEditGenerations.get(key) ?? 0) > savedEditGeneration) {
      return Promise.resolve();
    }
    return discardMarkdownDraft(path, expectedFileId);
  }).catch(() => {});
}

function saveMarkdownDraftSerialized(
  path: string,
  content: string,
  baseEtag: Etag | null,
  expectedFileId: string | null,
  editGeneration: number,
): Promise<void> {
  return enqueueDraftMutation(
    path,
    expectedFileId,
    () => saveMarkdownDraft(path, content, baseEtag, expectedFileId),
    { minUnSavedEditGeneration: editGeneration },
  ).then(() => undefined);
}

function discardMarkdownDraftSerialized(
  path: string,
  expectedFileId: string | null,
): Promise<void> {
  return enqueueDraftMutation(path, expectedFileId, () =>
    discardMarkdownDraft(path, expectedFileId),
  ).then(() => undefined);
}

function resolveRelativeCloudPath(
  docParentDir: string,
  rawSrc: string,
): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed || /^(https?:|data:|blob:|mailto:|#)/i.test(trimmed)) {
    return null;
  }
  const baseParts =
    docParentDir === "/" ? [] : docParentDir.split("/").filter(Boolean);
  const relParts = trimmed.startsWith("/") ? [] : [...baseParts];
  for (const seg of trimmed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (relParts.length === 0) return null;
      relParts.pop();
    } else {
      relParts.push(seg);
    }
  }
  return `/${relParts.join("/")}`;
}

async function renderSanitizedHtmlWithProxyImages(
  mdText: string,
  docParentDir: string,
): Promise<string> {
  const rawHtml = marked.parse(mdText, { async: false }) as string;
  const cleanHtml = DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form"],
  });

  const parser = new DOMParser();
  const parsedDoc = parser.parseFromString(cleanHtml, "text/html");
  const imgs = Array.from(parsedDoc.querySelectorAll("img"));

  await Promise.all(
    imgs.map(async (img) => {
      const src = img.getAttribute("src");
      if (!src) return;
      const cloudPath = resolveRelativeCloudPath(docParentDir, src);
      if (!cloudPath) return;
      const proxyUrl = await getMediaProxyUrl(cloudPath).catch(() => null);
      if (proxyUrl) {
        img.setAttribute("src", proxyUrl);
      }
    }),
  );

  return parsedDoc.body.innerHTML;
}

function createTurndown(docParentDir: string): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
  });
  td.addRule("taskListItem", {
    filter: (node) =>
      node.nodeName === "LI" && node.getAttribute("data-type") === "taskItem",
    replacement: (content, node) => {
      const checked =
        (node as HTMLElement).getAttribute("data-checked") === "true";
      return `- [${checked ? "x" : " "}] ${content.trim()}\n`;
    },
  });
  td.addRule("stripProxyImageUrl", {
    filter: "img",
    replacement: (_content, node) => {
      const el = node as HTMLElement;
      const alt = el.getAttribute("alt") || "";
      let src = el.getAttribute("src") || "";
      if (src.startsWith("http://127.0.0.1:")) {
        try {
          const parsed = new URL(src);
          const cloudPath = parsed.searchParams.get("path");
          if (cloudPath) {
            const prefix = docParentDir === "/" ? "/" : `${docParentDir}/`;
            src = cloudPath.startsWith(prefix)
              ? `./${cloudPath.slice(prefix.length)}`
              : cloudPath;
          }
        } catch {
          // Keep original src if URL parsing fails.
        }
      }
      return src ? `![${alt}](${src})` : "";
    },
  });
  return td;
}

export function MarkdownEditor({
  path,
  expectedFileId = null,
  onSaved,
  onDirtyChange,
  onDraftPersistFailedChange,
  onRegisterFlushDraft,
  onIdentityError,
}: MarkdownEditorProps) {
  const [doc, setDoc] = useState<MarkdownDocument_Serialize | null>(null);
  const [markdown, setMarkdown] = useState("");
  const [etag, setEtag] = useState<Etag | null>(null);
  const [mode, setMode] = useState<"rich" | "raw">("rich");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [draftNotice, setDraftNotice] = useState<string | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [identityMismatchOpen, setIdentityMismatchOpen] = useState(false);
  const [draftPersistFailed, setDraftPersistFailed] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [confirmDiscardDraft, setConfirmDiscardDraft] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [error, setError] = useState<UserFacingError | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreMenuTriggerRef = useRef<HTMLSpanElement | null>(null);
  const moreMenuListRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const firstItem =
      moreMenuListRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]',
      );
    firstItem?.focus();
    const onDown = (e: MouseEvent) => {
      if (!moreMenuRef.current?.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMoreMenuOpen(false);
        moreMenuTriggerRef.current?.querySelector("button")?.focus();
        return;
      }
      if (
        e.key === "ArrowDown" ||
        e.key === "ArrowUp" ||
        e.key === "Home" ||
        e.key === "End"
      ) {
        const items = Array.from(
          moreMenuListRef.current?.querySelectorAll<HTMLButtonElement>(
            '[role="menuitem"]',
          ) ?? [],
        );
        if (items.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const curIdx = items.findIndex((el) => el === document.activeElement);
        let nextIdx = 0;
        if (e.key === "ArrowDown") {
          nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
        } else if (e.key === "ArrowUp") {
          nextIdx = curIdx <= 0 ? items.length - 1 : curIdx - 1;
        } else if (e.key === "End") {
          nextIdx = items.length - 1;
        }
        items[nextIdx]?.focus();
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [moreMenuOpen]);

  const docParentDir = useMemo(() => {
    const idx = path.lastIndexOf("/");
    return idx <= 0 ? "/" : path.slice(0, idx);
  }, [path]);
  const turndown = useMemo(() => createTurndown(docParentDir), [docParentDir]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const syncingFromExternal = useRef(false);
  const renderSeqRef = useRef(0);
  const editVersionRef = useRef(0);
  const lastFlushedVersionRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const loadedTargetKeyRef = useRef<string | null>(null);
  const latestDraftRef = useRef<{
    dirty: boolean;
    hasDoc: boolean;
    draftPersistFailed: boolean;
    path: string;
    expectedFileId: string | null;
    markdown: string;
    etag: Etag | null;
  }>({
    dirty: false,
    hasDoc: false,
    draftPersistFailed: false,
    path,
    expectedFileId,
    markdown: "",
    etag: null,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    onDraftPersistFailedChange?.(draftPersistFailed);
  }, [draftPersistFailed, onDraftPersistFailedChange]);

  const flushDraftNow = useCallback(async (): Promise<boolean> => {
    const cur = latestDraftRef.current;
    if (!cur.dirty) return true;
    if (!cur.hasDoc) return false;
    const targetKey = `${cur.path}\0${cur.expectedFileId ?? ""}`;
    const submittedVersion = editVersionRef.current;
    try {
      await saveMarkdownDraftSerialized(
        cur.path,
        cur.markdown,
        cur.etag,
        cur.expectedFileId,
        submittedVersion,
      );
      if (!mountedRef.current || activeTargetKeyRef.current !== targetKey) {
        return true;
      }
      if (!latestDraftRef.current.dirty) {
        return true;
      }
      if (editVersionRef.current !== submittedVersion) {
        // Newer edits arrived while the flush was in flight; persist them and keep the editor open.
        void saveMarkdownDraftSerialized(
          cur.path,
          latestDraftRef.current.markdown,
          latestDraftRef.current.etag,
          cur.expectedFileId,
          editVersionRef.current,
        )
          .then(() => {
            if (
              mountedRef.current &&
              activeTargetKeyRef.current === targetKey
            ) {
              latestDraftRef.current.draftPersistFailed = false;
              setDraftPersistFailed(false);
              setDraftNotice("Draft saved");
            }
          })
          .catch(() => {
            if (
              mountedRef.current &&
              activeTargetKeyRef.current === targetKey
            ) {
              latestDraftRef.current.draftPersistFailed = true;
              setDraftPersistFailed(true);
              setDraftNotice(null);
            }
          });
        return false;
      }
      lastFlushedVersionRef.current = submittedVersion;
      latestDraftRef.current.draftPersistFailed = false;
      setDraftPersistFailed(false);
      setDraftNotice("Draft saved");
      return true;
    } catch {
      if (mountedRef.current && activeTargetKeyRef.current === targetKey) {
        latestDraftRef.current.draftPersistFailed = true;
        setDraftPersistFailed(true);
        setDraftNotice(null);
      }
      return false;
    }
  }, []);

  useEffect(() => {
    onRegisterFlushDraft?.(flushDraftNow);
    return () => {
      onRegisterFlushDraft?.(null);
    };
  }, [onRegisterFlushDraft, flushDraftNow]);

  const hasPendingRecoveryDraft = Boolean(doc?.draft);
  const canEdit = Boolean(doc) && !loading && !hasPendingRecoveryDraft;
  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;

  const editor = useEditor({
    editable: false,
    extensions: [
      StarterKit.configure({
        link: { openOnClick: false },
      }),
      Image,
      TaskList,
      TaskItem.configure({ nested: true }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      Placeholder.configure({ placeholder: "Start writing your team note..." }),
    ],
    content: "",
    onUpdate: ({ editor: ed }) => {
      if (
        syncingFromExternal.current ||
        !latestDraftRef.current.hasDoc ||
        !canEditRef.current
      ) {
        return;
      }
      const md = turndown.turndown(ed.getHTML());
      editVersionRef.current = nextDraftEditGeneration(
        latestDraftRef.current.path,
        latestDraftRef.current.expectedFileId,
      );
      latestDraftRef.current = {
        ...latestDraftRef.current,
        markdown: md,
        dirty: true,
      };
      setMarkdown(md);
      setDirty(true);
    },
  });

  useEffect(() => {
    if (!canEdit) {
      setMoreMenuOpen(false);
    }
    if (!editor || editor.isDestroyed) return;
    syncingFromExternal.current = true;
    try {
      editor.setEditable(canEdit, false);
    } finally {
      syncingFromExternal.current = false;
    }
  }, [editor, canEdit]);

  const applyMarkdownToEditor = useCallback(
    async (mdText: string) => {
      if (!editor) return;
      const seq = ++renderSeqRef.current;
      const safeHtml = await renderSanitizedHtmlWithProxyImages(
        mdText,
        docParentDir,
      );
      if (seq !== renderSeqRef.current || editor.isDestroyed) return;
      syncingFromExternal.current = true;
      try {
        editor.commands.setContent(safeHtml, { emitUpdate: false });
      } finally {
        syncingFromExternal.current = false;
      }
    },
    [editor, docParentDir],
  );

  const onIdentityErrorRef = useRef(onIdentityError);
  onIdentityErrorRef.current = onIdentityError;
  const loadSeqRef = useRef(0);
  const activeTargetKeyRef = useRef(`${path}\0${expectedFileId ?? ""}`);
  activeTargetKeyRef.current = `${path}\0${expectedFileId ?? ""}`;

  const loadDocument = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const reqExpectedFileId = expectedFileId;
    const targetKey = `${path}\0${reqExpectedFileId ?? ""}`;
    editVersionRef.current = currentDraftEditGeneration(path, reqExpectedFileId);
    lastFlushedVersionRef.current = null;
    loadedTargetKeyRef.current = null;
    latestDraftRef.current = {
      dirty: false,
      hasDoc: false,
      draftPersistFailed: false,
      path,
      expectedFileId: reqExpectedFileId,
      markdown: "",
      etag: null,
    };
    setDoc(null);
    setMarkdown("");
    setEtag(null);
    setDirty(false);
    setLoading(true);
    setSaving(false);
    setError(null);
    setConflictOpen(false);
    setIdentityMismatchOpen(false);
    setDraftPersistFailed(false);
    setDraftNotice(null);
    setConfirmOverwrite(false);
    setConfirmDiscardDraft(false);
    try {
      await awaitPendingDraftMutations(path, reqExpectedFileId);
      if (loadSeqRef.current !== seq) return;
      const loaded = await readMarkdownFile(path, reqExpectedFileId);
      if (loadSeqRef.current !== seq) return;
      editVersionRef.current = currentDraftEditGeneration(
        path,
        reqExpectedFileId,
      );
      loadedTargetKeyRef.current = targetKey;
      latestDraftRef.current = {
        dirty: false,
        hasDoc: true,
        draftPersistFailed: false,
        path,
        expectedFileId: reqExpectedFileId,
        markdown: loaded.content,
        etag: loaded.etag,
      };
      setDoc(loaded);
      setMarkdown(loaded.content);
      setEtag(loaded.etag);
      setDirty(false);
      await applyMarkdownToEditor(loaded.content);
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      const uf = toUserFacingError(err);
      setError(uf);
      if (
        reqExpectedFileId &&
        (uf.code === "not_found" || uf.code === "permission_denied")
      ) {
        onIdentityErrorRef.current?.(uf, reqExpectedFileId);
      }
    } finally {
      if (loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [path, expectedFileId, applyMarkdownToEditor]);

  useEffect(() => {
    void loadDocument();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [loadDocument]);

  useEffect(() => {
    const targetKey = `${path}\0${expectedFileId ?? ""}`;
    if (!dirty || !doc || loadedTargetKeyRef.current !== targetKey) return;
    const snapVersion = editVersionRef.current;
    const handle = window.setTimeout(() => {
      void saveMarkdownDraftSerialized(
        path,
        markdown,
        etag,
        expectedFileId,
        snapVersion,
      )
        .then(() => {
          if (!mountedRef.current || activeTargetKeyRef.current !== targetKey) {
            return;
          }
          latestDraftRef.current.draftPersistFailed = false;
          setDraftPersistFailed(false);
          setDraftNotice("Draft saved");
        })
        .catch(() => {
          if (!mountedRef.current || activeTargetKeyRef.current !== targetKey) {
            return;
          }
          latestDraftRef.current.draftPersistFailed = true;
          setDraftPersistFailed(true);
          setDraftNotice(null);
        });
    }, 800);
    return () => window.clearTimeout(handle);
  }, [dirty, doc, path, expectedFileId, markdown, etag]);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const cur = latestDraftRef.current;
      if (
        cur.dirty &&
        cur.hasDoc &&
        cur.path === path &&
        cur.expectedFileId === expectedFileId
      ) {
        void saveMarkdownDraftSerialized(
          cur.path,
          cur.markdown,
          cur.etag,
          cur.expectedFileId,
          editVersionRef.current,
        ).catch(() => {});
        if (cur.draftPersistFailed) {
          e.preventDefault();
          e.returnValue = "";
        }
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      const cur = latestDraftRef.current;
      if (
        cur.dirty &&
        cur.hasDoc &&
        cur.path === path &&
        cur.expectedFileId === expectedFileId &&
        (lastFlushedVersionRef.current !== editVersionRef.current ||
          cur.draftPersistFailed)
      ) {
        void saveMarkdownDraftSerialized(
          cur.path,
          cur.markdown,
          cur.etag,
          cur.expectedFileId,
          editVersionRef.current,
        ).catch(() => {});
      }
    };
  }, [path, expectedFileId]);

  const handleSave = useCallback(
    async (forceOverwrite = false) => {
      if (!forceOverwrite && (!etag || !latestDraftRef.current.dirty)) {
        if (!etag) {
          setConflictOpen(true);
        }
        return;
      }
      const targetKey = `${path}\0${expectedFileId ?? ""}`;
      const reqExpectedFileId = expectedFileId;
      const submittedVersion = editVersionRef.current;
      const submittedText = latestDraftRef.current.markdown;
      setSaving(true);
      setError(null);
      setSavedNotice(null);
      try {
        const res = await saveMarkdownFile(
          path,
          submittedText,
          etag,
          forceOverwrite,
          reqExpectedFileId,
        );
        const sameDraftTarget =
          latestDraftRef.current.path === path &&
          latestDraftRef.current.expectedFileId === reqExpectedFileId;
        const editedDuringSave =
          sameDraftTarget && editVersionRef.current !== submittedVersion;
        const isActive =
          mountedRef.current && activeTargetKeyRef.current === targetKey;

        reconcileDraftQueueAfterRemoteSave(
          path,
          reqExpectedFileId,
          submittedVersion,
        );

        if (!isActive) {
          // Do not unconditionally overwrite the draft store from an unmounted editor;
          // the leaving/unmount flush already persisted B and backend reconciliation
          // preserves newer drafts (including a reopened session's C) and rebases ETag.
          return;
        }

        latestDraftRef.current.etag = res.etag;
        setEtag(res.etag);
        setConflictOpen(false);
        setIdentityMismatchOpen(false);
        if (!editedDuringSave) {
          latestDraftRef.current.dirty = false;
          latestDraftRef.current.draftPersistFailed = false;
          setDirty(false);
          setDraftNotice(null);
          setDraftPersistFailed(false);
          setSavedNotice("Saved");
        } else {
          // User kept typing while save was in flight: preserve dirty state and persist newer
          // edits against the updated base ETag so nothing can be silently lost.
          latestDraftRef.current.dirty = true;
          setDirty(true);
          setSavedNotice("Saved earlier edits");
          const newerText = latestDraftRef.current.markdown;
          void saveMarkdownDraftSerialized(
            path,
            newerText,
            res.etag,
            reqExpectedFileId,
            editVersionRef.current,
          )
            .then(() => {
              if (
                mountedRef.current &&
                activeTargetKeyRef.current === targetKey
              ) {
                latestDraftRef.current.draftPersistFailed = false;
                setDraftPersistFailed(false);
                setDraftNotice("Draft saved");
              }
            })
            .catch(() => {
              if (
                mountedRef.current &&
                activeTargetKeyRef.current === targetKey
              ) {
                latestDraftRef.current.draftPersistFailed = true;
                setDraftPersistFailed(true);
                setDraftNotice(null);
              }
            });
        }
        setTimeout(() => {
          if (mountedRef.current) setSavedNotice(null);
        }, 2500);
        onSaved?.(res.path);
      } catch (err) {
        const uf = toUserFacingError(err);
        const sameDraftTarget =
          latestDraftRef.current.path === path &&
          latestDraftRef.current.expectedFileId === reqExpectedFileId;
        const isActive =
          mountedRef.current && activeTargetKeyRef.current === targetKey;
        const fallbackText = sameDraftTarget
          ? latestDraftRef.current.markdown
          : submittedText;

        if (!isActive) {
          // Unmounted editor must not overwrite a potentially newer reopened session's draft.
          return;
        }

        if (uf.code === "conflict") {
          try {
            await saveMarkdownDraftSerialized(
              path,
              fallbackText,
              etag,
              reqExpectedFileId,
              editVersionRef.current,
            );
            if (!mountedRef.current || activeTargetKeyRef.current !== targetKey) {
              return;
            }
            latestDraftRef.current.draftPersistFailed = false;
            setDraftPersistFailed(false);
            setDraftNotice("Draft saved");
          } catch {
            if (!mountedRef.current || activeTargetKeyRef.current !== targetKey) {
              return;
            }
            latestDraftRef.current.draftPersistFailed = true;
            setDraftPersistFailed(true);
            setDraftNotice(null);
          }
          setConflictOpen(true);
        } else if (
          reqExpectedFileId &&
          (uf.code === "not_found" || uf.code === "permission_denied")
        ) {
          try {
            await saveMarkdownDraftSerialized(
              path,
              fallbackText,
              etag,
              reqExpectedFileId,
              editVersionRef.current,
            );
            if (!mountedRef.current || activeTargetKeyRef.current !== targetKey) {
              return;
            }
            latestDraftRef.current.draftPersistFailed = false;
            setDraftPersistFailed(false);
            setDraftNotice("Draft saved");
          } catch {
            if (!mountedRef.current || activeTargetKeyRef.current !== targetKey) {
              return;
            }
            latestDraftRef.current.draftPersistFailed = true;
            setDraftPersistFailed(true);
            setDraftNotice(null);
          }
          setConflictOpen(false);
          setIdentityMismatchOpen(true);
          setError(uf);
        } else {
          setError(uf);
        }
      } finally {
        if (mountedRef.current && activeTargetKeyRef.current === targetKey) {
          setSaving(false);
        }
      }
    },
    [path, expectedFileId, etag, onSaved],
  );

  const handleReloadAfterConflict = useCallback(async () => {
    const targetKey = `${path}\0${expectedFileId ?? ""}`;
    const submittedVersion = editVersionRef.current;
    if (dirty && doc) {
      try {
        await saveMarkdownDraftSerialized(
          path,
          latestDraftRef.current.markdown,
          etag,
          expectedFileId,
          submittedVersion,
        );
        if (!mountedRef.current || activeTargetKeyRef.current !== targetKey) {
          return;
        }
        latestDraftRef.current.draftPersistFailed = false;
        setDraftPersistFailed(false);
        setDraftNotice("Draft saved");
      } catch (err) {
        if (!mountedRef.current || activeTargetKeyRef.current !== targetKey) {
          return;
        }
        latestDraftRef.current.draftPersistFailed = true;
        setDraftPersistFailed(true);
        setDraftNotice(null);
        setError(toUserFacingError(err));
        return;
      }
      if (
        latestDraftRef.current.dirty &&
        editVersionRef.current !== submittedVersion
      ) {
        // User typed newer edits while the pre-reload draft save was pending;
        // abort the reload and persist the newer text so edits are never lost.
        void saveMarkdownDraftSerialized(
          path,
          latestDraftRef.current.markdown,
          etag,
          expectedFileId,
          editVersionRef.current,
        )
          .then(() => {
            if (
              mountedRef.current &&
              activeTargetKeyRef.current === targetKey
            ) {
              latestDraftRef.current.draftPersistFailed = false;
              setDraftPersistFailed(false);
              setDraftNotice("Draft saved");
            }
          })
          .catch(() => {
            if (
              mountedRef.current &&
              activeTargetKeyRef.current === targetKey
            ) {
              latestDraftRef.current.draftPersistFailed = true;
              setDraftPersistFailed(true);
              setDraftNotice(null);
            }
          });
        return;
      }
    }
    await loadDocument();
  }, [dirty, doc, path, expectedFileId, etag, loadDocument]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        if (hasActiveOverlay()) {
          return;
        }
        e.preventDefault();
        if (!saving && !loading && dirty && etag) {
          void handleSave(false);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave, saving, loading, dirty, etag]);

  async function handleSaveCopy() {
    const targetKey = `${path}\0${expectedFileId ?? ""}`;
    const reqExpectedFileId = expectedFileId;
    const submittedVersion = editVersionRef.current;
    const submittedText = latestDraftRef.current.markdown;
    setSaving(true);
    setError(null);
    try {
      const res = await saveMarkdownCopy(path, submittedText, reqExpectedFileId);
      const sameDraftTarget =
        latestDraftRef.current.path === path &&
        latestDraftRef.current.expectedFileId === reqExpectedFileId;
      const editedDuringSave =
        sameDraftTarget && editVersionRef.current !== submittedVersion;
      const isActive =
        mountedRef.current && activeTargetKeyRef.current === targetKey;

      reconcileDraftQueueAfterRemoteSave(
        path,
        reqExpectedFileId,
        submittedVersion,
      );

      if (!isActive) {
        // Unmounted editor must not overwrite a potentially newer reopened session's draft.
        return;
      }

      if (!editedDuringSave) {
        latestDraftRef.current.dirty = false;
        latestDraftRef.current.draftPersistFailed = false;
        setConflictOpen(false);
        setIdentityMismatchOpen(false);
        setDirty(false);
        setDraftNotice(null);
        setDraftPersistFailed(false);
        setSavedNotice("Saved copy");
      } else {
        latestDraftRef.current.dirty = true;
        setDirty(true);
        setSavedNotice("Saved copy (earlier edits)");
        const newerText = latestDraftRef.current.markdown;
        void saveMarkdownDraftSerialized(
          path,
          newerText,
          etag,
          reqExpectedFileId,
          editVersionRef.current,
        )
          .then(() => {
            if (
              mountedRef.current &&
              activeTargetKeyRef.current === targetKey
            ) {
              latestDraftRef.current.draftPersistFailed = false;
              setDraftPersistFailed(false);
              setDraftNotice("Draft saved");
            }
          })
          .catch(() => {
            if (
              mountedRef.current &&
              activeTargetKeyRef.current === targetKey
            ) {
              latestDraftRef.current.draftPersistFailed = true;
              setDraftPersistFailed(true);
              setDraftNotice(null);
            }
          });
      }
      onSaved?.(res.path);
    } catch (err) {
      if (!mountedRef.current || activeTargetKeyRef.current !== targetKey) {
        return;
      }
      setError(toUserFacingError(err));
    } finally {
      if (mountedRef.current && activeTargetKeyRef.current === targetKey) {
        setSaving(false);
      }
    }
  }

  async function handleRestoreDraft() {
    if (!doc?.draft) return;
    const draft = doc.draft;
    const unknownBase = !draft.baseEtag;
    const diverged = Boolean(
      draft.baseEtag && doc.etag && draft.baseEtag !== doc.etag,
    );
    editVersionRef.current = nextDraftEditGeneration(path, expectedFileId);
    latestDraftRef.current = {
      ...latestDraftRef.current,
      markdown: draft.content,
      etag: draft.baseEtag ?? null,
      dirty: true,
    };
    setMarkdown(draft.content);
    setEtag(draft.baseEtag ?? null);
    await applyMarkdownToEditor(draft.content);
    setDirty(true);
    setDoc({ ...doc, draft: null });
    if (unknownBase || diverged) {
      setConflictOpen(true);
    }
  }

  async function handleDiscardDraft() {
    try {
      await discardMarkdownDraftSerialized(path, expectedFileId);
      if (doc) setDoc({ ...doc, draft: null });
      setDraftNotice(null);
    } catch (err) {
      setError(toUserFacingError(err));
    }
  }

  async function handleInsertImage(file: File) {
    if (!latestDraftRef.current.hasDoc || !canEditRef.current) return;
    try {
      const parent = path.includes("/")
        ? path.slice(0, path.lastIndexOf("/")) || "/"
        : "/";
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
      const assetPath = joinCloudPath(
        joinCloudPath(parent, "assets"),
        `${Date.now()}-${safeName}`,
      );
      const buf = new Uint8Array(await file.arrayBuffer());
      await uploadFileBytes(assetPath, buf, false);
      const proxyUrl = await getMediaProxyUrl(assetPath);
      const relLink = `./assets/${assetPath.split("/").pop()}`;
      if (mode === "rich" && editor) {
        editor
          .chain()
          .focus()
          .setImage({ src: proxyUrl ?? relLink, alt: file.name })
          .run();
      } else {
        editVersionRef.current = nextDraftEditGeneration(path, expectedFileId);
        const next = `${latestDraftRef.current.markdown}\n\n![${file.name}](${relLink})\n`;
        latestDraftRef.current = {
          ...latestDraftRef.current,
          markdown: next,
          dirty: true,
        };
        setMarkdown(next);
        setDirty(true);
      }
    } catch (err) {
      setError(toUserFacingError(err));
    }
  }

  function handleModeSwitch(nextMode: "rich" | "raw") {
    if (nextMode === mode) return;
    if (nextMode === "rich") {
      void applyMarkdownToEditor(markdown);
    }
    setMode(nextMode);
  }

  if (loading) {
    return (
      <div className="flex h-56 items-center justify-center text-xs text-[var(--text-muted)]">
        Loading note…
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-2">
      {error && <ErrorBanner error={error} onDismiss={() => setError(null)} />}

      {doc?.draft && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--status-warning)]/40 bg-[var(--status-warning-soft)] px-3 py-2 text-xs text-[var(--text-primary)]">
          <span>
            Unsaved local draft found from an earlier session. Restore or
            discard it before editing.
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleRestoreDraft()}
              className="rounded bg-[var(--status-warning)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-warning-fg)]"
            >
              Restore
            </button>
            <InlineDeleteConfirm
              armed={confirmDiscardDraft}
              onArm={() => setConfirmDiscardDraft(true)}
              onCancel={() => setConfirmDiscardDraft(false)}
              onConfirm={() => {
                setConfirmDiscardDraft(false);
                void handleDiscardDraft();
              }}
              label="Discard local draft"
              triggerLabel="Discard"
              confirmLabel="Discard"
            />
          </div>
        </div>
      )}

      {identityMismatchOpen && (
        <div
          role="alert"
          aria-label="Referenced file moved or replaced"
          className="rounded-md border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] p-3 text-xs text-[var(--text-primary)]"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-danger-text)]"
              strokeWidth={1.5}
            />
            <div className="flex-1">
              <p className="font-medium">
                Referenced file was moved or replaced on Nextcloud
              </p>
              <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                {draftPersistFailed
                  ? "Local draft storage failed — keep this editor open and click Save copy so your edits are not lost. The replacement file will not be overwritten."
                  : "Your edits were kept safely in a local draft and will not overwrite the replacement file. Save them as a separate copy or reopen the original file from chat."}
              </p>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveCopy()}
                  className="rounded bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  Save copy
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {conflictOpen && (
        <div
          role="alert"
          aria-label="Remote file conflict"
          className="rounded-md border border-[var(--status-danger)]/40 bg-[var(--status-danger-soft)] p-3 text-xs text-[var(--text-primary)]"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-danger-text)]"
              strokeWidth={1.5}
            />
            <div className="flex-1">
              <p className="font-medium">Remote file updated on Nextcloud</p>
              <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                {draftPersistFailed
                  ? "Local draft storage failed — keep this editor open and save a copy or resolve now so your edits are not lost:"
                  : "Your edits are preserved locally. Choose how to resolve:"}
              </p>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveCopy()}
                  className="rounded bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  Save copy
                </button>
                <InlineDeleteConfirm
                  armed={confirmOverwrite}
                  onArm={() => setConfirmOverwrite(true)}
                  onCancel={() => setConfirmOverwrite(false)}
                  onConfirm={() => {
                    setConfirmOverwrite(false);
                    void handleSave(true);
                  }}
                  label="Overwrite remote file"
                  triggerLabel="Overwrite"
                  confirmLabel="Overwrite"
                  disabled={saving}
                />
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleReloadAfterConflict()}
                  className="inline-flex items-center gap-1 rounded border border-[var(--border-strong)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  <RotateCcw className="h-3 w-3" strokeWidth={1.5} />
                  Reload
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Compact Single-Row Icon-First Formatting Bar */}
      <div
        role="toolbar"
        aria-label="Markdown formatting"
        onKeyDown={handleToolbarKeyDown}
        className="flex h-8 shrink-0 flex-nowrap items-center justify-between gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-1.5"
      >
        <div className="flex flex-nowrap items-center gap-0.5">
          {mode === "rich" && editor && (
            <>
              <IconButton
                size="xs"
                label="Bold"
                shortcut={`${MOD_KEY}B`}
                disabled={!canEdit}
                active={editor.isActive("bold")}
                onClick={() => {
                  if (!canEdit) return;
                  editor.chain().focus().toggleBold().run();
                }}
              >
                <Bold className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
              <IconButton
                size="xs"
                label="Italic"
                shortcut={`${MOD_KEY}I`}
                disabled={!canEdit}
                active={editor.isActive("italic")}
                onClick={() => {
                  if (!canEdit) return;
                  editor.chain().focus().toggleItalic().run();
                }}
              >
                <Italic className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
              <IconButton
                size="xs"
                label="Bullet list"
                disabled={!canEdit}
                active={editor.isActive("bulletList")}
                onClick={() => {
                  if (!canEdit) return;
                  editor.chain().focus().toggleBulletList().run();
                }}
              >
                <List className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
              <IconButton
                size="xs"
                label="Numbered list"
                disabled={!canEdit}
                active={editor.isActive("orderedList")}
                onClick={() => {
                  if (!canEdit) return;
                  editor.chain().focus().toggleOrderedList().run();
                }}
              >
                <ListOrdered className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
              <IconButton
                size="xs"
                label="Checklist"
                disabled={!canEdit}
                active={editor.isActive("taskList")}
                onClick={() => {
                  if (!canEdit) return;
                  editor.chain().focus().toggleTaskList().run();
                }}
              >
                <ListChecks className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
            </>
          )}

          {/* Overflow menu keeps the bar strictly one row at all inspector widths */}
          <div ref={moreMenuRef} className="relative">
            <span ref={moreMenuTriggerRef} className="inline-flex">
              <IconButton
                size="xs"
                label="More blocks & insert"
                disabled={!canEdit}
                aria-haspopup="menu"
                aria-expanded={moreMenuOpen}
                onClick={() => {
                  if (!canEdit) return;
                  setMoreMenuOpen((v) => !v);
                }}
              >
                <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
            </span>
            {moreMenuOpen && canEdit && (
              <div
                ref={moreMenuListRef}
                role="menu"
                aria-label="More formatting options"
                className="absolute top-full left-0 z-40 mt-1 w-44 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1"
              >
                {mode === "rich" && editor && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!canEdit}
                      onClick={() => {
                        if (!canEdit) return;
                        editor.chain().focus().toggleHeading({ level: 1 }).run();
                        setMoreMenuOpen(false);
                      }}
                      className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors disabled:opacity-40 ${
                        editor.isActive("heading", { level: 1 })
                          ? "bg-[var(--accent-soft)] text-[var(--accent-text)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <Heading1 className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Heading 1
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!canEdit}
                      onClick={() => {
                        if (!canEdit) return;
                        editor.chain().focus().toggleHeading({ level: 2 }).run();
                        setMoreMenuOpen(false);
                      }}
                      className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors disabled:opacity-40 ${
                        editor.isActive("heading", { level: 2 })
                          ? "bg-[var(--accent-soft)] text-[var(--accent-text)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <Heading2 className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Heading 2
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!canEdit}
                      onClick={() => {
                        if (!canEdit) return;
                        editor.chain().focus().toggleBlockquote().run();
                        setMoreMenuOpen(false);
                      }}
                      className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors disabled:opacity-40 ${
                        editor.isActive("blockquote")
                          ? "bg-[var(--accent-soft)] text-[var(--accent-text)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <Quote className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Quote
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!canEdit}
                      onClick={() => {
                        if (!canEdit) return;
                        editor.chain().focus().toggleCodeBlock().run();
                        setMoreMenuOpen(false);
                      }}
                      className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors disabled:opacity-40 ${
                        editor.isActive("codeBlock")
                          ? "bg-[var(--accent-soft)] text-[var(--accent-text)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <Code className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Code block
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!canEdit}
                      onClick={() => {
                        if (!canEdit) return;
                        editor
                          .chain()
                          .focus()
                          .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
                          .run();
                        setMoreMenuOpen(false);
                      }}
                      className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors disabled:opacity-40 ${
                        editor.isActive("table")
                          ? "bg-[var(--accent-soft)] text-[var(--accent-text)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <TableIcon className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Insert table
                    </button>
                    <div
                      role="none"
                      className="my-1 border-t border-[var(--border-hairline)]"
                    />
                  </>
                )}
                <button
                  type="button"
                  role="menuitem"
                  disabled={!canEdit}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    fileInputRef.current?.click();
                  }}
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  <ImagePlus className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Insert image…
                </button>
              </div>
            )}
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleInsertImage(f);
              e.target.value = "";
            }}
          />
        </div>

        <div className="flex shrink-0 flex-nowrap items-center gap-1">
          {draftNotice && dirty && (
            <span className="hidden truncate text-[11px] text-[var(--text-muted)] sm:inline">
              {draftNotice}
            </span>
          )}
          {savedNotice && (
            <span
              role="status"
              aria-live="polite"
              className="inline-flex items-center gap-1 text-[11px] text-[var(--status-positive-text)]"
            >
              <Check className="h-3 w-3" strokeWidth={1.5} />
              {savedNotice}
            </span>
          )}

          <div className="flex items-center rounded border border-[var(--border-strong)] bg-[var(--bg-app)] p-0.5">
            <IconButton
              size="xs"
              label="Rich visual mode"
              active={mode === "rich"}
              onClick={() => handleModeSwitch("rich")}
            >
              <FileText className="h-3 w-3" strokeWidth={1.5} />
            </IconButton>
            <IconButton
              size="xs"
              label="Raw Markdown mode"
              active={mode === "raw"}
              onClick={() => handleModeSwitch("raw")}
            >
              <FileCode2 className="h-3 w-3" strokeWidth={1.5} />
            </IconButton>
          </div>

          <IconButton
            size="xs"
            label="Save note"
            shortcut={`${MOD_KEY}S`}
            tone={dirty && Boolean(etag) ? "accent" : "default"}
            disabled={saving || !dirty || !etag}
            onClick={() => void handleSave(false)}
          >
            <Save className="h-3.5 w-3.5" strokeWidth={1.5} />
          </IconButton>
        </div>
      </div>

      {/* Editor Surface */}
      <div className="min-h-0 flex-1 overflow-auto rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 focus-within:border-[var(--accent)]">
        {!doc ? (
          <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2 text-center text-xs text-[var(--text-muted)]">
            <p>
              {loading
                ? "Loading Markdown document…"
                : "Editing is disabled until this document loads successfully."}
            </p>
            {!loading && (
              <button
                type="button"
                onClick={() => void loadDocument()}
                className="inline-flex items-center gap-1 rounded border border-[var(--border-strong)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <RotateCcw className="h-3 w-3" strokeWidth={1.5} />
                Retry loading
              </button>
            )}
          </div>
        ) : mode === "rich" ? (
          <EditorContent editor={editor} className="fr-prose min-h-[340px]" />
        ) : (
          <textarea
            aria-label="Raw Markdown source"
            value={markdown}
            readOnly={!canEdit}
            onChange={(e) => {
              if (!canEditRef.current) return;
              const next = e.target.value;
              editVersionRef.current = nextDraftEditGeneration(
                path,
                expectedFileId,
              );
              latestDraftRef.current = {
                ...latestDraftRef.current,
                markdown: next,
                dirty: true,
              };
              setMarkdown(next);
              setDirty(true);
            }}
            spellCheck={false}
            className="mono-num h-full min-h-[380px] w-full resize-none bg-transparent text-xs leading-relaxed text-[var(--text-primary)] focus:outline-none"
          />
        )}
      </div>
    </div>
  );
}
