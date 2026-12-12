import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Minus,
  Plus,
  Table2,
  X,
} from "lucide-react";
import { useState } from "react";
import { buildMarkdownTable, type TableAlign } from "../../../lib/docsWizards";
import { IconButton } from "../../ui/Tooltip";
import { Modal } from "../../ui/Modal";

interface TableWizardModalProps {
  onInsert: (markdown: string) => void;
  onClose: () => void;
}

const MAX_COLS = 8;
const MAX_ROWS = 12;

export function TableWizardModal({ onInsert, onClose }: TableWizardModalProps) {
  const [cols, setCols] = useState(3);
  const [rows, setRows] = useState(3);
  const [headers, setHeaders] = useState<string[]>([
    "Parameter",
    "Value",
    "Notes",
  ]);
  const [alignments, setAlignments] = useState<TableAlign[]>([
    "left",
    "right",
    "left",
  ]);
  const [cells, setCells] = useState<string[][]>([
    ["Mass", "185 kg", "Ready-to-race"],
    ["Power", "80 kW", "Peak output"],
    ["Voltage", "600 V", "Max accumulator"],
  ]);

  function updateColCount(nextCols: number) {
    const clamped = Math.max(1, Math.min(MAX_COLS, nextCols));
    setCols(clamped);
    setHeaders((prev) =>
      Array.from({ length: clamped }, (_, i) => prev[i] ?? `Column ${i + 1}`),
    );
    setAlignments((prev) =>
      Array.from({ length: clamped }, (_, i) => prev[i] ?? "left"),
    );
    setCells((prev) =>
      prev.map((row) =>
        Array.from({ length: clamped }, (_, i) => row[i] ?? ""),
      ),
    );
  }

  function updateRowCount(nextRows: number) {
    const clamped = Math.max(1, Math.min(MAX_ROWS, nextRows));
    setRows(clamped);
    setCells((prev) =>
      Array.from({ length: clamped }, (_, r) =>
        Array.from({ length: cols }, (_, c) => prev[r]?.[c] ?? ""),
      ),
    );
  }

  function cycleAlignment(colIdx: number) {
    setAlignments((prev) =>
      prev.map((a, idx) =>
        idx !== colIdx
          ? a
          : a === "left"
            ? "center"
            : a === "center"
              ? "right"
              : "left",
      ),
    );
  }

  const previewMarkdown = buildMarkdownTable(headers, cells, alignments).trim();

  return (
    <Modal ariaLabel="Insert Markdown Table" onClose={onClose}>
      <div className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xl">
        {/* Header */}
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4">
          <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
            <Table2
              className="h-4 w-4 text-[var(--accent-text)]"
              strokeWidth={1.5}
            />
            Insert Table
          </div>
          <IconButton label="Close dialog" onClick={onClose}>
            <X className="h-4 w-4" strokeWidth={1.5} />
          </IconButton>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          {/* Dimensions */}
          <div className="flex flex-wrap items-center gap-4 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-3 py-2">
            <div className="flex items-center gap-2">
              <span className="text-[var(--text-secondary)]">Columns</span>
              <div className="inline-flex items-center rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)]">
                <button
                  type="button"
                  aria-label="Remove column"
                  disabled={cols <= 1}
                  onClick={() => updateColCount(cols - 1)}
                  className="flex h-6 w-6 items-center justify-center text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
                >
                  <Minus className="h-3 w-3" strokeWidth={1.5} />
                </button>
                <span className="mono-num w-7 text-center text-[11px] text-[var(--text-primary)]">
                  {cols}
                </span>
                <button
                  type="button"
                  aria-label="Add column"
                  disabled={cols >= MAX_COLS}
                  onClick={() => updateColCount(cols + 1)}
                  className="flex h-6 w-6 items-center justify-center text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
                >
                  <Plus className="h-3 w-3" strokeWidth={1.5} />
                </button>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-[var(--text-secondary)]">Rows</span>
              <div className="inline-flex items-center rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)]">
                <button
                  type="button"
                  aria-label="Remove row"
                  disabled={rows <= 1}
                  onClick={() => updateRowCount(rows - 1)}
                  className="flex h-6 w-6 items-center justify-center text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
                >
                  <Minus className="h-3 w-3" strokeWidth={1.5} />
                </button>
                <span className="mono-num w-7 text-center text-[11px] text-[var(--text-primary)]">
                  {rows}
                </span>
                <button
                  type="button"
                  aria-label="Add row"
                  disabled={rows >= MAX_ROWS}
                  onClick={() => updateRowCount(rows + 1)}
                  className="flex h-6 w-6 items-center justify-center text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
                >
                  <Plus className="h-3 w-3" strokeWidth={1.5} />
                </button>
              </div>
            </div>

            <span className="text-[11px] text-[var(--text-muted)]">
              Click alignment icon per column to toggle left / center / right.
            </span>
          </div>

          {/* Interactive Grid */}
          <div className="overflow-x-auto rounded-md border border-[var(--border-hairline)]">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[var(--bg-elevated)]">
                  {headers.map((header, cIdx) => {
                    const align = alignments[cIdx] ?? "left";
                    return (
                      <th
                        key={`h-${cIdx}`}
                        className="border border-[var(--border-hairline)] p-1.5"
                      >
                        <div className="flex items-center gap-1">
                          <input
                            type="text"
                            aria-label={`Header column ${cIdx + 1}`}
                            value={header}
                            onChange={(e) => {
                              const next = e.target.value;
                              setHeaders((prev) =>
                                prev.map((v, i) => (i === cIdx ? next : v)),
                              );
                            }}
                            className="h-6 min-w-[80px] flex-1 rounded border border-transparent bg-transparent px-1.5 font-medium text-[var(--text-primary)] hover:border-[var(--border-hairline)] focus:border-[var(--accent)] focus:bg-[var(--bg-surface)] focus:outline-none"
                          />
                          <button
                            type="button"
                            aria-label={`Column ${cIdx + 1} alignment: ${align}`}
                            onClick={() => cycleAlignment(cIdx)}
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            {align === "center" ? (
                              <AlignCenter className="h-3 w-3" strokeWidth={1.5} />
                            ) : align === "right" ? (
                              <AlignRight className="h-3 w-3" strokeWidth={1.5} />
                            ) : (
                              <AlignLeft className="h-3 w-3" strokeWidth={1.5} />
                            )}
                          </button>
                        </div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {cells.map((row, rIdx) => (
                  <tr key={`r-${rIdx}`} className="bg-[var(--bg-surface)]">
                    {row.map((val, cIdx) => (
                      <td
                        key={`c-${rIdx}-${cIdx}`}
                        className="border border-[var(--border-hairline)] p-1"
                      >
                        <input
                          type="text"
                          aria-label={`Row ${rIdx + 1} column ${cIdx + 1}`}
                          value={val}
                          onChange={(e) => {
                            const next = e.target.value;
                            setCells((prev) =>
                              prev.map((r, ri) =>
                                ri !== rIdx
                                  ? r
                                  : r.map((c, ci) => (ci === cIdx ? next : c)),
                              ),
                            );
                          }}
                          className="h-6 w-full min-w-[80px] rounded border border-transparent bg-transparent px-1.5 text-[var(--text-primary)] hover:border-[var(--border-hairline)] focus:border-[var(--accent)] focus:outline-none"
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Markdown Preview */}
          <div>
            <p className="mb-1 text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
              Generated Markdown
            </p>
            <pre className="mono-num max-h-36 overflow-auto rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-2.5 text-[11px] text-[var(--text-secondary)]">
              {previewMarkdown}
            </pre>
          </div>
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
            onClick={() => {
              onInsert(buildMarkdownTable(headers, cells, alignments));
              onClose();
            }}
            className="h-7 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]"
          >
            Insert Table
          </button>
        </div>
      </div>
    </Modal>
  );
}
