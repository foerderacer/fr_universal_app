import {
  Check,
  CloudUpload,
  Download,
  ExternalLink,
  FileOutput,
  Loader2,
  Printer,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildStandaloneDocHtml,
  exportDocHtmlToCloud,
} from "../../lib/docsClient";
import {
  deriveCloudExportPath,
  deriveDocumentTitle,
  deriveExportFileName,
  headingsToExportToc,
  printRenderedDocument,
  renderExportBodyHtml,
} from "../../lib/docsExport";
import { extractHeadings } from "../../lib/markdownPipeline";
import { toUserFacingError } from "../../lib/workspaceClient";
import { Modal } from "../ui/Modal";
import { IconButton } from "../ui/Tooltip";

interface ExportDocModalProps {
  docPath: string;
  markdown: string;
  onRevealInFiles?: (cloudPath: string) => void;
  onCloudExportCompleted?: (savedPath: string, sourceDocPath: string, stale: boolean) => void;
  onClose: () => void;
}

export function ExportDocModal({
  docPath,
  markdown,
  onRevealInFiles,
  onCloudExportCompleted,
  onClose,
}: ExportDocModalProps) {
  const headings = useMemo(() => extractHeadings(markdown), [markdown]);
  const [title, setTitle] = useState(() =>
    deriveDocumentTitle(docPath, headings),
  );
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    typeof document !== "undefined" &&
    document.documentElement.classList.contains("dark")
      ? "dark"
      : "light",
  );
  const [includeToc, setIncludeToc] = useState(headings.length > 0);
  const [overwriteCloud, setOverwriteCloud] = useState(false);
  const [busyAction, setBusyAction] = useState<
    null | "print" | "download" | "cloud"
  >(null);
  const [exportedCloudPath, setExportedCloudPath] = useState<string | null>(
    null,
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Invalidate any in-flight render/export if the modal unmounts or the target document is renamed
  const latestDocPathRef = useRef(docPath);
  const exportSessionRef = useRef(0);
  latestDocPathRef.current = docPath;

  const prevDocPathRef = useRef(docPath);
  useEffect(() => {
    if (prevDocPathRef.current !== docPath) {
      prevDocPathRef.current = docPath;
      exportSessionRef.current += 1;
      setBusyAction(null);
      setExportedCloudPath(null);
      setStatusMessage(null);
      setErrorMessage(null);
    }
  }, [docPath]);

  const cloudTargetPath = useMemo(
    () => deriveCloudExportPath(docPath),
    [docPath],
  );
  const downloadFileName = useMemo(
    () => deriveExportFileName(docPath),
    [docPath],
  );
  const tocItems = useMemo(
    () => (includeToc ? headingsToExportToc(headings) : []),
    [includeToc, headings],
  );

  const busy = busyAction !== null;
  const handleSafeClose = () => {
    if (busy) return;
    onClose();
  };

  async function handlePrintPdf() {
    if (busy) return;
    const targetDocPath = docPath;
    const sessionAtStart = exportSessionRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      exportSessionRef.current === sessionAtStart &&
      latestDocPathRef.current === targetDocPath;

    setBusyAction("print");
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const bodyHtml = await renderExportBodyHtml(markdown, targetDocPath, {
        theme: "light",
        hydrateCloudImagesForPrint: true,
      });
      if (!isCurrent()) return;
      const outcome = await printRenderedDocument(
        title.trim() || deriveDocumentTitle(targetDocPath, headings),
        bodyHtml,
        tocItems,
        includeToc,
      );
      if (!isCurrent()) return;
      if (outcome === "no_dialog_detected") {
        setErrorMessage(
          "Your system did not report a print dialog opening. If nothing appeared, use Download Standalone HTML and print it from your browser.",
        );
      } else if (outcome === "window_returned") {
        setStatusMessage(
          "Returned from print request. If the print dialog did not open, use Download Standalone HTML and print it from your browser.",
        );
      } else {
        setStatusMessage("Print dialog closed.");
      }
    } catch (err) {
      if (!isCurrent()) return;
      setErrorMessage(toUserFacingError(err).message);
    } finally {
      if (isCurrent()) setBusyAction(null);
    }
  }

  async function handleDownloadHtml() {
    if (busy) return;
    const targetDocPath = docPath;
    const targetFileName = downloadFileName;
    const sessionAtStart = exportSessionRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      exportSessionRef.current === sessionAtStart &&
      latestDocPathRef.current === targetDocPath;

    setBusyAction("download");
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const bodyHtml = await renderExportBodyHtml(markdown, targetDocPath, {
        theme,
        hydrateCloudImagesForPrint: false,
      });
      if (!isCurrent()) return;
      const fullHtml = await buildStandaloneDocHtml(
        title.trim() || deriveDocumentTitle(targetDocPath, headings),
        bodyHtml,
        theme,
        tocItems,
      );
      if (!isCurrent()) return;

      const blob = new Blob([fullHtml], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = targetFileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);

      setStatusMessage(`Downloaded standalone HTML as "${targetFileName}".`);
    } catch (err) {
      if (!isCurrent()) return;
      setErrorMessage(toUserFacingError(err).message);
    } finally {
      if (isCurrent()) setBusyAction(null);
    }
  }

  async function handleExportToNextcloud() {
    if (busy) return;
    const targetDocPath = docPath;
    const sessionAtStart = exportSessionRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      exportSessionRef.current === sessionAtStart &&
      latestDocPathRef.current === targetDocPath;

    setBusyAction("cloud");
    setErrorMessage(null);
    setStatusMessage(null);
    setExportedCloudPath(null);
    try {
      const bodyHtml = await renderExportBodyHtml(markdown, targetDocPath, {
        theme,
        hydrateCloudImagesForPrint: false,
      });
      if (!isCurrent()) return;
      const savedPath = await exportDocHtmlToCloud(
        targetDocPath,
        title.trim() || deriveDocumentTitle(targetDocPath, headings),
        bodyHtml,
        theme,
        tocItems,
        overwriteCloud,
      );
      if (!isCurrent()) {
        onCloudExportCompleted?.(savedPath, targetDocPath, true);
        return;
      }
      onCloudExportCompleted?.(savedPath, targetDocPath, false);
      setExportedCloudPath(savedPath);
      setStatusMessage(`Saved standalone HTML to ${savedPath}.`);
    } catch (err) {
      if (!isCurrent()) return;
      setErrorMessage(toUserFacingError(err).message);
    } finally {
      if (isCurrent()) setBusyAction(null);
    }
  }

  return (
    <Modal
      ariaLabel="Export and Print Document"
      closeOnScrim={!busy}
      closeOnEscape={!busy}
      onClose={handleSafeClose}
    >
      <div className="flex max-h-[86vh] w-full max-w-xl flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xl">
        {/* Header */}
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4">
          <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
            <FileOutput
              className="h-4 w-4 text-[var(--accent-text)]"
              strokeWidth={1.5}
            />
            Export &amp; Print Document
          </div>
          <IconButton
            label="Close dialog"
            disabled={busy}
            onClick={handleSafeClose}
          >
            <X className="h-4 w-4" strokeWidth={1.5} />
          </IconButton>
        </div>

        {/* Feedback banners */}
        {errorMessage && (
          <div
            role="alert"
            className="border-b border-[var(--status-danger)] bg-[var(--status-danger-soft)] px-4 py-1.5 text-xs text-[var(--status-danger-text)]"
          >
            {errorMessage}
          </div>
        )}
        {statusMessage && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center justify-between gap-2 border-b border-[var(--status-positive)] bg-[var(--status-positive-soft)] px-4 py-1.5 text-xs text-[var(--status-positive-text)]"
          >
            <span className="inline-flex items-center gap-1.5">
              <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} />
              {statusMessage}
            </span>
            {exportedCloudPath && onRevealInFiles && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (busy) return;
                  onRevealInFiles(exportedCloudPath);
                  onClose();
                }}
                className="inline-flex shrink-0 items-center gap-1 font-medium underline disabled:opacity-50"
              >
                Reveal in Files
                <ExternalLink className="h-3 w-3" strokeWidth={1.5} />
              </button>
            )}
          </div>
        )}

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          {/* Shared export options */}
          <div className="space-y-3 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
            <div>
              <label
                htmlFor="fr-export-title"
                className="mb-1 block text-[11px] font-medium tracking-wider text-[var(--text-muted)] uppercase"
              >
                Document Title
              </label>
              <input
                id="fr-export-title"
                type="text"
                disabled={busy}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-50"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-medium text-[var(--text-muted)] uppercase">
                  HTML Theme
                </span>
                <div
                  role="group"
                  aria-label="HTML theme"
                  className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5 text-[11px]"
                >
                  <button
                    type="button"
                    aria-pressed={theme === "light"}
                    disabled={busy}
                    onClick={() => setTheme("light")}
                    className={`rounded px-2 py-0.5 font-medium disabled:opacity-50 ${
                      theme === "light"
                        ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)]"
                    }`}
                  >
                    Light
                  </button>
                  <button
                    type="button"
                    aria-pressed={theme === "dark"}
                    disabled={busy}
                    onClick={() => setTheme("dark")}
                    className={`rounded px-2 py-0.5 font-medium disabled:opacity-50 ${
                      theme === "dark"
                        ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)]"
                    }`}
                  >
                    Dark
                  </button>
                </div>
              </div>

              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  disabled={busy || headings.length === 0}
                  checked={includeToc && headings.length > 0}
                  onChange={(e) => setIncludeToc(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                />
                <span>
                  Include Table of Contents{" "}
                  <span className="mono-num text-[var(--text-muted)]">
                    ({headings.length})
                  </span>
                </span>
              </label>
            </div>
          </div>

          {/* Action cards */}
          <div className="space-y-2">
            {/* Print / PDF */}
            <div className="flex items-center justify-between gap-3 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
              <div className="min-w-0">
                <p className="font-medium text-[var(--text-primary)]">
                  Print / Save as PDF
                </p>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  Opens your system print dialog with clean typography and zero app chrome.
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handlePrintPdf()}
                className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {busyAction === "print" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.5} />
                ) : (
                  <Printer className="h-3.5 w-3.5" strokeWidth={1.5} />
                )}
                Print / PDF
              </button>
            </div>

            {/* Download HTML */}
            <div className="flex items-center justify-between gap-3 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
              <div className="min-w-0">
                <p className="font-medium text-[var(--text-primary)]">
                  Download Standalone HTML
                </p>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  Saves <span className="mono-num">{downloadFileName}</span> with self-contained styles and Mermaid SVGs.
                </p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleDownloadHtml()}
                className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
              >
                {busyAction === "download" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.5} />
                ) : (
                  <Download className="h-3.5 w-3.5" strokeWidth={1.5} />
                )}
                Download .html
              </button>
            </div>

            {/* Save HTML to Nextcloud */}
            <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium text-[var(--text-primary)]">
                    Save Standalone HTML to Nextcloud
                  </p>
                  <p className="mono-num mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                    {cloudTargetPath}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleExportToNextcloud()}
                  className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                >
                  {busyAction === "cloud" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.5} />
                  ) : (
                    <CloudUpload className="h-3.5 w-3.5" strokeWidth={1.5} />
                  )}
                  Save to Cloud
                </button>
              </div>
              <label className="inline-flex cursor-pointer items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={overwriteCloud}
                  onChange={(e) => setOverwriteCloud(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                />
                <span>Overwrite if an exported `.html` file already exists</span>
              </label>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4 py-2.5">
          <button
            type="button"
            disabled={busy}
            onClick={handleSafeClose}
            className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
}
