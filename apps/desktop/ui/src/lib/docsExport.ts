import { isTauri } from "@tauri-apps/api/core";
import type { ExportTocItem } from "../bindings/tauri";
import { printActiveWindow } from "./docsClient";
import { getMediaProxyUrl } from "./filesClient";
import {
  isSafeRelativeRef,
  isStrictHttpUrl,
  resolveRelativeCloudPath,
} from "./markdownHelpers";
import {
  renderMarkdownPipeline,
  validateMermaidSource,
  type HeadingItem,
} from "./markdownPipeline";
import { renderMermaidIsolated } from "./mermaidClient";

let exportMermaidCounter = 0;

// Module-level print job guard so overlapping prints never clobber the workspace title or DOM.
let activePrintPromise: Promise<void> | null = null;
let savedOriginalTitle: string | null = null;

function stripMarkdownExt(name: string): string {
  return name.replace(/\.(md|markdown)$/i, "") || "document";
}

function parentDirFromPath(docPath: string): string {
  const idx = docPath.lastIndexOf("/");
  return idx <= 0 ? "/" : docPath.slice(0, idx);
}

function parseIpv6Groups(host: string): number[] | null {
  if (!host.includes(":")) return null;
  let working = host;
  // Convert optional embedded IPv4 tail (e.g. ::ffff:127.0.0.1) into two hex groups
  const lastColon = working.lastIndexOf(":");
  const tail = working.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = tail.split(".").map((part) => Number(part));
    if (
      octets.length !== 4 ||
      octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
    ) {
      return null;
    }
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(":");
    const nums: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
      nums.push(Number.parseInt(part, 16));
    }
    return nums;
  };

  const left = parseSide(halves[0] ?? "");
  const right = halves.length === 2 ? parseSide(halves[1] ?? "") : [];
  if (!left || !right) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function isLoopbackOrUnspecifiedHost(rawHostname: string): boolean {
  const host = rawHostname
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.+$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) {
    return true;
  }
  if (host === "0.0.0.0" || host.startsWith("127.")) {
    return true;
  }
  const groups = parseIpv6Groups(host);
  if (groups) {
    const firstFiveZero =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0;
    const isAllZero =
      firstFiveZero && groups[5] === 0 && groups[6] === 0 && groups[7] === 0;
    const isLoopbackV6 =
      firstFiveZero && groups[5] === 0 && groups[6] === 0 && groups[7] === 1;
    if (isAllZero || isLoopbackV6) {
      return true;
    }
    // IPv4-mapped (::ffff:a.b.c.d) or IPv4-compatible (::a.b.c.d)
    if (firstFiveZero && (groups[5] === 0xffff || groups[5] === 0)) {
      const oct0 = (groups[6] >> 8) & 0xff;
      const oct1 = groups[6] & 0xff;
      const oct2 = (groups[7] >> 8) & 0xff;
      const oct3 = groups[7] & 0xff;
      if (
        oct0 === 127 ||
        (oct0 === 0 && oct1 === 0 && oct2 === 0 && oct3 === 0)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return isLoopbackOrUnspecifiedHost(parsed.hostname);
  } catch {
    return true;
  }
}

const EXPORT_DUMMY_BASE = "https://export.invalid/doc/page.html";

export function isSafeStandaloneHref(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^mailto:/i.test(trimmed)) return true;
  if (isStrictHttpUrl(trimmed)) {
    return !isLoopbackHttpUrl(trimmed);
  }
  const strippedTabs = trimmed.replace(/[\t\r\n]/g, "");
  if (
    !strippedTabs ||
    strippedTabs.startsWith("\\") ||
    strippedTabs.startsWith("//") ||
    strippedTabs.startsWith("/\\")
  ) {
    return false;
  }
  try {
    const resolved = new URL(trimmed, EXPORT_DUMMY_BASE);
    return (
      resolved.origin === "https://export.invalid" &&
      resolved.username === "" &&
      resolved.password === ""
    );
  } catch {
    return false;
  }
}

export function deriveExportFileName(docPath: string): string {
  const base = docPath.split("/").filter(Boolean).pop() ?? "document.md";
  return `${stripMarkdownExt(base)}.html`;
}

export function deriveCloudExportPath(docPath: string): string {
  const parent = parentDirFromPath(docPath);
  const fileName = deriveExportFileName(docPath);
  return parent === "/" ? `/${fileName}` : `${parent}/${fileName}`;
}

export function deriveDocumentTitle(
  docPath: string,
  headings: HeadingItem[],
): string {
  const firstH1 = headings.find((h) => h.level === 1 && h.text.trim());
  if (firstH1) return firstH1.text.trim();
  const base = docPath.split("/").filter(Boolean).pop() ?? "Document";
  return stripMarkdownExt(base);
}

export function headingsToExportToc(headings: HeadingItem[]): ExportTocItem[] {
  return headings.map((h) => ({
    level: h.level,
    text: h.text,
    slug: h.slug,
    line: h.line,
  }));
}

/**
 * Renders sanitized body HTML ready for standalone `.html` export or native Print/PDF.
 *
 * Security boundary:
 * - For standalone `.html` export (`hydrateCloudImagesForPrint = false`), relative image
 *   references stay clean relative paths and ephemeral loopback media-proxy URLs/tokens
 *   are stripped from BOTH `<img src>` and `<a href>` (also re-enforced in Rust via `ammonia`).
 * - For in-app Print/PDF (`hydrateCloudImagesForPrint = true`), relative Nextcloud
 *   images are hydrated transiently inside `#fr-docs-print-root` so embedded assets appear
 *   in the printed PDF, and the node is removed immediately when printing finishes or fails.
 */
export async function renderExportBodyHtml(
  markdown: string,
  docPath: string,
  options: {
    theme: "light" | "dark";
    hydrateCloudImagesForPrint?: boolean;
  },
): Promise<string> {
  const rendered = renderMarkdownPipeline(markdown);
  const parser = new DOMParser();
  const doc = parser.parseFromString(rendered.html, "text/html");

  // Strip transient interactive UI buttons (Copy Code buttons emitted as `.fr-code-copy`)
  for (const btn of Array.from(
    doc.querySelectorAll(".fr-code-copy, .fr-code-copy-btn"),
  )) {
    btn.remove();
  }

  // Convert interactive task checkboxes to static disabled checkboxes without editor metadata
  for (const cb of Array.from(
    doc.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
  )) {
    cb.disabled = true;
    cb.setAttribute("disabled", "");
    cb.removeAttribute("data-task-offset");
    cb.removeAttribute("data-task-line");
    cb.removeAttribute("data-task-nonce");
    cb.removeAttribute("aria-label");
  }

  // Strip loopback and browser-equivalent network-path URLs from links in standalone exports
  if (!options.hydrateCloudImagesForPrint) {
    for (const anchor of Array.from(doc.querySelectorAll("a[href]"))) {
      const href = anchor.getAttribute("href")?.trim();
      if (!href) continue;
      if (!isSafeStandaloneHref(href)) {
        anchor.removeAttribute("href");
      }
    }
  }

  // Resolve Mermaid blocks inside the CSP-isolated sandbox iframe using the target export theme
  if (rendered.mermaidBlocks.length > 0) {
    const mermaidTheme = options.theme === "dark" ? "dark" : "default";
    for (const block of rendered.mermaidBlocks) {
      const slot = doc.getElementById(block.id);
      if (!slot) continue;
      const errMsg = validateMermaidSource(block.source);
      if (errMsg) {
        const errDiv = doc.createElement("div");
        errDiv.className = "fr-mermaid-error";
        errDiv.textContent = `Diagram could not be exported: ${errMsg}`;
        slot.replaceChildren(errDiv);
        continue;
      }
      try {
        exportMermaidCounter += 1;
        const svgId = `fr-export-mmd-${exportMermaidCounter}`;
        const svgMarkup = await renderMermaidIsolated(
          block.source,
          svgId,
          mermaidTheme,
        );
        const svgDoc = parser.parseFromString(svgMarkup, "text/html");
        const svgEl = svgDoc.querySelector("svg");
        if (svgEl) {
          slot.replaceChildren(doc.importNode(svgEl, true));
        }
      } catch (err) {
        const errDiv = doc.createElement("div");
        errDiv.className = "fr-mermaid-error";
        errDiv.textContent =
          err instanceof Error
            ? `Diagram export error: ${err.message}`
            : "Diagram could not be rendered for export.";
        slot.replaceChildren(errDiv);
      }
    }
  }

  // Handle images according to export target
  const docParentDir = parentDirFromPath(docPath);
  const imgs = Array.from(doc.querySelectorAll("img"));
  if (imgs.length > 0) {
    await Promise.all(
      imgs.map(async (img) => {
        const src = img.getAttribute("src")?.trim();
        if (!src) {
          img.removeAttribute("src");
          return;
        }
        if (isStrictHttpUrl(src)) {
          if (!options.hydrateCloudImagesForPrint && isLoopbackHttpUrl(src)) {
            img.removeAttribute("src");
          }
          return;
        }
        if (!isSafeRelativeRef(src)) {
          img.removeAttribute("src");
          return;
        }
        if (options.hydrateCloudImagesForPrint) {
          const cloudPath = resolveRelativeCloudPath(docParentDir, src);
          if (!cloudPath) {
            img.removeAttribute("src");
            return;
          }
          const proxyUrl = await getMediaProxyUrl(cloudPath).catch(() => null);
          if (proxyUrl) {
            img.setAttribute("src", proxyUrl);
          } else if (isTauri()) {
            img.removeAttribute("src");
          }
        }
      }),
    );
  }

  return doc.body.innerHTML;
}

function escapePrintText(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Mounts a dedicated `#fr-docs-print-root` directly on `document.body`, waits briefly
 * for embedded images to decode, triggers native OS print (`WebviewWindow::print()` on
 * desktop for full macOS WKWebView + Windows WebView2 support, `window.print()` in browser),
 * and keeps the single active print job alive until cleanup finishes (or tears down
 * immediately if printing throws).
 */
export function printRenderedDocument(
  title: string,
  bodyHtml: string,
  toc: ExportTocItem[],
  includeToc: boolean,
  options?: { fallbackCleanupMs?: number },
): Promise<void> {
  if (activePrintPromise) {
    return Promise.reject(
      new Error("A print dialog is already open. Close it before printing again."),
    );
  }

  const fallbackCleanupMs = options?.fallbackCleanupMs ?? 1500;

  const job = (async () => {
    const existing = document.getElementById("fr-docs-print-root");
    if (existing) existing.remove();

    const root = document.createElement("div");
    root.id = "fr-docs-print-root";

    const tocHtml =
      includeToc && toc.length > 0
        ? `<nav class="fr-print-toc" aria-label="Table of contents"><div class="fr-print-toc-title">Contents</div><ul>${toc
            .slice(0, 200)
            .map((item) => {
              const level = Math.max(1, Math.min(6, item.level));
              const indent = (level - 1) * 12;
              return `<li style="padding-left:${indent}px"><a href="#${escapePrintText(item.slug)}">${escapePrintText(item.text)}</a></li>`;
            })
            .join("")}</ul></nav>`
        : "";

    root.innerHTML = `<article class="fr-md-preview fr-print-article">${tocHtml}${bodyHtml}</article>`;
    document.body.appendChild(root);

    // Wait up to 2.5s for hydrated Nextcloud images inside the print root to finish loading
    const imgs = Array.from(root.querySelectorAll("img"));
    if (imgs.length > 0) {
      await Promise.race([
        Promise.all(
          imgs.map(
            (img) =>
              new Promise<void>((resolve) => {
                if (img.complete) {
                  resolve();
                  return;
                }
                const done = () => resolve();
                img.addEventListener("load", done, { once: true });
                img.addEventListener("error", done, { once: true });
              }),
          ),
        ),
        new Promise<void>((resolve) => window.setTimeout(resolve, 2500)),
      ]);
    }

    if (savedOriginalTitle === null) {
      savedOriginalTitle = document.title;
    }
    const restoreTitle = savedOriginalTitle;
    document.title = title.trim() || restoreTitle;
    document.body.classList.add("fr-printing-doc");

    await new Promise<void>((resolve, reject) => {
      let cleaned = false;
      let sawPrintLifecycle = false;
      let sawWindowBlur = false;
      let mql: MediaQueryList | null = null;
      let focusTimer: number | null = null;
      let startupWatchdog: number | null = null;
      let focusPollInterval: number | null = null;

      const hasDocumentFocus = () =>
        typeof document.hasFocus === "function" ? document.hasFocus() : true;
      const focusedAtPrintStart = hasDocumentFocus();

      const teardown = () => {
        if (cleaned) return;
        cleaned = true;
        if (focusTimer !== null) {
          window.clearTimeout(focusTimer);
          focusTimer = null;
        }
        if (startupWatchdog !== null) {
          window.clearTimeout(startupWatchdog);
          startupWatchdog = null;
        }
        if (focusPollInterval !== null) {
          window.clearInterval(focusPollInterval);
          focusPollInterval = null;
        }
        document.body.classList.remove("fr-printing-doc");
        document.title = restoreTitle;
        savedOriginalTitle = null;
        root.remove();
        window.removeEventListener("beforeprint", onBeforePrint);
        window.removeEventListener("afterprint", finishOk);
        window.removeEventListener("blur", onWindowBlur);
        window.removeEventListener("focus", onWindowFocus);
        window.removeEventListener("pointerdown", onUserReturn, true);
        window.removeEventListener("keydown", onUserReturn, true);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        mql?.removeEventListener?.("change", onPrintMediaChange);
      };

      const finishOk = () => {
        if (cleaned) return;
        teardown();
        resolve();
      };

      const scheduleFocusFinish = (delayMs: number) => {
        if (cleaned || focusTimer !== null) return;
        focusTimer = window.setTimeout(finishOk, delayMs);
      };

      const onBeforePrint = () => {
        sawPrintLifecycle = true;
        if (startupWatchdog !== null) {
          window.clearTimeout(startupWatchdog);
          startupWatchdog = null;
        }
      };

      const onWindowBlur = () => {
        sawWindowBlur = true;
        if (startupWatchdog !== null) {
          window.clearTimeout(startupWatchdog);
          startupWatchdog = null;
        }
      };

      const onPrintMediaChange = (e: MediaQueryListEvent) => {
        if (e.matches) {
          sawPrintLifecycle = true;
          if (startupWatchdog !== null) {
            window.clearTimeout(startupWatchdog);
            startupWatchdog = null;
          }
        } else {
          finishOk();
        }
      };

      const onWindowFocus = () => {
        scheduleFocusFinish(150);
      };

      const onVisibilityChange = () => {
        if (
          document.visibilityState === "visible" &&
          (sawWindowBlur || sawPrintLifecycle) &&
          hasDocumentFocus()
        ) {
          scheduleFocusFinish(150);
        }
      };

      const onUserReturn = () => {
        finishOk();
      };

      window.addEventListener("beforeprint", onBeforePrint);
      window.addEventListener("afterprint", finishOk, { once: true });
      window.addEventListener("blur", onWindowBlur);
      if (typeof window.matchMedia === "function") {
        mql = window.matchMedia("print");
        if (mql.matches) sawPrintLifecycle = true;
        mql.addEventListener?.("change", onPrintMediaChange);
      }

      Promise.resolve()
        .then(() => printActiveWindow())
        .then(() => {
          if (cleaned) return;
          if (focusedAtPrintStart && !hasDocumentFocus()) {
            sawWindowBlur = true;
          }
          window.addEventListener("focus", onWindowFocus, { once: true });
          window.addEventListener("pointerdown", onUserReturn, {
            once: true,
            capture: true,
          });
          window.addEventListener("keydown", onUserReturn, {
            once: true,
            capture: true,
          });
          document.addEventListener("visibilitychange", onVisibilityChange);

          // Tauri's native print command returns Ok(()) without awaiting sheet dismissal or
          // surfacing a silent webview print failure. If no print lifecycle or window blur
          // ever occurs within `fallbackCleanupMs`, tear down so the modal never stays stuck.
          if (!sawPrintLifecycle && !sawWindowBlur) {
            startupWatchdog = window.setTimeout(() => {
              startupWatchdog = null;
              if (
                !cleaned &&
                !sawPrintLifecycle &&
                !sawWindowBlur &&
                !mql?.matches &&
                (!focusedAtPrintStart || hasDocumentFocus())
              ) {
                finishOk();
              }
            }, fallbackCleanupMs);
          }

          // Detect native modal print sheet dismissal even if macOS WKWebView omits `afterprint`
          // and `focus` events when returning key-window status to the app window.
          const pollMs = Math.max(
            25,
            Math.min(250, Math.floor(fallbackCleanupMs / 2)),
          );
          focusPollInterval = window.setInterval(() => {
            if (cleaned) return;
            if (focusedAtPrintStart && !hasDocumentFocus()) {
              sawWindowBlur = true;
              return;
            }
            if (
              (sawWindowBlur || sawPrintLifecycle) &&
              !mql?.matches &&
              hasDocumentFocus()
            ) {
              scheduleFocusFinish(Math.min(150, pollMs));
            }
          }, pollMs);
        })
        .catch((err) => {
          teardown();
          reject(err);
        });
    });
  })().finally(() => {
    activePrintPromise = null;
  });

  activePrintPromise = job;
  return job;
}
