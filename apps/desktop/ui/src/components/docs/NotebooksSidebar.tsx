import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Clock,
  FilePlus,
  FileText,
  Folder,
  FolderPlus,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import type {
  NotebookNode_Serialize,
  RecentDoc,
} from "../../bindings/tauri";
import { InlineDeleteConfirm } from "../ui/InlineDeleteConfirm";
import { IconButton } from "../ui/Tooltip";

interface NotebooksSidebarProps {
  notebooks: string[];
  trees: Record<string, NotebookNode_Serialize[]>;
  loadingTrees: Record<string, boolean>;
  treeErrors: Record<string, string | null>;
  activePath: string | null;
  dirtyPaths: ReadonlySet<string>;
  recentFiles: RecentDoc[];
  onOpenFile: (path: string) => void;
  onRefreshAll: () => void;
  onAddNotebook: (folderPath: string) => Promise<void>;
  onRemoveNotebook: (folderPath: string) => Promise<void>;
  onCreateNote: (parentDir: string, fileName: string) => Promise<void>;
  onCreateFolder: (parentDir: string, folderName: string) => Promise<void>;
  onRenameItem: (fromPath: string, newName: string) => Promise<void>;
  onDeleteItem: (path: string) => Promise<void>;
}

function filterTree(
  nodes: NotebookNode_Serialize[],
  needle: string,
): NotebookNode_Serialize[] {
  if (!needle) return nodes;
  const out: NotebookNode_Serialize[] = [];
  for (const node of nodes) {
    if (node.kind === "directory") {
      const children = filterTree(node.children, needle);
      if (children.length > 0 || node.name.toLowerCase().includes(needle)) {
        out.push({ ...node, children });
      }
    } else if (
      node.name.toLowerCase().includes(needle) ||
      node.path.toLowerCase().includes(needle)
    ) {
      out.push(node);
    }
  }
  return out;
}

function notebookLabel(rootPath: string): string {
  if (rootPath === "/") return "All Files";
  return rootPath.split("/").filter(Boolean).pop() ?? rootPath;
}

export function NotebooksSidebar({
  notebooks,
  trees,
  loadingTrees,
  treeErrors,
  activePath,
  dirtyPaths,
  recentFiles,
  onOpenFile,
  onRefreshAll,
  onAddNotebook,
  onRemoveNotebook,
  onCreateNote,
  onCreateFolder,
  onRenameItem,
  onDeleteItem,
}: NotebooksSidebarProps) {
  const [filterText, setFilterText] = useState("");
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>(
    {},
  );
  const [addingNotebook, setAddingNotebook] = useState(false);
  const [newNotebookPath, setNewNotebookPath] = useState("/Docs");
  const [creatingIn, setCreatingIn] = useState<{
    parentDir: string;
    kind: "note" | "folder";
  } | null>(null);
  const [createValue, setCreateValue] = useState("");
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [armedDeletePath, setArmedDeletePath] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const needle = filterText.trim().toLowerCase();

  const filteredTrees = useMemo(() => {
    const map: Record<string, NotebookNode_Serialize[]> = {};
    for (const root of notebooks) {
      map[root] = filterTree(trees[root] ?? [], needle);
    }
    return map;
  }, [notebooks, trees, needle]);

  const filteredRecents = useMemo(() => {
    if (!needle) return recentFiles.slice(0, 8);
    return recentFiles
      .filter(
        (doc) =>
          doc.name.toLowerCase().includes(needle) ||
          doc.path.toLowerCase().includes(needle),
      )
      .slice(0, 8);
  }, [recentFiles, needle]);

  function toggleDir(path: string) {
    setCollapsedDirs((prev) => ({ ...prev, [path]: !prev[path] }));
  }

  async function handleSubmitNewNotebook(e: React.FormEvent) {
    e.preventDefault();
    const cleaned = newNotebookPath.trim();
    if (!cleaned || submitting) return;
    setSubmitting(true);
    try {
      await onAddNotebook(cleaned.startsWith("/") ? cleaned : `/${cleaned}`);
      setAddingNotebook(false);
      setNewNotebookPath("");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmitCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!creatingIn || !createValue.trim() || submitting) return;
    setSubmitting(true);
    try {
      if (creatingIn.kind === "note") {
        await onCreateNote(creatingIn.parentDir, createValue.trim());
      } else {
        await onCreateFolder(creatingIn.parentDir, createValue.trim());
      }
      setCreatingIn(null);
      setCreateValue("");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmitRename(e: React.FormEvent, fromPath: string) {
    e.preventDefault();
    if (!renameValue.trim() || submitting) return;
    setSubmitting(true);
    try {
      await onRenameItem(fromPath, renameValue.trim());
      setRenamingPath(null);
      setRenameValue("");
    } finally {
      setSubmitting(false);
    }
  }

  function renderNodes(
    nodes: NotebookNode_Serialize[],
    depth: number,
  ): React.ReactNode {
    return nodes.map((node) => {
      const paddingLeft = 8 + depth * 12;
      const isRenaming = renamingPath === node.path;

      if (isRenaming) {
        return (
          <form
            key={node.path}
            onSubmit={(e) => void handleSubmitRename(e, node.path)}
            style={{ paddingLeft }}
            className="flex items-center gap-1 py-0.5 pr-1"
          >
            <input
              type="text"
              autoFocus
              aria-label={`Rename ${node.name}`}
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setRenamingPath(null);
                }
              }}
              className="h-6 min-w-0 flex-1 rounded border border-[var(--accent)] bg-[var(--bg-surface)] px-1.5 text-xs text-[var(--text-primary)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={submitting}
              className="h-6 rounded bg-[var(--accent)] px-1.5 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
            >
              Save
            </button>
          </form>
        );
      }

      if (node.kind === "directory") {
        const isCollapsed = !needle && Boolean(collapsedDirs[node.path]);
        const isArmed = armedDeletePath === node.path;
        return (
          <div key={node.path}>
            <div
              style={{ paddingLeft }}
              className="group relative flex items-center justify-between gap-1 rounded-md py-1 pr-1 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <button
                type="button"
                aria-expanded={!isCollapsed}
                onClick={() => toggleDir(node.path)}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
              >
                {isCollapsed ? (
                  <ChevronRight
                    className="h-3 w-3 shrink-0 text-[var(--text-muted)]"
                    strokeWidth={1.5}
                  />
                ) : (
                  <ChevronDown
                    className="h-3 w-3 shrink-0 text-[var(--text-muted)]"
                    strokeWidth={1.5}
                  />
                )}
                <Folder
                  className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                  strokeWidth={1.5}
                />
                <span className="truncate">{node.name}</span>
              </button>
              <div
                className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
                  isArmed
                    ? "opacity-100"
                    : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                }`}
              >
                {!isArmed && (
                  <>
                    <IconButton
                      size="xs"
                      label={`New note in ${node.name}`}
                      onClick={() => {
                        setCollapsedDirs((p) => ({ ...p, [node.path]: false }));
                        setCreatingIn({ parentDir: node.path, kind: "note" });
                        setCreateValue("");
                      }}
                    >
                      <FilePlus className="h-3 w-3" strokeWidth={1.5} />
                    </IconButton>
                    <IconButton
                      size="xs"
                      label={`Rename ${node.name}`}
                      onClick={() => {
                        setRenamingPath(node.path);
                        setRenameValue(node.name);
                      }}
                    >
                      <Pencil className="h-3 w-3" strokeWidth={1.5} />
                    </IconButton>
                  </>
                )}
                <InlineDeleteConfirm
                  armed={isArmed}
                  onArm={() => setArmedDeletePath(node.path)}
                  onCancel={() => setArmedDeletePath(null)}
                  onConfirm={() => {
                    setArmedDeletePath(null);
                    void onDeleteItem(node.path);
                  }}
                  label={`Delete folder ${node.name}`}
                  iconClassName="h-3 w-3"
                />
              </div>
            </div>

            {creatingIn?.parentDir === node.path && (
              <form
                onSubmit={(e) => void handleSubmitCreate(e)}
                style={{ paddingLeft: paddingLeft + 14 }}
                className="my-1 flex items-center gap-1 pr-1"
              >
                <input
                  type="text"
                  autoFocus
                  placeholder={
                    creatingIn.kind === "note" ? "note-title.md" : "Folder name"
                  }
                  value={createValue}
                  onChange={(e) => setCreateValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setCreatingIn(null);
                    }
                  }}
                  className="h-6 min-w-0 flex-1 rounded border border-[var(--accent)] bg-[var(--bg-surface)] px-1.5 text-xs text-[var(--text-primary)] focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={submitting}
                  className="h-6 rounded bg-[var(--accent)] px-1.5 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  Add
                </button>
              </form>
            )}

            {!isCollapsed && node.children.length > 0 && (
              <div>{renderNodes(node.children, depth + 1)}</div>
            )}
          </div>
        );
      }

      const isActive = activePath === node.path;
      const isDirty = dirtyPaths.has(node.path);
      const isArmed = armedDeletePath === node.path;

      return (
        <div
          key={node.path}
          style={{ paddingLeft: paddingLeft + 6 }}
          className={`group relative flex items-center justify-between gap-1 rounded-md py-1 pr-1 text-xs transition-colors ${
            isActive
              ? "bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          {isActive && (
            <span
              aria-hidden="true"
              className="absolute top-1 bottom-1 left-0 w-[2px] rounded-r bg-[var(--accent)]"
            />
          )}
          <button
            type="button"
            aria-current={isActive ? "page" : undefined}
            onClick={() => onOpenFile(node.path)}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            <FileText
              className={`h-3.5 w-3.5 shrink-0 ${
                isActive ? "text-[var(--accent-text)]" : "text-[var(--text-muted)]"
              }`}
              strokeWidth={1.5}
            />
            <span className="truncate">{node.name}</span>
            {isDirty && (
              <span
                aria-label="Unsaved changes"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)]"
              />
            )}
          </button>
          <div
            className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
              isArmed
                ? "opacity-100"
                : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
            }`}
          >
            {!isArmed && (
              <IconButton
                size="xs"
                label={`Rename ${node.name}`}
                onClick={() => {
                  setRenamingPath(node.path);
                  setRenameValue(node.name);
                }}
              >
                <Pencil className="h-3 w-3" strokeWidth={1.5} />
              </IconButton>
            )}
            <InlineDeleteConfirm
              armed={isArmed}
              onArm={() => setArmedDeletePath(node.path)}
              onCancel={() => setArmedDeletePath(null)}
              onConfirm={() => {
                setArmedDeletePath(null);
                void onDeleteItem(node.path);
              }}
              label={`Delete ${node.name}`}
              iconClassName="h-3 w-3"
            />
          </div>
        </div>
      );
    });
  }

  return (
    <div className="flex h-full flex-col">
      {/* Sidebar Filter Bar */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] p-2">
        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
            strokeWidth={1.5}
          />
          <input
            type="text"
            aria-label="Filter notebooks and documents"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && filterText) {
                e.preventDefault();
                setFilterText("");
              }
            }}
            placeholder="Filter docs…"
            className="h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] pr-6 pl-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
          />
          {filterText && (
            <button
              type="button"
              aria-label="Clear filter"
              onClick={() => setFilterText("")}
              className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" strokeWidth={1.5} />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Notebooks & Recents */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-2.5">
        {/* Notebooks Section */}
        <div>
          <div className="mb-1 flex items-center justify-between px-1.5">
            <h2 className="text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
              Notebooks
            </h2>
            <div className="flex items-center gap-0.5">
              <IconButton
                size="xs"
                label="Add notebook folder"
                onClick={() => {
                  setAddingNotebook((prev) => !prev);
                  setNewNotebookPath("/Docs");
                }}
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.5} />
              </IconButton>
              <IconButton
                size="xs"
                label="Refresh notebooks"
                onClick={onRefreshAll}
              >
                <RefreshCw className="h-3 w-3" strokeWidth={1.5} />
              </IconButton>
            </div>
          </div>

          {addingNotebook && (
            <form
              onSubmit={(e) => void handleSubmitNewNotebook(e)}
              className="mb-2 space-y-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2"
            >
              <label
                htmlFor="docs-new-notebook-path"
                className="block text-[11px] font-medium text-[var(--text-secondary)]"
              >
                Nextcloud folder path
              </label>
              <input
                id="docs-new-notebook-path"
                type="text"
                autoFocus
                value={newNotebookPath}
                onChange={(e) => setNewNotebookPath(e.target.value)}
                placeholder="/Docs or /Engineering"
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setAddingNotebook(false);
                  }
                }}
                className="mono-num h-7 w-full rounded border border-[var(--border-strong)] bg-[var(--bg-app)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              <div className="flex items-center justify-end gap-1">
                <button
                  type="button"
                  onClick={() => setAddingNotebook(false)}
                  className="h-6 rounded border border-[var(--border-strong)] px-2 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting || !newNotebookPath.trim()}
                  className="h-6 rounded bg-[var(--accent)] px-2 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                >
                  Add
                </button>
              </div>
            </form>
          )}

          {notebooks.length === 0 ? (
            <p className="px-2 py-2 text-[11px] text-[var(--text-muted)]">
              No notebook folders pinned yet. Click + to add a Nextcloud folder.
            </p>
          ) : (
            <div className="space-y-2">
              {notebooks.map((root) => {
                const isCollapsed = !needle && Boolean(collapsedDirs[`root:${root}`]);
                const nodes = filteredTrees[root] ?? [];
                const isLoading = Boolean(loadingTrees[root]);
                const errText = treeErrors[root];
                return (
                  <div key={root} className="space-y-0.5">
                    <div className="group flex items-center justify-between gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]">
                      <button
                        type="button"
                        aria-expanded={!isCollapsed}
                        onClick={() => toggleDir(`root:${root}`)}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        {isCollapsed ? (
                          <ChevronRight
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                            strokeWidth={1.5}
                          />
                        ) : (
                          <ChevronDown
                            className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                            strokeWidth={1.5}
                          />
                        )}
                        <BookOpen
                          className="h-3.5 w-3.5 shrink-0 text-[var(--accent-text)]"
                          strokeWidth={1.5}
                        />
                        <span className="truncate">{notebookLabel(root)}</span>
                      </button>
                      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                        <IconButton
                          size="xs"
                          label={`New note in ${notebookLabel(root)}`}
                          onClick={() => {
                            setCollapsedDirs((p) => ({
                              ...p,
                              [`root:${root}`]: false,
                            }));
                            setCreatingIn({ parentDir: root, kind: "note" });
                            setCreateValue("");
                          }}
                        >
                          <FilePlus className="h-3 w-3" strokeWidth={1.5} />
                        </IconButton>
                        <IconButton
                          size="xs"
                          label={`New subfolder in ${notebookLabel(root)}`}
                          onClick={() => {
                            setCollapsedDirs((p) => ({
                              ...p,
                              [`root:${root}`]: false,
                            }));
                            setCreatingIn({ parentDir: root, kind: "folder" });
                            setCreateValue("");
                          }}
                        >
                          <FolderPlus className="h-3 w-3" strokeWidth={1.5} />
                        </IconButton>
                        {notebooks.length > 1 && (
                          <IconButton
                            size="xs"
                            label={`Remove ${notebookLabel(root)} from notebooks`}
                            onClick={() => void onRemoveNotebook(root)}
                          >
                            <X className="h-3 w-3" strokeWidth={1.5} />
                          </IconButton>
                        )}
                      </div>
                    </div>

                    {creatingIn?.parentDir === root && (
                      <form
                        onSubmit={(e) => void handleSubmitCreate(e)}
                        className="my-1 flex items-center gap-1 pl-4 pr-1"
                      >
                        <input
                          type="text"
                          autoFocus
                          placeholder={
                            creatingIn.kind === "note"
                              ? "note-title.md"
                              : "Folder name"
                          }
                          value={createValue}
                          onChange={(e) => setCreateValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.preventDefault();
                              setCreatingIn(null);
                            }
                          }}
                          className="h-6 min-w-0 flex-1 rounded border border-[var(--accent)] bg-[var(--bg-surface)] px-1.5 text-xs text-[var(--text-primary)] focus:outline-none"
                        />
                        <button
                          type="submit"
                          disabled={submitting}
                          className="h-6 rounded bg-[var(--accent)] px-1.5 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                        >
                          Add
                        </button>
                      </form>
                    )}

                    {!isCollapsed && (
                      <div className="space-y-0.5">
                        {isLoading ? (
                          <div className="flex items-center gap-1.5 px-4 py-1.5 text-[11px] text-[var(--text-muted)]">
                            <Loader2
                              className="h-3 w-3 animate-spin"
                              strokeWidth={1.5}
                            />
                            Loading…
                          </div>
                        ) : errText ? (
                          <p className="px-4 py-1 text-[11px] text-[var(--text-muted)]">
                            {errText}
                          </p>
                        ) : nodes.length === 0 ? (
                          <p className="px-4 py-1 text-[11px] text-[var(--text-muted)]">
                            {needle ? "No matching notes" : "No Markdown files"}
                          </p>
                        ) : (
                          renderNodes(nodes, 1)
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Recent Documents */}
        {filteredRecents.length > 0 && (
          <div>
            <h2 className="mb-1 px-1.5 text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
              Recent
            </h2>
            <div className="space-y-0.5">
              {filteredRecents.map((doc) => {
                const isActive = activePath === doc.path;
                return (
                  <button
                    key={doc.path}
                    type="button"
                    onClick={() => onOpenFile(doc.path)}
                    className={`relative flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors ${
                      isActive
                        ? "bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Clock
                      className="h-3 w-3 shrink-0 text-[var(--text-muted)]"
                      strokeWidth={1.5}
                    />
                    <span className="truncate">{doc.name}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Summary Footer */}
      <div className="mono-num flex h-8 shrink-0 items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 text-[11px] text-[var(--text-muted)]">
        <span>{notebooks.length} {notebooks.length === 1 ? "notebook" : "notebooks"}</span>
        <span>
          {dirtyPaths.size > 0 ? `${dirtyPaths.size} unsaved` : "Synced"}
        </span>
      </div>
    </div>
  );
}
