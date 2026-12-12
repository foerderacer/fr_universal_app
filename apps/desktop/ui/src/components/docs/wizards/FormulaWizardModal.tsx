import katex from "katex";
import {
  BookMarked,
  Download,
  Pencil,
  Save,
  Search,
  Sigma,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormulaEntry } from "../../../bindings/tauri";
import {
  deleteFormulaEntry,
  importFormulaLibraryJson,
  listFormulaLibrary,
  MAX_FORMULA_IMPORT_BYTES,
  upsertFormulaEntry,
} from "../../../lib/docsClient";
import {
  buildFormulaSnippet,
  LATEX_SYMBOL_GROUPS,
} from "../../../lib/docsWizards";
import { toUserFacingError } from "../../../lib/workspaceClient";
import { IconButton } from "../../ui/Tooltip";
import { InlineDeleteConfirm } from "../../ui/InlineDeleteConfirm";
import { Modal } from "../../ui/Modal";

interface FormulaWizardModalProps {
  initialLatex?: string;
  onInsert: (markdown: string) => void;
  onClose: () => void;
}

function renderKatexPreviewHtml(latex: string, displayMode: boolean): string {
  const trimmed = latex.trim();
  if (!trimmed) return "";
  try {
    return katex.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      trust: false,
      strict: "ignore",
      output: "htmlAndMathml",
    });
  } catch {
    return "";
  }
}

export function FormulaWizardModal({
  initialLatex = "",
  onInsert,
  onClose,
}: FormulaWizardModalProps) {
  const [activeTab, setActiveTab] = useState<"editor" | "library">("editor");
  const [latex, setLatex] = useState(initialLatex || "F_L = \\frac{1}{2} \\rho v^2 C_L A");
  const [displayMode, setDisplayMode] = useState<"inline" | "block">("block");

  // Save-to-Library state
  const [editingFormulaId, setEditingFormulaId] = useState<string | null>(null);
  const [formulaName, setFormulaName] = useState("");
  const [formulaCategory, setFormulaCategory] = useState("Engineering");
  const [formulaDesc, setFormulaDesc] = useState("");
  const [savingToLib, setSavingToLib] = useState(false);
  const [mutatingLib, setMutatingLib] = useState(false);

  // Library state
  const [formulas, setFormulas] = useState<FormulaEntry[]>([]);
  const [loadingLib, setLoadingLib] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState("All");
  const [searchQuery, setSearchQuery] = useState("");
  const [armedDeleteId, setArmedDeleteId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const libQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingMutationsRef = useRef(0);
  const editSessionRef = useRef(0);
  const editingFormulaIdRef = useRef<string | null>(null);
  editingFormulaIdRef.current = editingFormulaId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const enqueueLibraryOp = useCallback((op: () => Promise<void>) => {
    const next = libQueueRef.current.then(op, op);
    libQueueRef.current = next.catch(() => {});
    return next;
  }, []);

  const loadLibrary = useCallback(async () => {
    await enqueueLibraryOp(async () => {
      if (!mountedRef.current) return;
      setLoadingLib(true);
      setErrorMessage(null);
      try {
        const items = await listFormulaLibrary(null, null);
        if (!mountedRef.current) return;
        setFormulas(items);
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorMessage(toUserFacingError(err).message);
      } finally {
        if (mountedRef.current) {
          setLoadingLib(false);
        }
      }
    });
  }, [enqueueLibraryOp]);

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  const categories = useMemo(() => {
    const set = new Set<string>(["All"]);
    for (const f of formulas) {
      set.add(f.category);
    }
    return Array.from(set);
  }, [formulas]);

  const filteredFormulas = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return formulas.filter((f) => {
      if (selectedCategory !== "All" && f.category !== selectedCategory) {
        return false;
      }
      if (!q) return true;
      return (
        f.name.toLowerCase().includes(q) ||
        f.category.toLowerCase().includes(q) ||
        f.latex.toLowerCase().includes(q) ||
        f.description.toLowerCase().includes(q)
      );
    });
  }, [formulas, selectedCategory, searchQuery]);

  const previewHtml = useMemo(
    () => renderKatexPreviewHtml(latex, displayMode === "block"),
    [latex, displayMode],
  );

  function insertSymbol(symLatex: string) {
    const ta = textareaRef.current;
    if (!ta) {
      setLatex((prev) => `${prev}${prev ? " " : ""}${symLatex}`);
      return;
    }
    const start = ta.selectionStart ?? latex.length;
    const end = ta.selectionEnd ?? latex.length;
    const next = latex.slice(0, start) + symLatex + latex.slice(end);
    setLatex(next);
    window.requestAnimationFrame(() => {
      ta.focus();
      const pos = start + symLatex.length;
      ta.setSelectionRange(pos, pos);
    });
  }

  async function handleSaveToLibrary() {
    if (!formulaName.trim() || !latex.trim()) {
      setErrorMessage("Enter a formula name and LaTeX expression to save.");
      return;
    }
    const requestEditSession = editSessionRef.current;
    const payload = {
      id: editingFormulaId,
      name: formulaName.trim(),
      category: formulaCategory.trim() || "Custom",
      latex: latex.trim(),
      description: formulaDesc.trim(),
    };
    setSavingToLib(true);
    pendingMutationsRef.current += 1;
    setMutatingLib(true);
    setErrorMessage(null);
    setStatusMessage(null);
    await enqueueLibraryOp(async () => {
      try {
        const saved = await upsertFormulaEntry(payload);
        if (!mountedRef.current) return;
        setFormulas((prev) => {
          const next = prev.filter((f) => f.id !== saved.id);
          next.push(saved);
          return next.sort(
            (a, b) =>
              a.category.localeCompare(b.category) || a.name.localeCompare(b.name),
          );
        });
        if (editSessionRef.current === requestEditSession) {
          setEditingFormulaId(saved.id);
        }
        setStatusMessage(`Saved "${saved.name}" to your Formula Library.`);
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorMessage(toUserFacingError(err).message);
      } finally {
        pendingMutationsRef.current = Math.max(0, pendingMutationsRef.current - 1);
        if (mountedRef.current) {
          setSavingToLib(false);
          setMutatingLib(pendingMutationsRef.current > 0);
        }
      }
    });
  }

  async function handleDeleteFormula(id: string) {
    pendingMutationsRef.current += 1;
    setMutatingLib(true);
    setErrorMessage(null);
    setStatusMessage(null);
    await enqueueLibraryOp(async () => {
      try {
        await deleteFormulaEntry(id);
        if (!mountedRef.current) return;
        setFormulas((prev) => prev.filter((f) => f.id !== id));
        if (editingFormulaIdRef.current === id) {
          editSessionRef.current += 1;
          setEditingFormulaId(null);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorMessage(toUserFacingError(err).message);
      } finally {
        pendingMutationsRef.current = Math.max(0, pendingMutationsRef.current - 1);
        if (mountedRef.current) {
          setMutatingLib(pendingMutationsRef.current > 0);
        }
      }
    });
  }

  function handleExportJson() {
    const payload = JSON.stringify(
      {
        version: 1,
        exportedAt: new Date().toISOString(),
        formulas: formulas.map((f) => ({
          name: f.name,
          category: f.category,
          latex: f.latex,
          description: f.description,
        })),
      },
      null,
      2,
    );
    const blob = new Blob([payload], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "fr-formula-library.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function handleImportJsonFile(file: File) {
    setErrorMessage(null);
    setStatusMessage(null);
    if (file.size === 0) {
      setErrorMessage("Selected JSON file is empty.");
      return;
    }
    if (file.size > MAX_FORMULA_IMPORT_BYTES) {
      setErrorMessage("Formula import file exceeds the 1 MiB limit.");
      return;
    }
    pendingMutationsRef.current += 1;
    setMutatingLib(true);
    await enqueueLibraryOp(async () => {
      try {
        const text = await file.text();
        const result = await importFormulaLibraryJson(text);
        if (!mountedRef.current) return;
        setFormulas(result.formulas);
        setStatusMessage(
          `Imported ${result.importedCount} formula${result.importedCount === 1 ? "" : "s"}${
            result.skippedCount > 0 ? ` (${result.skippedCount} skipped)` : ""
          }.`,
        );
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorMessage(toUserFacingError(err).message);
      } finally {
        pendingMutationsRef.current = Math.max(0, pendingMutationsRef.current - 1);
        if (mountedRef.current) {
          setMutatingLib(pendingMutationsRef.current > 0);
        }
      }
    });
  }

  const handleSafeClose = () => {
    if (mutatingLib) return;
    onClose();
  };

  return (
    <Modal
      ariaLabel="Formula Editor and Engineering Library"
      closeOnScrim={!mutatingLib}
      closeOnEscape={!mutatingLib}
      onClose={handleSafeClose}
    >
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xl">
        {/* Header with Mode Tabs */}
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
              <Sigma
                className="h-4 w-4 text-[var(--accent-text)]"
                strokeWidth={1.5}
              />
              Formula &amp; Equations
            </span>
            <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setActiveTab("editor")}
                className={`rounded px-2.5 py-0.5 font-medium transition-colors ${
                  activeTab === "editor"
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                LaTeX Editor
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("library")}
                className={`inline-flex items-center gap-1 rounded px-2.5 py-0.5 font-medium transition-colors ${
                  activeTab === "library"
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <BookMarked className="h-3 w-3" strokeWidth={1.5} />
                Formula Library ({formulas.length})
              </button>
            </div>
          </div>
          <IconButton
            label="Close dialog"
            disabled={mutatingLib}
            onClick={handleSafeClose}
          >
            <X className="h-4 w-4" strokeWidth={1.5} />
          </IconButton>
        </div>

        {/* Feedback banners */}
        {errorMessage && (
          <div className="border-b border-[var(--status-danger)] bg-[var(--status-danger-soft)] px-4 py-1.5 text-xs text-[var(--status-danger-text)]">
            {errorMessage}
          </div>
        )}
        {statusMessage && (
          <div className="border-b border-[var(--status-positive)] bg-[var(--status-positive-soft)] px-4 py-1.5 text-xs text-[var(--status-positive-text)]">
            {statusMessage}
          </div>
        )}

        {/* Body */}
        {activeTab === "editor" ? (
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
            {/* Mode Toggle & Symbol Palette */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1.5">
                <span className="text-[11px] font-medium text-[var(--text-muted)] uppercase">
                  Insert as
                </span>
                <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setDisplayMode("inline")}
                    className={`rounded px-2 py-0.5 font-medium ${
                      displayMode === "inline"
                        ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)]"
                    }`}
                  >
                    Inline ($…$)
                  </button>
                  <button
                    type="button"
                    onClick={() => setDisplayMode("block")}
                    className={`rounded px-2 py-0.5 font-medium ${
                      displayMode === "block"
                        ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)]"
                    }`}
                  >
                    Display Block ($$…$$)
                  </button>
                </div>
              </div>
              {editingFormulaId && (
                <button
                  type="button"
                  onClick={() => {
                    editSessionRef.current += 1;
                    setEditingFormulaId(null);
                    setFormulaName("");
                    setFormulaDesc("");
                  }}
                  className="text-[11px] text-[var(--accent-text)] hover:underline"
                >
                  New formula entry
                </button>
              )}
            </div>

            {/* Symbol Palette */}
            <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-2.5">
              {LATEX_SYMBOL_GROUPS.map((group) => (
                <div
                  key={group.label}
                  className="flex flex-wrap items-center gap-1"
                >
                  <span className="w-28 shrink-0 text-[10px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                    {group.label}
                  </span>
                  {group.symbols.map((sym) => (
                    <button
                      key={sym.title}
                      type="button"
                      title={`${sym.title} (${sym.latex})`}
                      onClick={() => insertSymbol(sym.latex)}
                      className="mono-num h-6 min-w-7 rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 text-xs text-[var(--text-primary)] transition-colors hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                    >
                      {sym.display}
                    </button>
                  ))}
                </div>
              ))}
            </div>

            {/* LaTeX Source + Live KaTeX Preview */}
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div>
                <label
                  htmlFor="fr-formula-latex"
                  className="mb-1 block text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase"
                >
                  LaTeX Expression
                </label>
                <textarea
                  id="fr-formula-latex"
                  ref={textareaRef}
                  rows={5}
                  value={latex}
                  onChange={(e) => setLatex(e.target.value)}
                  placeholder="\\sigma = \\frac{M y}{I}"
                  className="mono-num w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-app)] p-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <div className="flex flex-col">
                <span className="mb-1 block text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                  Live KaTeX Preview
                </span>
                <div className="flex min-h-[112px] flex-1 items-center justify-center overflow-x-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-4">
                  {previewHtml ? (
                    <div dangerouslySetInnerHTML={{ __html: previewHtml }} />
                  ) : (
                    <span className="text-[11px] text-[var(--text-muted)]">
                      Enter a LaTeX expression to preview
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Save to Library Card */}
            <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
              <p className="text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                {editingFormulaId ? "Update Library Formula" : "Save to Formula Library"}
              </p>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <input
                  type="text"
                  aria-label="Formula name"
                  value={formulaName}
                  onChange={(e) => setFormulaName(e.target.value)}
                  placeholder="Formula name (e.g. Tire Slip Ratio)"
                  className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
                <input
                  type="text"
                  aria-label="Formula category"
                  value={formulaCategory}
                  onChange={(e) => setFormulaCategory(e.target.value)}
                  placeholder="Category (e.g. Mechanics)"
                  className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
                <input
                  type="text"
                  aria-label="Formula description"
                  value={formulaDesc}
                  onChange={(e) => setFormulaDesc(e.target.value)}
                  placeholder="Short description (optional)"
                  className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={savingToLib || mutatingLib || !formulaName.trim() || !latex.trim()}
                  onClick={() => void handleSaveToLibrary()}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" strokeWidth={1.5} />
                  {editingFormulaId ? "Update Entry" : "Save to Library"}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col p-4 text-xs">
            {/* Search + Category Pills + JSON Import/Export */}
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="relative min-w-[200px] flex-1">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]"
                  strokeWidth={1.5}
                />
                <input
                  type="text"
                  aria-label="Search formula library"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search formulas, symbols, or descriptions…"
                  className="h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] pr-2 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  ref={importInputRef}
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (file) void handleImportJsonFile(file);
                  }}
                />
                <button
                  type="button"
                  disabled={mutatingLib}
                  onClick={() => importInputRef.current?.click()}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Import JSON
                </button>
                <button
                  type="button"
                  onClick={handleExportJson}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Export JSON
                </button>
              </div>
            </div>

            {/* Category filter tabs */}
            <div className="mb-3 flex flex-wrap gap-1">
              {categories.map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setSelectedCategory(cat)}
                  className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                    selectedCategory === cat
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                      : "border-[var(--border-hairline)] bg-[var(--bg-sidebar)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {cat}
                </button>
              ))}
            </div>

            {/* Formula cards */}
            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
              {loadingLib ? (
                <p className="py-6 text-center text-[var(--text-muted)]">
                  Loading Formula Library…
                </p>
              ) : filteredFormulas.length === 0 ? (
                <p className="py-6 text-center text-[var(--text-muted)]">
                  No formulas match your filter.
                </p>
              ) : (
                filteredFormulas.map((entry) => {
                  const html = renderKatexPreviewHtml(entry.latex, false);
                  return (
                    <div
                      key={entry.id}
                      className="flex flex-col gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-2.5 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-[var(--text-primary)]">
                            {entry.name}
                          </span>
                          <span className="rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                            {entry.category}
                          </span>
                        </div>
                        {entry.description && (
                          <p className="text-[11px] text-[var(--text-muted)]">
                            {entry.description}
                          </p>
                        )}
                        <div
                          className="overflow-x-auto py-0.5 text-sm text-[var(--text-primary)]"
                          dangerouslySetInnerHTML={{ __html: html }}
                        />
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          disabled={mutatingLib}
                          onClick={() => {
                            if (mutatingLib) return;
                            onInsert(
                              buildFormulaSnippet(entry.latex, displayMode),
                            );
                            onClose();
                          }}
                          className="h-7 rounded-md bg-[var(--accent)] px-2.5 text-[11px] font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
                        >
                          Insert
                        </button>
                        <IconButton
                          label={`Edit ${entry.name}`}
                          onClick={() => {
                            editSessionRef.current += 1;
                            setEditingFormulaId(entry.id);
                            setFormulaName(entry.name);
                            setFormulaCategory(entry.category);
                            setFormulaDesc(entry.description);
                            setLatex(entry.latex);
                            setActiveTab("editor");
                          }}
                        >
                          <Pencil className="h-3.5 w-3.5" strokeWidth={1.5} />
                        </IconButton>
                        <InlineDeleteConfirm
                          armed={armedDeleteId === entry.id}
                          onArm={() => setArmedDeleteId(entry.id)}
                          onCancel={() => setArmedDeleteId(null)}
                          onConfirm={() => {
                            setArmedDeleteId(null);
                            void handleDeleteFormula(entry.id);
                          }}
                          label={`Delete formula ${entry.name}`}
                          compact
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4 py-2.5">
          <span className="text-[11px] text-[var(--text-muted)]">
            {activeTab === "editor"
              ? "Tip: Formulas render offline via KaTeX in split & preview modes."
              : "Click Insert to add directly, or Edit to customize in the LaTeX editor."}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={mutatingLib}
              onClick={handleSafeClose}
              className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              Cancel
            </button>
            {activeTab === "editor" && (
              <button
                type="button"
                disabled={mutatingLib || !latex.trim()}
                onClick={() => {
                  if (mutatingLib) return;
                  onInsert(buildFormulaSnippet(latex, displayMode));
                  onClose();
                }}
                className="h-7 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                Insert Formula
              </button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
