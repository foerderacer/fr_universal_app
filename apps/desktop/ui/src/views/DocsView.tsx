import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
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
  RefreshCw,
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
import { hasActiveOverlay } from "../lib/shortcuts";
import { toUserFacingError } from "../lib/workspaceClient";

export type DocsViewMode = "editor" | "split" | "preview" | "rich";

interface DocTabState {
  path: string;
  name: string;
  content: string;
  savedContent: string;
  etag: Etag | null;
  serverEtag: Etag | null;
  loaded: boolean;
  revision: number;
  reloadEpoch: number;
  dirty: boolean;
  loading: boolean;
  saving: boolean;
  draft: MarkdownDraft_Serialize | null;
  draftNotice: string | null;
  savedNotice: string | null;
  conflictOpen: boolean;
  error: UserFacingError | null;
}

interface FilesMutatedPayload {
  kind: "renamed" | "deleted";
  path: string;
  newPath: string | null;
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

function matchesPathOrSubtree(path: string, target: string): boolean {
  if (path === target) return true;
  const prefix = target === "/" ? "/" : `${target}/`;
  return path.startsWith(prefix);
}

function remapPathPrefix(path: string, from: string, to: string): string {
  if (path === from) return to;
  const prefix = from === "/" ? "/" : `${from}/`;
  if (path.startsWith(prefix)) {
    const rest = path.slice(prefix.length);
    return to === "/" ? `/${rest}` : `${to}/${rest}`;
  }
  return path;
}

function makeEmptyTab(path: string): DocTabState {
  return {
    path,
    name: fileNameFromPath(path),
    content: "",
    savedContent: "",
    etag: null,
    serverEtag: null,
    loaded: false,
    revision: 0,
    reloadEpoch: 0,
    dirty: false,
    loading: true,
    saving: false,
    draft: null,
    draftNotice: null,
    savedNotice: null,
    conflictOpen: false,
    error: null,
  };
}

function tabDomId(index: number): string {
  return `docs-tab-${index}`;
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
  const [sessionHydrated, setSessionHydrated] = useState(false);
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
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const loadSeqRef = useRef<Record<string, number>>({});
  const sessionFetchStartedRef = useRef(false);
  const savingPathsRef = useRef<Set<string>>(new Set());
  const tabsRef = useRef<DocTabState[]>(tabs);
  tabsRef.current = tabs;
  const activePathRef = useRef<string | null>(activePath);
  activePathRef.current = activePath;

  const activeTabIndex = useMemo(
    () => tabs.findIndex((t) => t.path === activePath),
    [tabs, activePath],
  );
  const activeTab = activeTabIndex >= 0 ? tabs[activeTabIndex] : null;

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
    if (!tab || !tab.dirty || !tab.loaded || tab.loading) return;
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
          serverEtag: doc.etag,
          loaded: true,
          reloadEpoch: t.reloadEpoch + 1,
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
    (path: string, options?: { skipFlushPath?: string }) => {
      const currentActive = tabsRef.current.find(
        (t) => t.path === activePathRef.current,
      );
      if (
        currentActive &&
        currentActive.path !== path &&
        currentActive.path !== options?.skipFlushPath
      ) {
        flushTabDraft(currentActive);
      }
      setConfirmOverwrite(false);
      setConfirmDiscardDraft(false);
      setArmedCloseTabPath(null);

      const exists = tabsRef.current.some((t) => t.path === path);
      if (!exists) {
        setTabs((prev) =>
          prev.some((t) => t.path === path) ? prev : [...prev, makeEmptyTab(path)],
        );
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
    [fetchTabDocument, flushTabDraft],
  );

  // Restore saved Docs session on mount when connected, merging with any tabs already opened
  // (for example, an incoming "Open in Docs" handoff from Files).
  useEffect(() => {
    if (!isNextcloudConnected || sessionFetchStartedRef.current) return;
    sessionFetchStartedRef.current = true;
    void getDocsSession()
      .then((session) => {
        setRecentFiles((prev) => {
          const seen = new Set(prev.map((r) => r.path));
          const merged = [...prev];
          for (const doc of session.recentFiles) {
            if (!seen.has(doc.path)) {
              seen.add(doc.path);
              merged.push(doc);
            }
          }
          return merged.slice(0, 20);
        });

        const existing = new Set(tabsRef.current.map((t) => t.path));
        const toFetch = session.openTabs.filter((p) => !existing.has(p));

        if (toFetch.length > 0) {
          setTabs((prev) => {
            const seen = new Set(prev.map((t) => t.path));
            const restored = toFetch
              .filter((p) => !seen.has(p))
              .map((p) => makeEmptyTab(p));
            return [...restored, ...prev];
          });
        }

        setActivePath((prev) => {
          if (prev) return prev;
          return session.activeTab ?? session.openTabs[0] ?? null;
        });

        for (const p of toFetch) {
          void fetchTabDocument(p);
        }
      })
      .catch(() => {})
      .finally(() => {
        setSessionHydrated(true);
      });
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

  // Reconcile open tabs and recents when Files or another module renames or deletes items
  const applyExternalRename = useCallback((fromPath: string, toPath: string) => {
    setTabs((prev) => {
      const mapped = prev.map((tab) => {
        if (!matchesPathOrSubtree(tab.path, fromPath)) return tab;
        const nextPath = remapPathPrefix(tab.path, fromPath, toPath);
        return {
          ...tab,
          path: nextPath,
          name: fileNameFromPath(nextPath),
        };
      });
      // Deduplicate in case destination tab was somehow already open
      const seen = new Set<string>();
      return mapped.filter((t) => {
        if (seen.has(t.path)) return false;
        seen.add(t.path);
        return true;
      });
    });
    setActivePath((prev) =>
      prev && matchesPathOrSubtree(prev, fromPath)
        ? remapPathPrefix(prev, fromPath, toPath)
        : prev,
    );
    setRecentFiles((prev) =>
      prev.map((r) => {
        if (!matchesPathOrSubtree(r.path, fromPath)) return r;
        const nextPath = remapPathPrefix(r.path, fromPath, toPath);
        return {
          ...r,
          path: nextPath,
          name: fileNameFromPath(nextPath),
        };
      }),
    );
  }, []);

  const applyExternalDelete = useCallback((deletedPath: string) => {
    setTabs((prev) => {
      const next: DocTabState[] = [];
      for (const tab of prev) {
        if (!matchesPathOrSubtree(tab.path, deletedPath)) {
          next.push(tab);
        } else if (tab.dirty && tab.loaded) {
          // Keep dirty tab open with an explicit warning so edits are never silently discarded
          void saveMarkdownDraft(tab.path, tab.content, tab.etag).catch(
            () => {},
          );
          next.push({
            ...tab,
            error: {
              code: "not_found",
              title: "File removed from Nextcloud",
              message:
                "This file was deleted elsewhere. Your unsaved edits are still open here — save a copy or close the tab.",
              recoveryHint: "Use Save as a copy to preserve your changes.",
              technicalDetails: deletedPath,
            },
          });
        }
      }
      setActivePath((cur) => {
        if (!cur) return cur;
        if (next.some((t) => t.path === cur)) return cur;
        return next[0]?.path ?? null;
      });
      return next;
    });
    setRecentFiles((prev) =>
      prev.filter((r) => !matchesPathOrSubtree(r.path, deletedPath)),
    );
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<FilesMutatedPayload>("fr:files-mutated", (event) => {
      if (disposed) return;
      const payload = event.payload;
      if (payload.kind === "renamed" && payload.newPath) {
        applyExternalRename(payload.path, payload.newPath);
        refreshAllNotebooks();
      } else if (payload.kind === "deleted") {
        applyExternalDelete(payload.path);
        refreshAllNotebooks();
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [applyExternalRename, applyExternalDelete, refreshAllNotebooks]);

  // Persist open tabs & recents debounced (only after initial session hydration completes)
  useEffect(() => {
    if (!isNextcloudConnected || !sessionHydrated) return;
    const handle = window.setTimeout(() => {
      void saveDocsSession({
        openTabs: tabs.map((t) => t.path),
        activeTab: activePath,
        recentFiles,
      }).catch(() => {});
    }, 500);
    return () => window.clearTimeout(handle);
  }, [isNextcloudConnected, sessionHydrated, tabs, activePath, recentFiles]);

  // Debounced SQLite draft auto-save for active tab
  useEffect(() => {
    if (!activeTab || !activeTab.dirty || !activeTab.loaded || activeTab.loading)
      return;
    const path = activeTab.path;
    const content = activeTab.content;
    const etag = activeTab.etag;
    const revision = activeTab.revision;
    const handle = window.setTimeout(() => {
      void saveMarkdownDraft(path, content, etag)
        .then(() => {
          updateTab(path, (t) =>
            t.revision === revision ? { ...t, draftNotice: "Draft saved" } : t,
          );
        })
        .catch(() => {});
    }, 800);
    return () => window.clearTimeout(handle);
  }, [activeTab, updateTab]);

  // Flush all dirty drafts on unmount or window unload
  useEffect(() => {
    const flushAll = () => {
      for (const tab of tabsRef.current) {
        if (tab.dirty && tab.loaded && !tab.loading) {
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
      if (savingPathsRef.current.has(path)) return;
      const tab = tabsRef.current.find((t) => t.path === path);
      if (!tab || !tab.loaded || tab.loading || tab.saving) return;
      if (!forceOverwrite && !tab.etag) return;

      const snapshotContent = tab.content;
      const snapshotRevision = tab.revision;
      const snapshotEtag = tab.etag;

      savingPathsRef.current.add(path);
      updateTab(path, (t) => ({ ...t, saving: true, error: null }));
      try {
        const res = await saveMarkdownFile(
          path,
          snapshotContent,
          snapshotEtag,
          forceOverwrite,
        );
        const latestTab = tabsRef.current.find((t) => t.path === path);
        const editedDuringSave = Boolean(
          latestTab &&
            (latestTab.revision !== snapshotRevision ||
              latestTab.content !== snapshotContent),
        );
        const followupContent =
          editedDuringSave && latestTab ? latestTab.content : null;

        updateTab(path, (t) => {
          const stillEdited =
            t.revision !== snapshotRevision || t.content !== snapshotContent;
          return {
            ...t,
            etag: res.etag,
            serverEtag: res.etag,
            savedContent: snapshotContent,
            dirty: stillEdited,
            saving: false,
            draft: null,
            draftNotice: stillEdited ? "Saving newer edits…" : null,
            conflictOpen: false,
            savedNotice: stillEdited ? "Saved earlier snapshot" : "Saved",
          };
        });
        if (followupContent !== null) {
          void saveMarkdownDraft(path, followupContent, res.etag)
            .then(() => {
              updateTab(path, (t) => ({ ...t, draftNotice: "Draft saved" }));
            })
            .catch(() => {});
        }
        setConfirmOverwrite(false);
        window.setTimeout(() => {
          updateTab(path, (t) => ({ ...t, savedNotice: null }));
        }, 2500);
      } catch (err) {
        const uf = toUserFacingError(err);
        if (uf.code === "conflict") {
          const latest = tabsRef.current.find((t) => t.path === path);
          if (latest) {
            void saveMarkdownDraft(path, latest.content, latest.etag)
              .then(() => {
                updateTab(path, (t) => ({ ...t, draftNotice: "Draft saved" }));
              })
              .catch(() => {});
          }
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
      } finally {
        savingPathsRef.current.delete(path);
      }
    },
    [updateTab],
  );

  const handleSaveCopy = useCallback(
    async (path: string) => {
      if (savingPathsRef.current.has(path)) return;
      const tab = tabsRef.current.find((t) => t.path === path);
      if (!tab || !tab.loaded || tab.saving) return;

      const snapshotContent = tab.content;
      const snapshotRevision = tab.revision;

      savingPathsRef.current.add(path);
      updateTab(path, (t) => ({ ...t, saving: true, error: null }));
      try {
        const res = await saveMarkdownCopy(path, snapshotContent);
        const latestTab = tabsRef.current.find((t) => t.path === path);
        const editedDuringCopy = Boolean(
          latestTab &&
            (latestTab.revision !== snapshotRevision ||
              latestTab.content !== snapshotContent),
        );
        const followupDraft =
          editedDuringCopy && latestTab
            ? { content: latestTab.content, etag: latestTab.etag }
            : null;

        updateTab(path, (t) => {
          const stillEdited =
            t.revision !== snapshotRevision || t.content !== snapshotContent;
          return {
            ...t,
            saving: false,
            conflictOpen: stillEdited ? t.conflictOpen : false,
            dirty: stillEdited,
            draft: null,
            draftNotice: stillEdited ? "Draft saved" : null,
            savedNotice: `Saved copy: ${fileNameFromPath(res.path)}`,
          };
        });
        if (followupDraft !== null) {
          void saveMarkdownDraft(
            path,
            followupDraft.content,
            followupDraft.etag,
          ).catch(() => {});
        }
        refreshAllNotebooks();
        openDocument(res.path, {
          skipFlushPath: !editedDuringCopy ? path : undefined,
        });
      } catch (err) {
        updateTab(path, (t) => ({
          ...t,
          saving: false,
          error: toUserFacingError(err),
        }));
      } finally {
        savingPathsRef.current.delete(path);
      }
    },
    [updateTab, refreshAllNotebooks, openDocument],
  );

  const handleRestoreDraft = useCallback(
    (path: string) => {
      const tab = tabsRef.current.find((t) => t.path === path);
      if (!tab?.draft) return;
      const draft = tab.draft;
      const unknownBase = !draft.baseEtag;
      const divergedFromServer = Boolean(
        draft.baseEtag && tab.serverEtag && draft.baseEtag !== tab.serverEtag,
      );
      updateTab(path, (t) => ({
        ...t,
        content: draft.content,
        // Never substitute the current server ETag when baseEtag is null — keep null so
        // ordinary conditional save cannot silently overwrite newer Nextcloud content.
        etag: draft.baseEtag ?? null,
        revision: t.revision + 1,
        reloadEpoch: t.reloadEpoch + 1,
        dirty: true,
        draft: null,
        conflictOpen: unknownBase || divergedFromServer,
        draftNotice: unknownBase
          ? "Draft restored (unknown base revision)"
          : divergedFromServer
            ? "Draft restored (older revision)"
            : "Draft restored",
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

  const closeTabImmediately = useCallback((path: string) => {
    const closing = tabsRef.current.find((t) => t.path === path);
    if (closing?.dirty) {
      void discardMarkdownDraft(path).catch(() => {});
    }
    setArmedCloseTabPath(null);
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.path === path);
      const next = prev.filter((t) => t.path !== path);
      setActivePath((cur) => {
        if (cur !== path) return cur;
        const fallback = next[Math.min(idx, next.length - 1)] ?? null;
        return fallback?.path ?? null;
      });
      return next;
    });
  }, []);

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

  // Single authoritative Ctrl/Cmd+S shortcut handler for DocsView
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || hasActiveOverlay()) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        const targetPath = activePathRef.current;
        if (!targetPath) return;
        e.preventDefault();
        void handleSave(targetPath, false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave]);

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

      // Flush any dirty drafts under the renamed path so SQLite rekeys the latest edits
      for (const tab of tabsRef.current) {
        if (
          tab.dirty &&
          tab.loaded &&
          matchesPathOrSubtree(tab.path, fromPath)
        ) {
          await saveMarkdownDraft(tab.path, tab.content, tab.etag).catch(
            () => {},
          );
        }
      }

      try {
        await renameFile(fromPath, toPath);
        applyExternalRename(fromPath, toPath);
        refreshAllNotebooks();
      } catch (err) {
        setGlobalError(toUserFacingError(err));
      }
    },
    [applyExternalRename, refreshAllNotebooks],
  );

  const handleDeleteItem = useCallback(
    async (targetPath: string) => {
      setGlobalError(null);
      const dirtyAffected = tabsRef.current.filter(
        (t) => t.dirty && matchesPathOrSubtree(t.path, targetPath),
      );
      if (dirtyAffected.length > 0) {
        setGlobalError({
          code: "unsaved_changes",
          title: "Save or discard unsaved tabs first",
          message: `Cannot delete ${fileNameFromPath(targetPath)} while ${dirtyAffected.map((t) => t.name).join(", ")} ${dirtyAffected.length === 1 ? "has" : "have"} unsaved edits.`,
          recoveryHint:
            "Save or close the affected tab(s), then delete the item.",
          technicalDetails: null,
        });
        return;
      }

      try {
        await deleteFile(targetPath);
        applyExternalDelete(targetPath);
        refreshAllNotebooks();
      } catch (err) {
        setGlobalError(toUserFacingError(err));
      }
    },
    [applyExternalDelete, refreshAllNotebooks],
  );

  const handleTabListKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (
        e.key !== "ArrowRight" &&
        e.key !== "ArrowLeft" &&
        e.key !== "Home" &&
        e.key !== "End"
      ) {
        return;
      }
      const tabButtons = Array.from(
        tabListRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ??
          [],
      );
      if (tabButtons.length === 0) return;
      const curIdx = tabButtons.findIndex((b) => b === document.activeElement);
      if (curIdx === -1) return;
      e.preventDefault();
      e.stopPropagation();
      let nextIdx = curIdx;
      if (e.key === "ArrowRight") nextIdx = (curIdx + 1) % tabButtons.length;
      else if (e.key === "ArrowLeft")
        nextIdx = (curIdx - 1 + tabButtons.length) % tabButtons.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = tabButtons.length - 1;
      tabButtons[nextIdx]?.focus();
      const targetTab = tabs[nextIdx];
      if (targetTab) {
        openDocument(targetTab.path);
      }
    },
    [tabs, openDocument],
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
          ref={tabListRef}
          role="tablist"
          aria-label="Open documents"
          onKeyDown={handleTabListKeyDown}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
        >
          {tabs.map((tab, idx) => {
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
                  id={tabDomId(idx)}
                  type="button"
                  role="tab"
                  tabIndex={isActive ? 0 : -1}
                  aria-selected={isActive}
                  aria-controls="docs-active-tabpanel"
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

  const canSaveActive = Boolean(
    activeTab &&
      activeTab.loaded &&
      !activeTab.loading &&
      !activeTab.saving &&
      activeTab.dirty &&
      activeTab.etag,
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
          disabled={!canSaveActive}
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
                {!activeTab.loaded
                  ? "Unavailable"
                  : activeTab.dirty
                    ? "Unsaved edits"
                    : "Synced with Nextcloud"}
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

  const handleEditorContentChange = useCallback(
    (tabPath: string, next: string) => {
      updateTab(tabPath, (t) => ({
        ...t,
        content: next,
        revision: t.revision + 1,
        dirty: next !== t.savedContent,
      }));
    },
    [updateTab],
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
            <div
              id="docs-active-tabpanel"
              role="tabpanel"
              aria-labelledby={
                activeTabIndex >= 0 ? tabDomId(activeTabIndex) : undefined
              }
              className="flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              {/* Active Tab Error Banner */}
              {activeTab.error && (
                <div className="shrink-0 space-y-2 border-b border-[var(--border-hairline)] p-2.5">
                  <ErrorBanner
                    error={activeTab.error}
                    onDismiss={() =>
                      updateTab(activeTab.path, (t) => ({ ...t, error: null }))
                    }
                  />
                  {activeTab.error.code === "not_found" &&
                    activeTab.loaded &&
                    activeTab.dirty && (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={activeTab.saving}
                          onClick={() => void handleSaveCopy(activeTab.path)}
                          className="h-6 rounded bg-[var(--accent)] px-2.5 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                        >
                          Save as a copy
                        </button>
                      </div>
                    )}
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
                    {(!activeTab.draft.baseEtag ||
                      (activeTab.serverEtag &&
                        activeTab.draft.baseEtag !== activeTab.serverEtag)) && (
                      <span className="ml-1 text-[var(--status-warning-text)]">
                        {!activeTab.draft.baseEtag
                          ? "Original server revision is unknown; restoring will prompt how to save safely."
                          : "Nextcloud also has a newer revision; restoring will prompt how to resolve."}
                      </span>
                    )}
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
              ) : !activeTab.loaded ? (
                <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
                  <div className="w-full max-w-sm rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-5">
                    <AlertTriangle
                      className="mx-auto mb-2.5 h-6 w-6 text-[var(--status-warning-text)]"
                      strokeWidth={1.5}
                    />
                    <p className="text-xs font-medium text-[var(--text-primary)]">
                      Couldn&apos;t load {activeTab.name}
                    </p>
                    <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                      Editing is disabled until the file loads from Nextcloud so
                      existing content is never overwritten accidentally.
                    </p>
                    <button
                      type="button"
                      onClick={() => void fetchTabDocument(activeTab.path)}
                      className="mt-3 inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-hover)]"
                    >
                      <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.5} />
                      Retry load
                    </button>
                  </div>
                </div>
              ) : viewMode === "rich" ? (
                <RichWysiwygPane
                  key={`${activeTab.path}#${activeTab.reloadEpoch}`}
                  markdown={activeTab.content}
                  docPath={activeTab.path}
                  onChange={(next) =>
                    handleEditorContentChange(activeTab.path, next)
                  }
                  onSwitchToSplit={() => setViewMode("split")}
                />
              ) : viewMode === "editor" ? (
                <div className="min-h-0 flex-1 overflow-hidden">
                  <CodeMirrorPane
                    key={`${activeTab.path}#${activeTab.reloadEpoch}`}
                    ref={editorRef}
                    value={activeTab.content}
                    onChange={(next) =>
                      handleEditorContentChange(activeTab.path, next)
                    }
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
                      key={`${activeTab.path}#${activeTab.reloadEpoch}`}
                      ref={editorRef}
                      value={activeTab.content}
                      onChange={(next) =>
                        handleEditorContentChange(activeTab.path, next)
                      }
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
            </div>
          )}
        </div>
      )}
    </WorkspaceLayout>
  );
}
