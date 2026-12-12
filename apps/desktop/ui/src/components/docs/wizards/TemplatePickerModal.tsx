import { FilePlus2, FileText, FolderCog, Sparkles, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DocTemplateItem_Serialize } from "../../../bindings/tauri";
import {
  createDocFromTemplate,
  listDocsTemplates,
} from "../../../lib/docsClient";
import { toUserFacingError } from "../../../lib/workspaceClient";
import { IconButton } from "../../ui/Tooltip";
import { Modal } from "../../ui/Modal";

interface TemplatePickerModalProps {
  defaultFolder: string;
  templatesFolder: string | null;
  onUpdateTemplatesFolder?: (folderPath: string | null) => Promise<void>;
  onCreated: (createdPath: string) => void;
  onClose: () => void;
}

function slugifyFileStem(title: string): string {
  const cleaned = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "untitled-note";
}

export function TemplatePickerModal({
  defaultFolder,
  templatesFolder,
  onUpdateTemplatesFolder,
  onCreated,
  onClose,
}: TemplatePickerModalProps) {
  const [templates, setTemplates] = useState<DocTemplateItem_Serialize[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string>("");
  const [title, setTitle] = useState("New Engineering Note");
  const [folder, setFolder] = useState(defaultFolder || "/Docs");
  const [fileName, setFileName] = useState("new-engineering-note.md");
  const [fileNameEdited, setFileNameEdited] = useState(false);
  const [creating, setCreating] = useState(false);
  const [templatesFolderInput, setTemplatesFolderInput] = useState(
    templatesFolder ?? "",
  );
  const [savingTemplatesFolder, setSavingTemplatesFolder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setTemplatesFolderInput(templatesFolder ?? "");
  }, [templatesFolder]);

  const reloadTemplates = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const items = await listDocsTemplates();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setTemplates(items);
      setSelectedId((prev) =>
        items.some((t) => t.id === prev) ? prev : (items[0]?.id ?? ""),
      );
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setError(toUserFacingError(err).message);
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void reloadTemplates();
  }, [reloadTemplates]);

  const busy = creating || savingTemplatesFolder;
  const handleSafeClose = () => {
    if (busy) return;
    onClose();
  };

  async function handleSaveTemplatesFolder(nextValue: string | null) {
    if (!onUpdateTemplatesFolder || busy) return;
    setSavingTemplatesFolder(true);
    setError(null);
    try {
      const normalized = nextValue?.trim() ? nextValue.trim() : null;
      await onUpdateTemplatesFolder(normalized);
      if (!mountedRef.current) return;
      setTemplatesFolderInput(normalized ?? "");
      await reloadTemplates();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(toUserFacingError(err).message);
    } finally {
      if (mountedRef.current) {
        setSavingTemplatesFolder(false);
      }
    }
  }

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === selectedId) ?? templates[0] ?? null,
    [templates, selectedId],
  );

  function handleTitleChange(nextTitle: string) {
    setTitle(nextTitle);
    if (!fileNameEdited) {
      setFileName(`${slugifyFileStem(nextTitle)}.md`);
    }
  }

  async function handleCreate() {
    if (!selectedTemplate || busy) return;
    const trimmedFolder = folder.trim().replace(/\/+$/, "") || "";
    let trimmedName = fileName.trim().replace(/^\/+/, "");
    if (!trimmedName) {
      setError("Enter a file name for the new document.");
      return;
    }
    if (
      !trimmedName.toLowerCase().endsWith(".md") &&
      !trimmedName.toLowerCase().endsWith(".markdown")
    ) {
      trimmedName = `${trimmedName}.md`;
    }
    const targetPath = `${trimmedFolder}/${trimmedName}`;

    setCreating(true);
    setError(null);
    try {
      const created = await createDocFromTemplate(
        targetPath,
        selectedTemplate.content,
        title.trim() || trimmedName.replace(/\.(md|markdown)$/i, ""),
      );
      if (!mountedRef.current) return;
      onCreated(created);
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(toUserFacingError(err).message);
    } finally {
      if (mountedRef.current) {
        setCreating(false);
      }
    }
  }

  return (
    <Modal
      ariaLabel="New Document from Template"
      closeOnScrim={!busy}
      closeOnEscape={!busy}
      onClose={handleSafeClose}
    >
      <div className="flex max-h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xl">
        {/* Header */}
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4">
          <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
            <FilePlus2
              className="h-4 w-4 text-[var(--accent-text)]"
              strokeWidth={1.5}
            />
            New Document from Template
          </div>
          <IconButton
            label="Close dialog"
            disabled={busy}
            onClick={handleSafeClose}
          >
            <X className="h-4 w-4" strokeWidth={1.5} />
          </IconButton>
        </div>

        {error && (
          <div className="border-b border-[var(--status-danger)] bg-[var(--status-danger-soft)] px-4 py-1.5 text-xs text-[var(--status-danger-text)]">
            {error}
          </div>
        )}

        {/* Body */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto p-4 text-xs md:grid-cols-12">
          {/* Left: Template Cards */}
          <div className="space-y-2 md:col-span-5">
            <p className="text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
              Choose Template
            </p>
            {loading ? (
              <p className="py-4 text-[var(--text-muted)]">Loading templates…</p>
            ) : (
              <div className="space-y-1.5">
                {templates.map((tpl) => {
                  const isSelected = tpl.id === selectedTemplate?.id;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => setSelectedId(tpl.id)}
                      className={`flex w-full items-start gap-2.5 rounded-md border p-2.5 text-left transition-colors ${
                        isSelected
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                          : "border-[var(--border-hairline)] bg-[var(--bg-sidebar)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      {tpl.source === "nextcloud" ? (
                        <Sparkles
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-text)]"
                          strokeWidth={1.5}
                        />
                      ) : (
                        <FileText
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]"
                          strokeWidth={1.5}
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            {tpl.name}
                          </span>
                          <span className="rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                            {tpl.source === "nextcloud" ? "Team" : tpl.category}
                          </span>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                          {tpl.description}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {onUpdateTemplatesFolder && (
              <div className="mt-3 space-y-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-2.5">
                <label
                  htmlFor="fr-tpl-team-folder"
                  className="flex items-center gap-1.5 text-[10px] font-medium tracking-wider text-[var(--text-muted)] uppercase"
                >
                  <FolderCog className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Team Templates Folder
                </label>
                <div className="flex items-center gap-1.5">
                  <input
                    id="fr-tpl-team-folder"
                    type="text"
                    disabled={busy}
                    value={templatesFolderInput}
                    onChange={(e) => setTemplatesFolderInput(e.target.value)}
                    placeholder="/Templates"
                    className="mono-num h-7 min-w-0 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void handleSaveTemplatesFolder(templatesFolderInput)
                    }
                    className="h-7 shrink-0 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                  >
                    {savingTemplatesFolder ? "Saving…" : "Save"}
                  </button>
                </div>
                <p className="text-[10px] text-[var(--text-muted)]">
                  Loads `.md` templates from this Nextcloud folder (leave blank for built-ins only).
                </p>
              </div>
            )}
          </div>

          {/* Right: Target Path + Template Preview */}
          <div className="flex flex-col gap-3 md:col-span-7">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label
                  htmlFor="fr-tpl-title"
                  className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
                >
                  Document Title (replaces {"{{title}}"})
                </label>
                <input
                  id="fr-tpl-title"
                  type="text"
                  value={title}
                  onChange={(e) => handleTitleChange(e.target.value)}
                  className="h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <div>
                <label
                  htmlFor="fr-tpl-folder"
                  className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
                >
                  Target Nextcloud Folder
                </label>
                <input
                  id="fr-tpl-folder"
                  type="text"
                  value={folder}
                  onChange={(e) => setFolder(e.target.value)}
                  className="mono-num h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <div>
                <label
                  htmlFor="fr-tpl-filename"
                  className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
                >
                  File Name
                </label>
                <input
                  id="fr-tpl-filename"
                  type="text"
                  value={fileName}
                  onChange={(e) => {
                    setFileName(e.target.value);
                    setFileNameEdited(true);
                  }}
                  className="mono-num h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
            </div>

            <div className="flex min-h-[180px] flex-1 flex-col">
              <span className="mb-1 text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                Template Content Preview
              </span>
              <pre className="mono-num max-h-64 flex-1 overflow-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-3 text-[11px] text-[var(--text-secondary)]">
                {selectedTemplate?.content ?? ""}
              </pre>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4 py-2.5">
          <button
            type="button"
            disabled={busy}
            onClick={handleSafeClose}
            className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || !selectedTemplate || !fileName.trim()}
            onClick={() => void handleCreate()}
            className="h-7 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            {creating ? "Creating…" : "Create Document"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
