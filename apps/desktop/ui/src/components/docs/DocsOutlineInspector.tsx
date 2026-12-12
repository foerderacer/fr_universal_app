import {
  Bookmark,
  FolderOpen,
  Hash,
  ListTree,
  Search,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Etag } from "../../bindings/tauri";
import type {
  DocStats,
  FootnoteItem,
  HeadingItem,
} from "../../lib/markdownPipeline";

interface DocsOutlineInspectorProps {
  path: string;
  etag: Etag | null;
  loaded: boolean;
  dirty: boolean;
  headings: HeadingItem[];
  footnotes: FootnoteItem[];
  stats: DocStats;
  cursorLine: number;
  cursorCol: number;
  viewModeLabel: string;
  onJumpToHeading: (line: number, slug: string) => void;
  onJumpToLine: (line: number) => void;
  onRevealInFiles: (path: string) => void;
}

export function DocsOutlineInspector({
  path,
  etag,
  loaded,
  dirty,
  headings,
  footnotes,
  stats,
  cursorLine,
  cursorCol,
  viewModeLabel,
  onJumpToHeading,
  onJumpToLine,
  onRevealInFiles,
}: DocsOutlineInspectorProps) {
  const [tocFilter, setTocFilter] = useState("");
  useEffect(() => {
    setTocFilter("");
  }, [path]);
  const needle = tocFilter.trim().toLowerCase();

  const filteredHeadings = useMemo(() => {
    if (!needle) return headings;
    return headings.filter((h) => h.text.toLowerCase().includes(needle));
  }, [headings, needle]);

  const activeHeadingSlug = useMemo(() => {
    let active: string | null = null;
    for (const h of headings) {
      if (h.line <= cursorLine) {
        active = h.slug;
      } else {
        break;
      }
    }
    return active;
  }, [headings, cursorLine]);

  return (
    <div className="flex h-full flex-col bg-[var(--bg-sidebar)]">
      {/* Canonical h-10 Inspector Header */}
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--border-hairline)] px-3">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
          <ListTree
            className="h-3.5 w-3.5 text-[var(--text-muted)]"
            strokeWidth={1.5}
          />
          Outline &amp; Info
        </span>
        <span className="mono-num rounded border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
          {headings.length} H
        </span>
      </div>

      {/* Scrollable Inspector Body */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 text-xs">
        {/* Table of Contents */}
        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <h2 className="text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
              Table of Contents
            </h2>
            {headings.length > 0 && (
              <span className="mono-num text-[10px] text-[var(--text-muted)]">
                {filteredHeadings.length}/{headings.length}
              </span>
            )}
          </div>

          {(headings.length > 3 || tocFilter.length > 0) && (
            <div className="relative mb-2">
              <Search
                className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]"
                strokeWidth={1.5}
              />
              <input
                type="text"
                aria-label="Filter table of contents"
                value={tocFilter}
                onChange={(e) => setTocFilter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && tocFilter) {
                    e.preventDefault();
                    setTocFilter("");
                  }
                }}
                placeholder="Filter headings…"
                className="h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] pr-6 pl-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
              {tocFilter && (
                <button
                  type="button"
                  aria-label="Clear TOC filter"
                  onClick={() => setTocFilter("")}
                  className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" strokeWidth={1.5} />
                </button>
              )}
            </div>
          )}

          {filteredHeadings.length === 0 ? (
            <p className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11px] text-[var(--text-muted)]">
              {headings.length === 0
                ? "Add # headings to build a live outline."
                : "No headings match your filter."}
            </p>
          ) : (
            <nav aria-label="Table of contents" className="space-y-0.5">
              {filteredHeadings.map((heading) => {
                const isActive = heading.slug === activeHeadingSlug;
                const indentPx = Math.max(0, heading.level - 1) * 10;
                return (
                  <button
                    key={`${heading.slug}-${heading.line}`}
                    type="button"
                    onClick={() => onJumpToHeading(heading.line, heading.slug)}
                    style={{ paddingLeft: `${8 + indentPx}px` }}
                    className={`relative flex w-full items-center justify-between gap-2 rounded-md py-1 pr-2 text-left text-xs transition-colors ${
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
                    <span className="flex min-w-0 items-center gap-1.5">
                      <Hash
                        className="h-3 w-3 shrink-0 text-[var(--text-muted)] opacity-65"
                        strokeWidth={1.5}
                      />
                      <span className="truncate">{heading.text}</span>
                    </span>
                    <span className="mono-num shrink-0 text-[10px] text-[var(--text-muted)]">
                      {heading.line}
                    </span>
                  </button>
                );
              })}
            </nav>
          )}
        </div>

        {/* Footnotes */}
        {footnotes.length > 0 && (
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <h2 className="text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
                Footnotes
              </h2>
              <span className="mono-num text-[10px] text-[var(--text-muted)]">
                {footnotes.length}
              </span>
            </div>
            <div className="space-y-1">
              {footnotes.map((fn) => (
                <button
                  key={`${fn.id}-${fn.line}`}
                  type="button"
                  onClick={() => onJumpToLine(fn.line)}
                  className="flex w-full items-start gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-1.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <Bookmark
                    className="mt-0.5 h-3 w-3 shrink-0 text-[var(--accent-text)]"
                    strokeWidth={1.5}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="mono-num mr-1.5 text-[11px] font-medium text-[var(--accent-text)]">
                      [^{fn.id}]
                    </span>
                    <span className="line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                      {fn.text || "Empty footnote"}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Properties */}
        <div>
          <h2 className="mb-1.5 text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase">
            Properties
          </h2>
          <dl className="space-y-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2.5">
            <div className="flex items-start justify-between gap-2">
              <dt className="text-[var(--text-muted)]">Path</dt>
              <dd className="mono-num truncate text-right text-[11px] text-[var(--text-primary)]">
                {path}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[var(--text-muted)]">Status</dt>
              <dd className="text-[11px] font-medium text-[var(--text-primary)]">
                {!loaded
                  ? "Unavailable"
                  : dirty
                    ? "Unsaved edits"
                    : "Synced with Nextcloud"}
              </dd>
            </div>
            {etag && (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-[var(--text-muted)]">ETag</dt>
                <dd className="mono-num truncate text-[11px] text-[var(--text-muted)]">
                  {etag}
                </dd>
              </div>
            )}
          </dl>
        </div>

        {/* Statistics */}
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
                {stats.words}
              </p>
            </div>
            <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2">
              <p className="text-[10px] text-[var(--text-muted)] uppercase">
                Lines
              </p>
              <p className="mono-num mt-0.5 text-sm font-medium text-[var(--text-primary)]">
                {stats.lines}
              </p>
            </div>
            <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2">
              <p className="text-[10px] text-[var(--text-muted)] uppercase">
                Characters
              </p>
              <p className="mono-num mt-0.5 text-sm font-medium text-[var(--text-primary)]">
                {stats.chars}
              </p>
            </div>
            <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2">
              <p className="text-[10px] text-[var(--text-muted)] uppercase">
                Read time
              </p>
              <p className="mono-num mt-0.5 text-sm font-medium text-[var(--text-primary)]">
                {stats.readingMinutes === 0 ? "0 min" : `~${stats.readingMinutes} min`}
              </p>
            </div>
          </div>
        </div>

        <div>
          <button
            type="button"
            onClick={() => onRevealInFiles(path)}
            className="flex h-7 w-full items-center justify-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.5} />
            Reveal in Files
          </button>
        </div>
      </div>

      {/* Canonical h-8 Monospace Status Footer */}
      <div className="mono-num flex h-8 shrink-0 items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--bg-app)] px-3 text-[11px] text-[var(--text-muted)]">
        <span>
          Ln {cursorLine}, Col {cursorCol}
        </span>
        <span>{viewModeLabel}</span>
      </div>
    </div>
  );
}
