import { Bookmark, X } from "lucide-react";
import { useMemo, useState } from "react";
import {
  computeNextFootnoteNumber,
  formatFootnoteCitation,
} from "../../../lib/docsWizards";
import {
  extractFootnotes,
  type FootnoteItem,
} from "../../../lib/markdownPipeline";
import { IconButton } from "../../ui/Tooltip";
import { Modal } from "../../ui/Modal";

interface FootnoteWizardModalProps {
  markdown: string;
  existingFootnotes?: FootnoteItem[];
  onInsertFootnote: (id: string, definitionText: string) => boolean | void;
  onJumpToLine: (line: number) => void;
  onClose: () => void;
}

export function FootnoteWizardModal({
  markdown,
  existingFootnotes: existingFootnotesProp,
  onInsertFootnote,
  onJumpToLine,
  onClose,
}: FootnoteWizardModalProps) {
  const targetFootnotes = useMemo(
    () => existingFootnotesProp ?? extractFootnotes(markdown),
    [existingFootnotesProp, markdown],
  );
  const suggestedId = useMemo(
    () => computeNextFootnoteNumber(markdown),
    [markdown],
  );
  const [footnoteId, setFootnoteId] = useState(suggestedId);
  const [author, setAuthor] = useState("");
  const [title, setTitle] = useState("");
  const [year, setYear] = useState("");
  const [url, setUrl] = useState("");
  const [note, setNote] = useState("");
  const [insertError, setInsertError] = useState<string | null>(null);

  const formatted = useMemo(
    () => formatFootnoteCitation({ author, title, year, url, note }),
    [author, title, year, url, note],
  );

  const cleanId = footnoteId.trim().replace(/[\s\]]+/g, "") || suggestedId;
  const isDuplicateId = useMemo(
    () => targetFootnotes.some((f) => f.id === cleanId),
    [targetFootnotes, cleanId],
  );
  const canInsert = formatted.length > 0 && !isDuplicateId;

  return (
    <Modal ariaLabel="Insert Footnote or Citation" onClose={onClose}>
      <div className="flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xl">
        {/* Header */}
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4">
          <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
            <Bookmark
              className="h-4 w-4 text-[var(--accent-text)]"
              strokeWidth={1.5}
            />
            Footnote &amp; Citation Manager
          </div>
          <IconButton label="Close dialog" onClick={onClose}>
            <X className="h-4 w-4" strokeWidth={1.5} />
          </IconButton>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label
                htmlFor="fr-fn-id"
                className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
              >
                Label ID
              </label>
              <input
                id="fr-fn-id"
                type="text"
                value={footnoteId}
                onChange={(e) => {
                  setFootnoteId(e.target.value);
                  setInsertError(null);
                }}
                aria-invalid={isDuplicateId}
                className="mono-num h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
              {isDuplicateId && (
                <p className="mt-1 text-[11px] text-[var(--status-danger-text)]">
                  Label [^{cleanId}] already exists in this document.
                </p>
              )}
            </div>
            <div>
              <label
                htmlFor="fr-fn-author"
                className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
              >
                Author / Source
              </label>
              <input
                id="fr-fn-author"
                type="text"
                value={author}
                onChange={(e) => setAuthor(e.target.value)}
                placeholder="e.g. FSG Rules Committee"
                className="h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
            <div>
              <label
                htmlFor="fr-fn-year"
                className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
              >
                Year
              </label>
              <input
                id="fr-fn-year"
                type="text"
                value={year}
                onChange={(e) => setYear(e.target.value)}
                placeholder="2026"
                className="mono-num h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="fr-fn-title"
                className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
              >
                Title
              </label>
              <input
                id="fr-fn-title"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Document or paper title"
                className="h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
            <div>
              <label
                htmlFor="fr-fn-url"
                className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
              >
                URL (optional)
              </label>
              <input
                id="fr-fn-url"
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://..."
                className="mono-num h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="fr-fn-note"
              className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
            >
              Note / Reference Details
            </label>
            <textarea
              id="fr-fn-note"
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Section EV 5.3, page 42, or explanatory footnote text…"
              className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>

          {/* Preview */}
          <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5">
            <p className="mb-1 text-[10px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
              Will insert inline <span className="mono-num text-[var(--accent-text)]">[^{cleanId}]</span> and append definition:
            </p>
            <p className="mono-num text-[11px] text-[var(--text-secondary)]">
              [^{cleanId}]: {formatted || "(enter citation or note above)"}
            </p>
          </div>

          {insertError && (
            <div className="rounded-md border border-[var(--status-danger)] bg-[var(--status-danger-soft)] px-2.5 py-1.5 text-xs text-[var(--status-danger-text)]">
              {insertError}
            </div>
          )}

          {/* Existing Footnotes Manager */}
          {targetFootnotes.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                Existing Footnotes ({targetFootnotes.length})
              </p>
              <div className="max-h-36 space-y-1 overflow-y-auto">
                {targetFootnotes.map((fn) => (
                  <button
                    key={`${fn.id}-${fn.line}`}
                    type="button"
                    onClick={() => {
                      onJumpToLine(fn.line);
                      onClose();
                    }}
                    className="flex w-full items-center justify-between gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
                  >
                    <span className="min-w-0 truncate">
                      <span className="mono-num mr-1.5 font-medium text-[var(--accent-text)]">
                        [^{fn.id}]
                      </span>
                      <span className="text-[var(--text-secondary)]">
                        {fn.text || "Empty footnote"}
                      </span>
                    </span>
                    <span className="mono-num shrink-0 text-[10px] text-[var(--text-muted)]">
                      Ln {fn.line}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4 py-2.5">
          <button
            type="button"
            onClick={onClose}
            className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!canInsert}
            onClick={() => {
              const ok = onInsertFootnote(cleanId, formatted);
              if (ok === false) {
                setInsertError(
                  `Footnote [^${cleanId}] already exists in the target document. Choose an unused label.`,
                );
                return;
              }
              onClose();
            }}
            className="h-7 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            Insert Footnote
          </button>
        </div>
      </div>
    </Modal>
  );
}
