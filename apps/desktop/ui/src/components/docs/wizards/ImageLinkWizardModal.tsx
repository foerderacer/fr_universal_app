import { Image as ImageIcon, Link2, Upload, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { fileToBase64, uploadDocAssetBase64 } from "../../../lib/docsClient";
import { buildMarkdownImage, buildMarkdownLink } from "../../../lib/docsWizards";
import { toUserFacingError } from "../../../lib/workspaceClient";
import { IconButton } from "../../ui/Tooltip";
import { Modal } from "../../ui/Modal";

interface ImageLinkWizardModalProps {
  initialMode: "image" | "link";
  docPath: string;
  initialText?: string;
  initialImageFile?: File | null;
  onInsert: (markdown: string) => void;
  onClose: () => void;
}

export function ImageLinkWizardModal({
  initialMode,
  docPath,
  initialText = "",
  initialImageFile = null,
  onInsert,
  onClose,
}: ImageLinkWizardModalProps) {
  const [mode, setMode] = useState<"image" | "link">(initialMode);
  const [altOrLabel, setAltOrLabel] = useState(
    initialText ||
      (initialImageFile
        ? initialImageFile.name.replace(/\.[^.]+$/, "")
        : ""),
  );
  const [url, setUrl] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(
    initialImageFile,
  );
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [previewObjectUrl, setPreviewObjectUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedFile) {
      setPreviewObjectUrl(null);
      return;
    }
    const objUrl = URL.createObjectURL(selectedFile);
    setPreviewObjectUrl(objUrl);
    return () => URL.revokeObjectURL(objUrl);
  }, [selectedFile]);

  async function handleConfirm() {
    setError(null);
    if (mode === "link") {
      const md = buildMarkdownLink(altOrLabel, url);
      if (!md) {
        setError("Enter a valid https://, http://, mailto:, #anchor, or relative link.");
        return;
      }
      onInsert(md);
      onClose();
      return;
    }

    // Image mode: either upload selected local/pasted File to `./assets/` or use entered URL
    let finalSrc = url.trim();
    if (selectedFile) {
      setUploading(true);
      try {
        const b64 = await fileToBase64(selectedFile);
        finalSrc = await uploadDocAssetBase64(
          docPath,
          selectedFile.name || "pasted-image.png",
          b64,
        );
      } catch (err) {
        setError(toUserFacingError(err).message);
        setUploading(false);
        return;
      } finally {
        setUploading(false);
      }
    }

    const md = buildMarkdownImage(altOrLabel || "image", finalSrc);
    if (!md) {
      setError("Choose a raster image file (.png, .jpg, .webp, .gif) or enter a valid image URL.");
      return;
    }
    onInsert(md);
    onClose();
  }

  return (
    <Modal
      ariaLabel={mode === "image" ? "Insert Image" : "Insert Link"}
      closeOnScrim={!uploading}
      closeOnEscape={!uploading}
      onClose={onClose}
    >
      <div className="flex w-full max-w-lg flex-col overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-xl">
        {/* Header */}
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
              {mode === "image" ? (
                <ImageIcon
                  className="h-4 w-4 text-[var(--accent-text)]"
                  strokeWidth={1.5}
                />
              ) : (
                <Link2
                  className="h-4 w-4 text-[var(--accent-text)]"
                  strokeWidth={1.5}
                />
              )}
              {mode === "image" ? "Insert Image" : "Insert Link"}
            </span>
            <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--bg-app)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => {
                  setMode("image");
                  setError(null);
                }}
                className={`rounded px-2 py-0.5 font-medium ${
                  mode === "image"
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)]"
                }`}
              >
                Image
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode("link");
                  setError(null);
                }}
                className={`rounded px-2 py-0.5 font-medium ${
                  mode === "link"
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)]"
                }`}
              >
                Link
              </button>
            </div>
          </div>
          <IconButton label="Close dialog" onClick={onClose}>
            <X className="h-4 w-4" strokeWidth={1.5} />
          </IconButton>
        </div>

        {/* Body */}
        <div className="space-y-3 p-4 text-xs">
          {error && (
            <div className="rounded-md border border-[var(--status-danger)] bg-[var(--status-danger-soft)] px-2.5 py-1.5 text-xs text-[var(--status-danger-text)]">
              {error}
            </div>
          )}

          {mode === "image" && (
            <div className="space-y-2 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="font-medium text-[var(--text-primary)]">
                    Upload to Nextcloud <span className="mono-num">./assets/</span>
                  </p>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Supports PNG, JPG, WebP, GIF (max 15 MiB)
                  </p>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null;
                    e.target.value = "";
                    if (file) {
                      setSelectedFile(file);
                      setUrl("");
                      if (!altOrLabel.trim()) {
                        setAltOrLabel(file.name.replace(/\.[^.]+$/, ""));
                      }
                    }
                  }}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Upload className="h-3.5 w-3.5" strokeWidth={1.5} />
                  Choose Image
                </button>
              </div>
              {selectedFile && (
                <div className="flex items-center gap-3 rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] p-2">
                  {previewObjectUrl && (
                    <img
                      src={previewObjectUrl}
                      alt="Selected preview"
                      className="h-12 w-12 rounded border border-[var(--border-hairline)] object-cover"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-[var(--text-primary)]">
                      {selectedFile.name || "pasted-image.png"}
                    </p>
                    <p className="mono-num text-[10px] text-[var(--text-muted)]">
                      {(selectedFile.size / 1024).toFixed(1)} KB
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedFile(null)}
                    className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    Clear
                  </button>
                </div>
              )}
            </div>
          )}

          <div>
            <label
              htmlFor="fr-imglink-label"
              className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
            >
              {mode === "image" ? "Alt Text / Caption" : "Link Text"}
            </label>
            <input
              id="fr-imglink-label"
              type="text"
              value={altOrLabel}
              onChange={(e) => setAltOrLabel(e.target.value)}
              placeholder={
                mode === "image" ? "Front wing wind-tunnel plot" : "Ruleset PDF"
              }
              className="h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>

          {(!selectedFile || mode === "link") && (
            <div>
              <label
                htmlFor="fr-imglink-url"
                className="mb-1 block text-[11px] font-medium text-[var(--text-muted)] uppercase"
              >
                {mode === "image" ? "Or Image Path / URL" : "Destination URL or Anchor"}
              </label>
              <input
                id="fr-imglink-url"
                type="text"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder={
                  mode === "image"
                    ? "./assets/diagram.png or https://..."
                    : "https://..., mailto:..., #section, or ./other.md"
                }
                className="mono-num h-7 w-full rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-4 py-2.5">
          <button
            type="button"
            disabled={uploading}
            onClick={onClose}
            className="h-7 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={uploading || (mode === "image" ? !selectedFile && !url.trim() : !url.trim())}
            onClick={() => void handleConfirm()}
            className="h-7 rounded-md bg-[var(--accent)] px-3 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            {uploading
              ? "Uploading…"
              : mode === "image"
                ? selectedFile
                  ? "Upload & Insert Image"
                  : "Insert Image"
                : "Insert Link"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
