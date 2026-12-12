import {
  AlertTriangle,
  BookOpen,
  Check,
  CloudOff,
  Columns2,
  Eye,
  FileCode2,
  FilePlus,
  FileText,
  FolderOpen,
  Loader2,
  Plus,
  RotateCcw,
  Save,
  Settings,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Etag,
  MarkdownDraft_Serialize,
  NotebookNode_Serialize,
  RecentDoc,
  UserFacingError,
  WorkspaceOverview_Serialize,
} from "../bindings/tauri";
import { ErrorBanner } from "../components/ErrorBanner";
import {
  CodeMirrorPane,
  type CodeMirrorPaneHandle,
} from "../components/docs/CodeMirrorPane";
import { MarkdownPreviewPane } from "../components/docs/MarkdownPreviewPane";
import { NotebooksSidebar } from "../components/docs/NotebooksSidebar";
import { RichWysiwygPane } from "../components/docs/RichWysiwygPane";
import { InspectorEmptyPane } from "../components/shell/InspectorEmptyPane";
import { WorkspaceLayout } from "../components/shell/WorkspaceLayout";
import { InlineDeleteConfirm } from "../components/ui/InlineDeleteConfirm";
import { IconButton } from "../components/ui/Tooltip";
import {
  getDocsSession,
  listDocsNotebookTree,
  saveDocsSession,
  setDocsNotebooks,
} from "../lib/docsClient";
import {
  createFolder,
  createMarkdownFile,
  deleteFile,
  discardMarkdownDraft,
  joinCloudPath,
  readMarkdownFile,
  renameFile,
  saveMarkdownCopy,
  saveMarkdownDraft,
  saveMarkdownFile,
} from "../lib/filesClient";
import { MOD_KEY } from "../lib/platform";
import { toUserFacingError } from "../lib/workspaceClient";

export type DocsViewMode = "editor" | "split" | "preview" | "rich";

interface DocTabState {
  path: string;
  name: string;
  content: string;
  savedContent: string;
  etag: Etag | null;
  dirty: boolean;
  loading: boolean;
  saving: boolean;
  draft: MarkdownDraft_Serialize | null;
  draftNotice: string | null;
  savedNotice: string | null;
  conflictOpen: boolean;
  error: UserFacingError | null;
}

interface DocsViewProps {
  notebooks: string[];
  defaultViewMode: string;
  isNextcloudConnected: boolean;
  pendingOpenPath: string | null;
  onConsumePendingOpenPath: () => void;
  onOpenSettings: () => void;
  onRevealInFiles: (cloudPath: string) => void;
  onOverviewUpdated: (overview: WorkspaceOverview_Serialize) => void;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  quickChatInspector?: React.ReactNode;
  banners?: React.ReactNode;
}

function normalizeViewMode(raw: string): DocsViewMode {
  if (raw === "editor" || raw === "preview" || raw === "rich") return raw;
  return "split";
}

function fileNameFromPath(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? "document.md";
}

function parentDirFromPath(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx <= 0 ? "/" : path.slice(0, idx);
}

function ensureMarkdownExtension(name: string): string {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return trimmed;
  return `${trimmed}.md`;
}

export function DocsView({
  notebooks,
  defaultViewMode,
  isNextcloudConnected,
  pendingOpenPath,
  onConsumePendingOpenPath,
  onOpenSettings,
  onRevealInFiles,
  onOverviewUpdated,
  sidebarOpen,
  onToggleSidebar,
  inspectorOpen,
  onToggleInspector,
  quickChatInspector,
  banners,
}: DocsViewProps) {
  const [viewMode, setViewMode] = useState<DocsViewMode>(() =>
    normalizeViewMode(defaultViewMode),
  );
  const [tabs, setTabs] = useState<DocTabState[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [recentFiles, setRecentFiles] = useState<RecentDoc[]>([]);
  const [trees, setTrees] = useState<Record<string, NotebookNode_Serialize[]>>(
    {},
  );
  const [loadingTrees, setLoadingTrees] = useState<Record<string, boolean>>({});
  const [treeErrors, setTreeErrors] = useState<Record<string, string | null>>(
    {},
  );
  const [globalError, setGlobalError] = useState<UserFacingError | null>(null);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [confirmDiscardDraft, setConfirmDiscardDraft] = useState(false);
  const [armedCloseTabPath, setArmedCloseTabPath] = useState<string | null>(
    null,
  );
  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({
    line: 1,
    col: 1,
  });

  const editorRef = useRef<CodeMirrorPaneHandle | null>(null);
  const loadSeqRef = useRef<Record<string, number>>({});
  const sessionLoadedRef = useRef(false);
  const tabsRef = useRef<DocTabState[]>(tabs);
  tabsRef.current = tabs;

  const activeTab = useMemo(
    () => tabs.find((t) => t.path === activePath) ?? null,
    [tabs, activePath],
  );

  const dirtyPaths = useMemo(
    () => new Set(tabs.filter((t) => t.dirty).map((t) => t.path)),
    [tabs],
  );

  const updateTab = useCallback(
    (path: string, updater: (prev: DocTabState) => DocTabState) => {
      setTabs((prev) =>
        prev.map((tab) => (tab.path === path ? updater(tab) : tab)),
      );
    },
    [],
  );

  const flushTabDraft = useCallback((tab: DocTabState | undefined) => {
    if (!tab || !tab.dirty || tab.loading) return;
    void saveMarkdownDraft(tab.path, tab.content, tab.etag).catch(() => {});
  }, []);

  const loadNotebookTree = useCallback(async (rootPath: string) => {
    setLoadingTrees((prev) => ({ ...prev, [rootPath]: true }));
    setTreeErrors((prev) => ({ ...prev, [rootPath]: null }));
    try {
      const nodes = await listDocsNotebookTree(rootPath);
      setTrees((prev) => ({ ...prev, [rootPath]: nodes }));
    } catch (err) {
      const uf = toUserFacingError(err);
      setTrees((prev) => ({ ...prev, [rootPath]: [] }));
      setTreeErrors((prev) => ({
        ...prev,
        [rootPath]:
          uf.code === "not_found"
            ? `Folder ${rootPath} doesn't exist yet`
            : uf.message,
      }));
    } finally {
      setLoadingTrees((prev) => ({ ...prev, [rootPath]: false }));
    }
  }, []);

  const refreshAllNotebooks = useCallback(() => {
    if (!isNextcloudConnected) return;
    for (const root of notebooks) {
      void loadNotebookTree(root);
    }
  }, [isNextcloudConnected, notebooks, loadNotebookTree]);

  useEffect(() => {
    refreshAllNotebooks();
  }, [refreshAllNotebooks]);

  const fetchTabDocument = useCallback(
    async (path: string) => {
      const nextSeq = (loadSeqRef.current[path] ?? 0) + 1;
      loadSeqRef.current[path] = nextSeq;
      updateTab(path, (t) => ({
        ...t,
        loading: true,
        error: null,
        conflictOpen: false,
      }));
      try {
        const doc = await readMarkdownFile(path);
        if (loadSeqRef.current[path] !== nextSeq) return;
        updateTab(path, (t) => ({
          ...t,
          name: doc.name,
          content: doc.content,
          savedContent: doc.content,
          etag: doc.etag,
          dirty: false,
          loading: false,
          draft: doc.draft,
          draftNotice: null,
          conflictOpen: false,
          error: null,
        }));
      } catch (err) {
        if (loadSeqRef.current[path] !== nextSeq) return;
        updateTab(path, (t) => ({
          ...t,
          loading: false,
          error: toUserFacingError(err),
        }));
      }
    },
    [updateTab],
  );

  const openDocument = useCallback(
    (path: string) => {
      const currentActive = tabsRef.current.find((t) => t.path === activePath);
      if (currentActive && currentActive.path !== path) {
        flushTabDraft(currentActive);
      }
      setConfirmOverwrite(false);
      setConfirmDiscardDraft(false);
      setArmedCloseTabPath(null);

      const exists = tabsRef.current.some((t) => t.path === path);
      if (!exists) {
        const name = fileNameFromPath(path);
        setTabs((prev) => [
          ...prev,
          {
            path,
            name,
            content: "",
            savedContent: "",
            etag: null,
            dirty: false,
            loading: true,
            saving: false,
            draft: null,
            draftNotice: null,
            savedNotice: null,
            conflictOpen: false,
            error: null,
          },
        ]);
        void fetchTabDocument(path);
      }

      setActivePath(path);
      setRecentFiles((prev) => {
        const entry: RecentDoc = {
          path,
          name: fileNameFromPath(path),
          lastOpenedAt: new Date().toISOString(),
        };
        return [entry, ...prev.filter((r) => r.path !== path)].slice(0, 20);
      });
    },
    [activePath, fetchTabDocument, flushTabDraft],
  );

  // Restore saved Docs session on mount when connected
  useEffect(() => {
    if (!isNextcloudConnected || sessionLoadedRef.current) return;
    sessionLoadedRef.current = true;
    void getDocsSession()
      .then((session) => {
        setRecentFiles(session.recentFiles);
        if (session.openTabs.length > 0 && tabsRef.current.length === 0) {
          const initialTabs: DocTabState[] = session.openTabs.map((p) => ({
            path: p,
            name: fileNameFromPath(p),
            content: "",
            savedContent: "",
            etag: null,
            dirty: false,
            loading: true,
            saving: false,
            draft: null,
            draftNotice: null,
            savedNotice: null,
            conflictOpen: false,
            error: null,
          }));
          setTabs(initialTabs);
          const nextActive = session.activeTab ?? session.openTabs[0] ?? null;
          setActivePath(nextActive);
          for (const p of session.openTabs) {
            void fetchTabDocument(p);
          }
        }
      })
      .catch(() => {});
  }, [isNextcloudConnected, fetchTabDocument]);

  // Handle cross-module "Open in Docs" requests from FilesView
  useEffect(() => {
    if (!pendingOpenPath || !isNextcloudConnected) return;
    openDocument(pendingOpenPath);
    onConsumePendingOpenPath();
  }, [
    pendingOpenPath,
    isNextcloudConnected,
    openDocument,
    onConsumePendingOpenPath,
  ]);

  // Persist open tabs & recents debounced
  useEffect(() => {
    if (!isNextcloudConnected || !sessionLoadedRef.current) return;
    const handle = window.setTimeout(() => {
      void saveDocsSession({
        openTabs: tabs.map((t) => t.path),
        activeTab: activePath,
        recentFiles,
      }).catch(() => {});
    }, 500);
    return () => window.clearTimeout(handle);
  }, [isNextcloudConnected, tabs, activePath, recentFiles]);

  // Debounced SQLite draft auto-save for active tab
  useEffect(() => {
    if (!activeTab || !activeTab.dirty || activeTab.loading) return;
    const path = activeTab.path;
    const content = activeTab.content;
    const etag = activeTab.etag;
    const handle = window.setTimeout(() => {
      void saveMarkdownDraft(path, content, etag)
        .then(() => {
          updateTab(path, (t) => ({ ...t, draftNotice: "Draft saved" }));
        })
        .catch(() => {});
    }, 800);
    return () => window.clearTimeout(handle);
  }, [activeTab, updateTab]);

  // Flush all dirty drafts on unmount or window unload
  useEffect(() => {
    const flushAll = () => {
      for (const tab of tabsRef.current) {
        if (tab.dirty && !tab.loading) {
          void saveMarkdownDraft(tab.path, tab.content, tab.etag).catch(
            () => {},
          );
        }
      }
    };
    window.addEventListener("beforeunload", flushAll);
    return () => {
      window.removeEventListener("beforeunload", flushAll);
      flushAll();
    };
  }, []);

  const handleSave = useCallback(
    async (path: string, forceOverwrite = false) => {
      const tab = tabsRef.current.find((t) => t.path === path);
      if (!tab || tab.loading || tab.saving) return;

      updateTab(path, (t) => ({ ...t, saving: true, error: null }));
      try {
        const res = await saveMarkdownFile(
          path,
          tab.content,
          tab.etag,
          forceOverwrite,
        );
        updateTab(path, (t) => ({
          ...t,
          etag: res.etag,
          savedContent: tab.content,
          dirty: false,
          saving: false,
          draft: null,
          draftNotice: null,
          conflictOpen: false,
          savedNotice: "Saved",
        }));
        setConfirmOverwrite(false);
        window.setTimeout(() => {
          updateTab(path, (t) => ({ ...t, savedNotice: null }));
        }, 2500);
      } catch (err) {
        const uf = toUserFacingError(err);
        if (uf.code === "etag_conflict") {
          updateTab(path, (t) => ({
            ...t,
            saving: false,
            conflictOpen: true,
          }));
        } else {
          updateTab(path, (t) => ({
            ...t,
            saving: false,
            error: uf,
          }));
        }
      }
    },
    [updateTab],
  );

  const handleSaveCopy = useCallback(
    async (path: string) => {
      const tab = tabsRef.current.find((t) => t.path === path);
      if (!tab || tab.saving) return;
      updateTab(path, (t) => ({ ...t, saving: true, error: null }));
      try {
        const res = await saveMarkdownCopy(path, tab.content);
        updateTab(path, (t) => ({
          ...t,
          saving: false,
          conflictOpen: false,
          dirty: false,
          draft: null,
          draftNotice: null,
          savedNotice: `Saved copy: ${fileNameFromPath(res.path)}`,
        }));
        refreshAllNotebooks();
        openDocument(res.path);
      } catch (err) {
        updateTab(path, (t) => ({
          ...t,
          saving: false,
          error: toUserFacingError(err),
        }));
      }
    },
    [updateTab, refreshAllNotebooks, openDocument],
  );

  const handleRestoreDraft = useCallback(
    (path: string) => {
      const tab = tabsRef.current.find((t) => t.path === path);
      if (!tab?.draft) return;
      updateTab(path, (t) => ({
        ...t,
        content: t.draft?.content ?? t.content,
        dirty: true,
        draft: null,
        draftNotice: "Draft restored",
      }));
    },
    [updateTab],
  );

  const handleDiscardDraft = useCallback(
    async (path: string) => {
      await discardMarkdownDraft(path).catch(() => {});
      setConfirmDiscardDraft(false);
      updateTab(path, (t) => ({
        ...t,
        draft: null,
        draftNotice: null,
      }));
    },
    [updateTab],
  );

  const closeTabImmediately = useCallback(
    (path: string) => {
      const closing = tabsRef.current.find((t) => t.path === path);
      if (closing?.dirty) {
        void discardMarkdownDraft(path).catch(() => {});
      }
      setArmedCloseTabPath(null);
      setTabs((prev) => {
        const idx = prev.findIndex((t) => t.path === path);
        const next = prev.filter((t) => t.path !== path);
        if (activePath === path) {
          const fallback = next[Math.min(idx, next.length - 1)] ?? null;
          setActivePath(fallback?.path ?? null);
        }
        return next;
      });
    },
    [activePath],
  );

  const requestCloseTab = useCallback(
    (path: string) => {
      const tab = tabsRef.current.find((t) => t.path === path);
      if (!tab) return;
      if (tab.dirty) {
        setActivePath(path);
        setArmedCloseTabPath(path);
        return;
      }
      closeTabImmediately(path);
    },
    [closeTabImmediately],
  );

  // Global Ctrl/Cmd+S shortcut when DocsView is active
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        if (!activePath) return;
        e.preventDefault();
        void handleSave(activePath, false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activePath, handleSave]);

  const handleAddNotebook = useCallback(
    async (folderPath: string) => {
      setGlobalError(null);
      try {
        const nextFolders = notebooks.includes(folderPath)
          ? notebooks
          : [...notebooks, folderPath];
        const overview = await setDocsNotebooks(nextFolders);
        onOverviewUpdated(overview);
      } catch (err) {
        setGlobalError(toUserFacingError(err));
      }
    },
    [notebooks, onOverviewUpdated],
  );

  const handleRemoveNotebook = useCallback(
    async (folderPath: string) => {
      setGlobalError(null);
      try {
        const nextFolders = notebooks.filter((f) => f !== folderPath);
        const overview = await setDocsNotebooks(nextFolders);
        onOverviewUpdated(overview);
      } catch (err) {
        setGlobalError(toUserFacingError(err));
      }
    },
    [notebooks, onOverviewUpdated],
  );

  const handleCreateNote = useCallback(
    async (parentDir: string, rawName: string) => {
      setGlobalError(null);
      const fileName = ensureMarkdownExtension(rawName);
      const targetPath = joinCloudPath(parentDir, fileName);
      const title = fileName.replace(/\.(md|markdown)$/i, "");
      try {
        if (parentDir !== "/") {
          await createFolder(parentDir).catch(() => {});
        }
        await createMarkdownFile(targetPath, `# ${title}\n\n`);
        refreshAllNotebooks();
        openDocument(targetPath);
      } catch (err) {
        setGlobalError(toUserFacingError(err));
      }
    },
    [refreshAllNotebooks, openDocument],
  );

  const handleCreateQuickNote = useCallback(() => {
    const defaultDir = notebooks[0] ?? "/Docs";
    const stamp = new Date().toISOString().slice(0, 10);
    const name = `note-${stamp}-${Math.floor(Math.random() * 900 + 100)}.md`;
    void handleCreateNote(defaultDir, name);
  }, [notebooks, handleCreateNote]);

  const handleCreateFolder = useCallback(
    async (parentDir: string, folderName: string) => {
      setGlobalError(null);
      const targetPath = joinCloudPath(parentDir, folderName.trim());
      try {
        await createFolder(targetPath);
        refreshAllNotebooks();
      } catch (err) {
        setGlobalError(toUserFacingError(err));
      }
    },
    [refreshAllNotebooks],
  );

  const handleRenameItem = useCallback(
    async (fromPath: string, newName: string) => {
      setGlobalError(null);
      const parent = parentDirFromPath(fromPath);
      const toPath = joinCloudPath(parent, newName.trim());
      if (toPath === fromPath) return;
      try {
        await renameFile(fromPath, toPath);
        setTabs((prev) =>
          prev.map((tab) =>
            tab.path === fromPath
              ? { ...tab, path: toPath, name: fileNameFromPath(toPath) }
              : tab,
          ),
        );
        if (activePath === fromPath) {
          setActivePath(toPath);
        }
        setRecentFiles((prev) =>
          prev.map((r) =>
            r.path === fromPath
              ? { ...r, path: toPath, name: fileNameFromPath(toPath) }
              : r,
          ),
        );
        refreshAllNotebooks();
      } catch (err) {
        setGlobalError(toUserFacingError(err));
      }
    },
    [activePath, refreshAllNotebooks],
  );

  const handleDeleteItem = useCallback(
    async (targetPath: string) => {
      setGlobalError(null);
      try {
        await deleteFile(targetPath);
        setTabs((prev) => {
          const remaining = prev.filter(
            (t) =>
              t.path !== targetPath && !t.path.startsWith(`${targetPath}/`),
          );
          if (
            activePath === targetPath ||
            activePath?.startsWith(`${targetPath}/`)
          ) {
            setActivePath(remaining[0]?.path ?? null);
          }
          return remaining;
        });
        setRecentFiles((prev) =>
          prev.filter(
            (r) =>
              r.path !== targetPath && !r.path.startsWith(`${targetPath}/`),
          ),
        );
        refreshAllNotebooks();
      } catch (err) {
        setGlobalError(toUserFacingError(err));
      }
    },
    [activePath, refreshAllNotebooks],
  );

  const activeStats = useMemo(() => {
    if (!activeTab) return { lines: 0, words: 0, chars: 0, readMin: 0 };
    const text = activeTab.content;
    const lines = text.length === 0 ? 0 : text.split("\n").length;
    const trimmed = text.trim();
    const words = trimmed ? trimmed.split(/\s+/).length : 0;
    const chars = text.length;
    const readMin = Math.max(1, Math.ceil(words / 200));
    return { lines, words, chars, readMin };
  }, [activeTab]);

  const headerLeft = (
    <div className="flex min-w-0 flex-1 items-center gap-1.5">
      <h1 className="sr-only">Docs</h1>
      {tabs.length === 0 ? (
        <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
          Docs
        </span>
      ) : (
        <div
          role="tablist"
          aria-label="Open documents"
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {tabs.map((tab) => {
            const isActive = tab.path === activePath;
            const isCloseArmed = armedCloseTabPath === tab.path;
            return (
              <div
                key={tab.path}
                className={`group relative flex h-7 max-w-[200px] shrink-0 items-center gap-1 rounded-md border px-2 text-xs transition-colors ${
                  isActive
                    ? "border-[var(--border-strong)] bg-[var(--bg-surface)] font-medium text-[var(--text-primary)]"
                    : "border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute right-1.5 bottom-0 left-1.5 h-[2px] rounded-t bg-[var(--accent)]"
                  />
                )}
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => openDocument(tab.path)}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      requestCloseTab(tab.path);
                    }
                  }}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                >
                  <FileText
                    className="h-3 w-3 shrink-0 text-[var(--text-muted)]"
                    strokeWidth={1.5}
                  />
                  <span className="truncate">{tab.name}</span>
                  {tab.dirty && (
                    <span
                      aria-label="Unsaved changes"
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]"
                    />
                  )}
                </button>
                {isCloseArmed ? (
                  <InlineDeleteConfirm
                    armed
                    onArm={() => setArmedCloseTabPath(tab.path)}
                    onCancel={() => setArmedCloseTabPath(null)}
                    onConfirm={() => closeTabImmediately(tab.path)}
                    label={`Discard unsaved changes in ${tab.name}`}
                    confirmLabel="Discard"
                  />
                ) : (
                  <button
                    type="button"
                    aria-label={`Close ${tab.name}`}
                    onClick={() => requestCloseTab(tab.path)}
                    className="rounded p-0.5 text-[var(--text-muted)] opacity-60 transition-opacity hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] group-hover:opacity-100"
                  >
                    <X className="h-3 w-3" strokeWidth={1.5} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {isNextcloudConnected && (
        <IconButton
          size="xs"
          label="New Markdown document"
          onClick={handleCreateQuickNote}
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
      )}
    </div>
  );

  const headerRight = isNextcloudConnected ? (
    <div className="flex items-center gap-1.5">
      {activeTab?.draftNotice && activeTab.dirty && (
        <span className="hidden text-[11px] text-[var(--text-muted)] sm:inline">
          {activeTab.draftNotice}
        </span>
      )}
      {activeTab?.savedNotice && (
        <span
          role="status"
          aria-live="polite"
          className="inline-flex items-center gap-1 text-[11px] text-[var(--status-positive-text)]"
        >
          <Check className="h-3 w-3" strokeWidth={1.5} />
          {activeTab.savedNotice}
        </span>
      )}

      {/* View Mode Switcher */}
      <div
        role="group"
        aria-label="Editor view mode"
        className="flex items-center rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] p-0.5"
      >
        <IconButton
          size="xs"
          label="Editor only"
          active={viewMode === "editor"}
          onClick={() => setViewMode("editor")}
        >
          <FileCode2 className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Split editor & preview"
          active={viewMode === "split"}
          onClick={() => setViewMode("split")}
        >
          <Columns2 className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Live preview only"
          active={viewMode === "preview"}
          onClick={() => setViewMode("preview")}
        >
          <Eye className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="xs"
          label="Rich WYSIWYG mode"
          active={viewMode === "rich"}
          onClick={() => setViewMode("rich")}
        >
          <FileText className="h-3.5 w-3.5" strokeWidth={1.5} />
        </IconButton>
      </div>

      {activeTab && (
        <button
          type="button"
          disabled={activeTab.saving || activeTab.loading || !activeTab.dirty}
          onClick={() => void handleSave(activeTab.path, false)}
          className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--accent)] px-2.5 text-xs font-medium text-white transition-colors hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          {activeTab.saving ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.5} />
          ) : (
            <Save className="h-3.5 w-3.5" strokeWidth={1.5} />
          )}
          <span>Save</span>
          <span className="mono-num hidden text-[10px] opacity-80 md:inline">
            {MOD_KEY}+S
          </span>
        </button>
      )}
    </div>
  ) : null;

  const inspectorNode = quickChatInspector ? (
    quickChatInspector
  ) : activeTab ? (
    <div className="flex h-full flex-col bg-[var(--bg-sidebar)]">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-3">
        <span className="text-xs font-medium text-[var(--text-primary)]">
          Document
        </span>
        <span className="mono-num rounded border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
          MD
        </span>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 text-xs">
        <div>
          <h2 className="mb-1.5 text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
            Properties
          </h2>
          <dl className="space-y-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2.5">
            <div className="flex items-start justify-between gap-2">
              <dt className="text-[var(--text-muted)]">Path</dt>
              <dd className="mono-num truncate text-right text-[11px] text-[var(--text-primary)]">
                {activeTab.path}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[var(--text-muted)]">Status</dt>
              <dd className="text-[11px] font-medium text-[var(--text-primary)]">
                {activeTab.dirty ? "Unsaved edits" : "Synced with Nextcloud"}
              </dd>
            </div>
            {activeTab.etag && (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--text-muted)]">ETag</dt>
                <dd className="mono-num truncate text-[11px] text-[var(--text-muted)]">
                  {activeTab.etag}
                </dd>
              </div>
            )}
          </dl>
        </div>

        <div>
          <h2 className="mb-1.5 text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
            Statistics
          </h2>
          <div className="grid grid-cols-2 gap-1.5">
            <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2">
              <p className="text-[10px] text-[var(--text-muted)] uppercase">
                Words
              </p>
              <p className="mono-num mt-0.5 text-sm font-medium text-[var(--text-primary)]">
                {activeStats.words}
              </p>
            </div>
            <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2">
              <p className="text-[10px] text-[var(--text-muted)] uppercase">
                Lines
              </p>
              <p className="mono-num mt-0.5 text-sm font-medium text-[var(--text-primary)]">
                {activeStats.lines}
              </p>
            </div>
            <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2">
              <p className="text-[10px] text-[var(--text-muted)] uppercase">
                Characters
              </p>
              <p className="mono-num mt-0.5 text-sm font-medium text-[var(--text-primary)]">
                {activeStats.chars}
              </p>
            </div>
            <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2">
              <p className="text-[10px] text-[var(--text-muted)] uppercase">
                Read time
              </p>
              <p className="mono-num mt-0.5 text-sm font-medium text-[var(--text-primary)]">
                ~{activeStats.readMin} min
              </p>
            </div>
          </div>
        </div>

        <div>
          <button
            type="button"
            onClick={() => onRevealInFiles(activeTab.path)}
            className="flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.5} />
            Reveal in Files
          </button>
        </div>
      </div>

      <div className="mono-num flex h-8 shrink-0 items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 text-[11px] text-[var(--text-muted)]">
        <span>
          Ln {cursorPos.line}, Col {cursorPos.col}
        </span>
        <span>{viewMode.toUpperCase()}</span>
      </div>
    </div>
  ) : (
    <InspectorEmptyPane
      icon={BookOpen}
      title="No document open"
      description="Open a Markdown file from a notebook or create a new document to inspect stats and structure."
      footerLeft="Docs"
      footerRight={`${tabs.length} tabs`}
    />
  );

  return (
    <WorkspaceLayout
      moduleId="docs"
      headerLeft={headerLeft}
      headerRight={headerRight}
      sidebar={
        isNextcloudConnected ? (
          <NotebooksSidebar
            notebooks={notebooks}
            trees={trees}
            loadingTrees={loadingTrees}
            treeErrors={treeErrors}
            activePath={activePath}
            dirtyPaths={dirtyPaths}
            recentFiles={recentFiles}
            onOpenFile={openDocument}
            onRefreshAll={refreshAllNotebooks}
            onAddNotebook={handleAddNotebook}
            onRemoveNotebook={handleRemoveNotebook}
            onCreateNote={handleCreateNote}
            onCreateFolder={handleCreateFolder}
            onRenameItem={handleRenameItem}
            onDeleteItem={handleDeleteItem}
          />
        ) : undefined
      }
      sidebarOpen={sidebarOpen}
      onToggleSidebar={onToggleSidebar}
      inspector={inspectorNode}
      inspectorOpen={inspectorOpen}
      onToggleInspector={onToggleInspector}
      inspectorLabel="Document inspector"
      inspectorDefaultWidth={300}
      canvasMode="edge"
      banners={banners}
    >
      {!isNextcloudConnected ? (
        <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
          <div className="w-full max-w-sm rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-6">
            <CloudOff
              className="mx-auto mb-3 h-7 w-7 text-[var(--text-muted)]"
              strokeWidth={1.5}
            />
            <h2 className="text-sm font-medium text-[var(--text-primary)]">
              Connect Nextcloud to open Docs
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
              Your notebooks, Markdown notes, and local draft backups sync
              directly with your team&apos;s Nextcloud folders.
            </p>
            <button
              type="button"
              onClick={onOpenSettings}
              className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-white transition-colors hover:bg-[var(--accent-hover)]"
            >
              <Settings className="h-3.5 w-3.5" strokeWidth={1.5} />
              Open Settings
            </button>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]">
          {globalError && (
            <div className="shrink-0 border-b border-[var(--border-hairline)] p-2.5">
              <ErrorBanner
                error={globalError}
                onDismiss={() => setGlobalError(null)}
              />
            </div>
          )}

          {!activeTab ? (
            <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
              <div className="w-full max-w-md rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-6">
                <BookOpen
                  className="mx-auto mb-3 h-7 w-7 text-[var(--accent-text)]"
                  strokeWidth={1.5}
                />
                <h2 className="text-sm font-medium text-[var(--text-primary)]">
                  Ready to write
                </h2>
                <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                  Select a Markdown file from your Notebooks sidebar, open any
                  <span className="mono-num mx-1">.md</span>
                  file from Files, or start a new document.
                </p>
                <div className="mt-4 flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={handleCreateQuickNote}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-white transition-colors hover:bg-[var(--accent-hover)]"
                  >
                    <FilePlus className="h-3.5 w-3.5" strokeWidth={1.5} />
                    New Markdown note
                  </button>
                </div>
                {recentFiles.length > 0 && (
                  <div className="mt-5 border-t border-[var(--border-hairline)] pt-3 text-left">
                    <p className="mb-1.5 text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                      Recent documents
                    </p>
                    <div className="space-y-0.5">
                      {recentFiles.slice(0, 5).map((doc) => (
                        <button
                          key={doc.path}
                          type="button"
                          onClick={() => openDocument(doc.path)}
                          className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <FileText
                              className="h-3.5 w-3.5 shrink-0 text-[var(--accent-text)]"
                              strokeWidth={1.5}
                            />
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              {doc.name}
                            </span>
                          </span>
                          <span className="mono-num shrink-0 text-[11px] text-[var(--text-muted)]">
                            {parentDirFromPath(doc.path)}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              {/* Active Tab Error Banner */}
              {activeTab.error && (
                <div className="shrink-0 border-b border-[var(--border-hairline)] p-2.5">
                  <ErrorBanner
                    error={activeTab.error}
                    onDismiss={() =>
                      updateTab(activeTab.path, (t) => ({ ...t, error: null }))
                    }
                  />
                </div>
              )}

              {/* Local SQLite Draft Recovery Banner */}
              {activeTab.draft && (
                <div
                  role="status"
                  className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2 text-xs text-[var(--text-primary)]"
                >
                  <span>
                    An unsaved local draft for{" "}
                    <span className="font-medium">{activeTab.name}</span> was
                    recovered.
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleRestoreDraft(activeTab.path)}
                      className="h-6 rounded bg-[var(--accent)] px-2 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)]"
                    >
                      Restore draft
                    </button>
                    <InlineDeleteConfirm
                      armed={confirmDiscardDraft}
                      onArm={() => setConfirmDiscardDraft(true)}
                      onCancel={() => setConfirmDiscardDraft(false)}
                      onConfirm={() => void handleDiscardDraft(activeTab.path)}
                      label="Discard recovered local draft"
                      triggerLabel="Discard"
                      confirmLabel="Discard draft"
                      tone="neutral"
                      compact
                    />
                  </div>
                </div>
              )}

              {/* HTTP 412 ETag Conflict Banner */}
              {activeTab.conflictOpen && (
                <div
                  role="alert"
                  className="shrink-0 border-b border-[var(--status-warning)]/40 bg-[var(--status-warning-soft)] px-3 py-2.5 text-xs text-[var(--text-primary)]"
                >
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-warning-text)]"
                      strokeWidth={1.5}
                    />
                    <div className="flex-1">
                      <p className="font-medium">
                        This document changed on Nextcloud while you were
                        editing
                      </p>
                      <p className="mt-0.5 text-[var(--text-secondary)]">
                        Choose how to keep your work safely without losing
                        either version.
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={activeTab.saving}
                          onClick={() => void handleSaveCopy(activeTab.path)}
                          className="h-6 rounded bg-[var(--accent)] px-2.5 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                        >
                          Save as a copy (Recommended)
                        </button>
                        <InlineDeleteConfirm
                          armed={confirmOverwrite}
                          onArm={() => setConfirmOverwrite(true)}
                          onCancel={() => setConfirmOverwrite(false)}
                          onConfirm={() => void handleSave(activeTab.path, true)}
                          label="Overwrite server version"
                          triggerLabel="Overwrite server"
                          confirmLabel="Confirm overwrite"
                          tone="danger"
                          compact
                          disabled={activeTab.saving}
                        />
                        <button
                          type="button"
                          onClick={() => void fetchTabDocument(activeTab.path)}
                          className="inline-flex h-6 items-center gap-1 rounded border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <RotateCcw className="h-3 w-3" strokeWidth={1.5} />
                          Discard &amp; reload latest
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Editor / Preview Body */}
              {activeTab.loading ? (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex flex-1 items-center justify-center gap-2 text-xs text-[var(--text-muted)]"
                >
                  <Loader2
                    className="h-4 w-4 animate-spin"
                    strokeWidth={1.5}
                  />
                  Loading {activeTab.name}…
                </div>
              ) : viewMode === "rich" ? (
                <RichWysiwygPane
                  markdown={activeTab.content}
                  docPath={activeTab.path}
                  onChange={(next) =>
                    updateTab(activeTab.path, (t) => ({
                      ...t,
                      content: next,
                      dirty: next !== t.savedContent,
                    }))
                  }
                  onSwitchToSplit={() => setViewMode("split")}
                />
              ) : viewMode === "editor" ? (
                <div className="min-h-0 flex-1 overflow-hidden">
                  <CodeMirrorPane
                    ref={editorRef}
                    value={activeTab.content}
                    onChange={(next) =>
                      updateTab(activeTab.path, (t) => ({
                        ...t,
                        content: next,
                        dirty: next !== t.savedContent,
                      }))
                    }
                    onSave={() => void handleSave(activeTab.path, false)}
                    onCursorChange={(line, col) => setCursorPos({ line, col })}
                  />
                </div>
              ) : viewMode === "preview" ? (
                <div className="min-h-0 flex-1 overflow-hidden">
                  <MarkdownPreviewPane
                    markdown={activeTab.content}
                    docPath={activeTab.path}
                  />
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 overflow-hidden">
                  <div className="min-h-0 min-w-0 flex-1 overflow-hidden border-r border-[var(--border-hairline)]">
                    <CodeMirrorPane
                      ref={editorRef}
                      value={activeTab.content}
                      onChange={(next) =>
                        updateTab(activeTab.path, (t) => ({
                          ...t,
                          content: next,
                          dirty: next !== t.savedContent,
                        }))
                      }
                      onSave={() => void handleSave(activeTab.path, false)}
                      onCursorChange={(line, col) =>
                        setCursorPos({ line, col })
                      }
                    />
                  </div>
                  <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
                    <MarkdownPreviewPane
                      markdown={activeTab.content}
                      docPath={activeTab.path}
                    />
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </WorkspaceLayout>
  );
}
