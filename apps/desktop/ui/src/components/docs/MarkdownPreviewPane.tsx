import { isTauri } from "@tauri-apps/api/core";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { getMediaProxyUrl } from "../../lib/filesClient";
import {
  isStrictHttpUrl,
  resolveRelativeCloudPath,
} from "../../lib/markdownHelpers";
import {
  renderMarkdownPipeline,
  sanitizeMermaidSvg,
  validateMermaidSource,
  type CodeBlockSpec,
  type MermaidBlockSpec,
} from "../../lib/markdownPipeline";
import { openExternalUrl } from "../../lib/workspaceClient";

export interface PreviewCheckboxTogglePayload {
  docPath: string;
  expectedMarkdown: string;
  markerOffset: number;
  line: number;
}

export interface MarkdownPreviewPaneHandle {
  scrollToLine: (lineNumber: number) => void;
  scrollToHeading: (slug: string) => void;
  getRenderedHtml: () => string;
}

interface MarkdownPreviewPaneProps {
  markdown: string;
  docPath: string;
  zoomPercent?: number;
  onToggleCheckbox?: (payload: PreviewCheckboxTogglePayload) => void;
  onVisibleLineChange?: (lineNumber: number) => void;
}

// Module-level SVG cache keyed by `${theme}:${occ}:${source}` so typing elsewhere never flickers diagrams
const mermaidSvgCache = new Map<string, string>();
let mermaidRenderCounter = 0;

function isDarkThemeActive(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement.classList.contains("dark")
  );
}

export const MarkdownPreviewPane = forwardRef<
  MarkdownPreviewPaneHandle,
  MarkdownPreviewPaneProps
>(function MarkdownPreviewPane(
  {
    markdown,
    docPath,
    zoomPercent = 100,
    onToggleCheckbox,
    onVisibleLineChange,
  },
  ref,
) {
  const [renderedHtml, setRenderedHtml] = useState("");
  const [mermaidBlocks, setMermaidBlocks] = useState<MermaidBlockSpec[]>([]);
  const [isDark, setIsDark] = useState(() => isDarkThemeActive());

  const seqRef = useRef(0);
  const mermaidSeqRef = useRef(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const codeMapRef = useRef<Map<string, CodeBlockSpec>>(new Map());
  const renderedMetaRef = useRef<{ docPath: string; markdown: string } | null>(
    null,
  );
  const latestPropsRef = useRef({ docPath, markdown });
  latestPropsRef.current = { docPath, markdown };
  const programmaticScrollUntilRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  const onVisibleLineChangeRef = useRef(onVisibleLineChange);
  onVisibleLineChangeRef.current = onVisibleLineChange;
  const onToggleCheckboxRef = useRef(onToggleCheckbox);
  onToggleCheckboxRef.current = onToggleCheckbox;

  const docParentDir = useMemo(() => {
    const idx = docPath.lastIndexOf("/");
    return idx <= 0 ? "/" : docPath.slice(0, idx);
  }, [docPath]);

  // Track light/dark theme flips so Mermaid diagrams re-render in the matching theme
  useEffect(() => {
    const observer = new MutationObserver(() => {
      setIsDark(isDarkThemeActive());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => observer.disconnect();
  }, []);

  useImperativeHandle(ref, () => ({
    scrollToLine: (lineNumber: number) => {
      const container = containerRef.current;
      if (!container) return;
      const nodes = Array.from(
        container.querySelectorAll<HTMLElement>("[data-source-line]"),
      );
      if (nodes.length === 0) return;

      // Order-independent lookup (footnotes defined mid-document render at the end)
      let bestBefore: { el: HTMLElement; ln: number } | null = null;
      let smallestAfter: { el: HTMLElement; ln: number } | null = null;
      for (const el of nodes) {
        const ln = Number.parseInt(el.dataset.sourceLine ?? "", 10);
        if (!Number.isFinite(ln)) continue;
        if (ln <= lineNumber) {
          if (!bestBefore || ln >= bestBefore.ln) {
            bestBefore = { el, ln };
          }
        } else if (!smallestAfter || ln < smallestAfter.ln) {
          smallestAfter = { el, ln };
        }
      }
      const target = bestBefore?.el ?? smallestAfter?.el ?? null;
      if (!target) return;

      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      programmaticScrollUntilRef.current = Date.now() + 260;
      const containerRect = container.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const nextTop =
        container.scrollTop + (targetRect.top - containerRect.top) - 16;
      container.scrollTop = Math.max(0, nextTop);
    },
    scrollToHeading: (slug: string) => {
      const container = containerRef.current;
      if (!container) return;
      const el = container.querySelector<HTMLElement>(
        `[id="${CSS.escape(slug)}"]`,
      );
      if (!el) return;
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      programmaticScrollUntilRef.current = Date.now() + 300;
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    getRenderedHtml: () => articleRef.current?.innerHTML ?? renderedHtml,
  }));

  // Invalidate rendered metadata immediately on tab switch so stale controls cannot fire
  useEffect(() => {
    renderedMetaRef.current = null;
    setRenderedHtml("");
    setMermaidBlocks([]);
  }, [docPath]);

  // Debounced Markdown -> sanitized HTML + relative Nextcloud image proxy resolution
  useEffect(() => {
    const capturedDocPath = docPath;
    const capturedMarkdown = markdown;
    const timer = window.setTimeout(() => {
      const seq = ++seqRef.current;
      const result = renderMarkdownPipeline(capturedMarkdown);

      const codeMap = new Map<string, CodeBlockSpec>();
      for (const block of result.codeBlocks) {
        codeMap.set(block.id, block);
      }

      const parser = new DOMParser();
      const parsed = parser.parseFromString(result.html, "text/html");
      const imgs = Array.from(parsed.querySelectorAll("img"));

      const resolveAll = async () => {
        if (imgs.length > 0) {
          await Promise.all(
            imgs.map(async (img) => {
              const src = img.getAttribute("src")?.trim();
              if (!src) return;
              if (isStrictHttpUrl(src)) return;
              const cloudPath = resolveRelativeCloudPath(docParentDir, src);
              if (!cloudPath) {
                img.removeAttribute("src");
                return;
              }
              const proxyUrl = await getMediaProxyUrl(cloudPath).catch(
                () => null,
              );
              if (proxyUrl) {
                img.setAttribute("src", proxyUrl);
              } else if (isTauri()) {
                img.removeAttribute("src");
              }
            }),
          );
        }
        if (seq === seqRef.current) {
          codeMapRef.current = codeMap;
          renderedMetaRef.current = {
            docPath: capturedDocPath,
            markdown: capturedMarkdown,
          };
          setRenderedHtml(parsed.body.innerHTML);
          setMermaidBlocks(result.mermaidBlocks);
        }
      };

      void resolveAll();
    }, 150);

    return () => {
      window.clearTimeout(timer);
      seqRef.current += 1;
    };
  }, [markdown, docPath, docParentDir]);

  // Lazy-load and render Mermaid diagrams with strict security & SVG hash cache
  useEffect(() => {
    if (mermaidBlocks.length === 0) return;
    const seq = ++mermaidSeqRef.current;
    const theme = isDark ? "dark" : "default";

    // Paint cached SVGs immediately to avoid flicker (keyed by occurrence to avoid duplicate SVG IDs)
    const uncached: Array<{ block: MermaidBlockSpec; cacheKey: string }> = [];
    const seenCounts = new Map<string, number>();
    for (const block of mermaidBlocks) {
      const container = containerRef.current?.querySelector<HTMLElement>(
        `#${CSS.escape(block.id)}`,
      );
      if (!container) continue;
      const occ = seenCounts.get(block.source) ?? 0;
      seenCounts.set(block.source, occ + 1);
      const cacheKey = `${theme}:${occ}:${block.source}`;
      const cached = mermaidSvgCache.get(cacheKey);
      if (cached) {
        container.innerHTML = cached;
      } else {
        uncached.push({ block, cacheKey });
      }
    }

    if (uncached.length === 0) return;

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const mermaidModule = await import("mermaid");
          const mermaid = mermaidModule.default;
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme,
            flowchart: { htmlLabels: false },
            secure: [
              "secure",
              "securityLevel",
              "startOnLoad",
              "maxTextSize",
              "suppressErrorRendering",
              "themeCSS",
              "htmlLabels",
            ],
          });

          for (const { block, cacheKey } of uncached) {
            if (seq !== mermaidSeqRef.current) return;
            const host = containerRef.current?.querySelector<HTMLElement>(
              `#${CSS.escape(block.id)}`,
            );
            if (!host) continue;
            if (!block.source) {
              host.innerHTML =
                '<div class="fr-mermaid-error">Empty Mermaid diagram</div>';
              continue;
            }
            const validationError = validateMermaidSource(block.source);
            if (validationError) {
              const errDiv = document.createElement("div");
              errDiv.className = "fr-mermaid-error";
              errDiv.textContent = validationError;
              host.replaceChildren(errDiv);
              continue;
            }
            try {
              const renderId = `fr-mmd-${++mermaidRenderCounter}`;
              const { svg } = await mermaid.render(renderId, block.source);
              if (seq !== mermaidSeqRef.current) return;
              const safeSvg = sanitizeMermaidSvg(svg, renderId);
              mermaidSvgCache.set(cacheKey, safeSvg);
              if (mermaidSvgCache.size > 120) {
                const oldestKey = mermaidSvgCache.keys().next().value;
                if (oldestKey) mermaidSvgCache.delete(oldestKey);
              }
              host.innerHTML = safeSvg;
            } catch (err) {
              if (seq !== mermaidSeqRef.current) return;
              const msg =
                err instanceof Error ? err.message : "Invalid Mermaid syntax";
              const errDiv = document.createElement("div");
              errDiv.className = "fr-mermaid-error";
              errDiv.textContent = `Diagram syntax error: ${msg}`;
              host.replaceChildren(errDiv);
            }
          }
        } catch {
          // Ignore dynamic import errors on unmount.
        }
      })();
    }, 350);

    return () => {
      window.clearTimeout(timer);
      mermaidSeqRef.current += 1;
    };
  }, [mermaidBlocks, renderedHtml, isDark]);

  // Cleanup pending scroll RAF on unmount
  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  function handleScroll() {
    if (Date.now() < programmaticScrollUntilRef.current) return;
    if (!onVisibleLineChangeRef.current) return;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (Date.now() < programmaticScrollUntilRef.current) return;
      const container = containerRef.current;
      if (!container) return;
      const containerTop = container.getBoundingClientRect().top + 20;
      const nodes = Array.from(
        container.querySelectorAll<HTMLElement>("[data-source-line]"),
      );
      let bestTop = -Infinity;
      let topLine = 1;
      for (const el of nodes) {
        const rect = el.getBoundingClientRect();
        const ln = Number.parseInt(el.dataset.sourceLine ?? "", 10);
        if (!Number.isFinite(ln)) continue;
        if (rect.top <= containerTop && rect.top >= bestTop) {
          bestTop = rect.top;
          topLine = ln;
        }
      }
      onVisibleLineChangeRef.current?.(topLine);
    });
  }

  return (
    <div
      ref={containerRef}
      onScroll={handleScroll}
      className="h-full min-h-0 w-full min-w-0 overflow-y-auto bg-[var(--bg-surface)] px-6 py-5"
      onClick={(e) => {
        const target = e.target as HTMLElement | null;
        if (!target) return;

        // 1. Copy code button
        const copyBtn = target.closest<HTMLButtonElement>(
          "button.fr-code-copy[data-copy-block-id]",
        );
        if (copyBtn) {
          const blockId = copyBtn.dataset.copyBlockId;
          const spec = blockId ? codeMapRef.current.get(blockId) : undefined;
          if (spec && navigator.clipboard?.writeText) {
            void navigator.clipboard
              .writeText(spec.code)
              .then(() => {
                copyBtn.textContent = "Copied";
                window.setTimeout(() => {
                  if (copyBtn.isConnected) copyBtn.textContent = "Copy";
                }, 1600);
              })
              .catch(() => {});
          }
          return;
        }

        // 2. Clickable task list checkboxes (reject stale clicks if doc/content changed)
        const checkbox = target.closest<HTMLInputElement>(
          "input.fr-task-checkbox[data-task-offset]",
        );
        if (checkbox) {
          e.preventDefault();
          const renderedMeta = renderedMetaRef.current;
          if (
            !renderedMeta ||
            renderedMeta.docPath !== latestPropsRef.current.docPath ||
            renderedMeta.markdown !== latestPropsRef.current.markdown
          ) {
            return;
          }
          const markerOffset = Number.parseInt(
            checkbox.dataset.taskOffset ?? "",
            10,
          );
          const lineNum = Number.parseInt(checkbox.dataset.taskLine ?? "", 10);
          if (
            Number.isFinite(markerOffset) &&
            markerOffset >= 1 &&
            Number.isFinite(lineNum) &&
            lineNum >= 1
          ) {
            onToggleCheckboxRef.current?.({
              docPath: renderedMeta.docPath,
              expectedMarkdown: renderedMeta.markdown,
              markerOffset,
              line: lineNum,
            });
          }
          return;
        }

        // 3. Links (fragments scroll cleanly; external http/mailto open via Tauri opener)
        const anchor = target.closest("a");
        if (!anchor) return;
        const href = anchor.getAttribute("href");
        if (!href) return;
        e.preventDefault();
        if (href.startsWith("#")) {
          const targetId = href.slice(1);
          const targetEl = containerRef.current?.querySelector(
            `[id="${CSS.escape(targetId)}"]`,
          );
          targetEl?.scrollIntoView({ behavior: "smooth", block: "start" });
          return;
        }
        if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
          void openExternalUrl(href).catch(() => {});
        }
      }}
    >
      <article
        ref={articleRef}
        style={{ fontSize: `${(0.875 * zoomPercent) / 100}rem` }}
        className="fr-md-preview mx-auto w-full max-w-3xl"
        dangerouslySetInnerHTML={{ __html: renderedHtml }}
      />
    </div>
  );
});
