import { isTauri } from "@tauri-apps/api/core";
import MarkdownIt from "markdown-it";
import { useEffect, useMemo, useRef, useState } from "react";
import { getMediaProxyUrl } from "../../lib/filesClient";
import {
  isStrictHttpUrl,
  resolveRelativeCloudPath,
  sanitizeMarkdownHtml,
} from "../../lib/markdownHelpers";
import { openExternalUrl } from "../../lib/workspaceClient";

const mdParser = new MarkdownIt({
  html: true,
  linkify: true,
  typographer: false,
  breaks: false,
});

interface MarkdownPreviewPaneProps {
  markdown: string;
  docPath: string;
  zoomPercent?: number;
}

export function MarkdownPreviewPane({
  markdown,
  docPath,
  zoomPercent = 100,
}: MarkdownPreviewPaneProps) {
  const [renderedHtml, setRenderedHtml] = useState("");
  const seqRef = useRef(0);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const docParentDir = useMemo(() => {
    const idx = docPath.lastIndexOf("/");
    return idx <= 0 ? "/" : docPath.slice(0, idx);
  }, [docPath]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const seq = ++seqRef.current;
      const rawHtml = mdParser.render(markdown);
      const cleanHtml = sanitizeMarkdownHtml(rawHtml);

      const parser = new DOMParser();
      const parsed = parser.parseFromString(cleanHtml, "text/html");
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
          setRenderedHtml(parsed.body.innerHTML);
        }
      };

      void resolveAll();
    }, 120);

    return () => window.clearTimeout(timer);
  }, [markdown, docParentDir]);

  return (
    <div
      ref={containerRef}
      className="h-full min-h-0 w-full min-w-0 overflow-y-auto bg-[var(--bg-surface)] px-6 py-5"
      onClick={(e) => {
        const anchor = (e.target as HTMLElement | null)?.closest("a");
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
        style={{ fontSize: `${(0.875 * zoomPercent) / 100}rem` }}
        className="fr-md-preview mx-auto w-full max-w-3xl"
        dangerouslySetInnerHTML={{ __html: renderedHtml }}
      />
    </div>
  );
}
