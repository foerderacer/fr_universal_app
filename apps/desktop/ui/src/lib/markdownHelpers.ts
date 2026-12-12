import DOMPurify from "dompurify";

export function resolveRelativeCloudPath(
  docParentDir: string,
  rawSrc: string,
): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed || /^(https?:|data:|blob:|mailto:|#)/i.test(trimmed)) {
    return null;
  }
  const baseParts =
    docParentDir === "/" ? [] : docParentDir.split("/").filter(Boolean);
  const relParts = trimmed.startsWith("/") ? [] : [...baseParts];
  for (const seg of trimmed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (relParts.length === 0) return null;
      relParts.pop();
    } else {
      relParts.push(seg);
    }
  }
  return `/${relParts.join("/")}`;
}

export function sanitizeMarkdownHtml(rawHtml: string): string {
  return DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "form"],
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });
}

export function hasAdvancedMarkdownSyntax(md: string): boolean {
  return (
    /\$\$[\s\S]+?\$\$/.test(md) ||
    /(^|[^\\])\$[^$\n]+\$/.test(md) ||
    /```mermaid\b/i.test(md) ||
    /\[\^[^\]]+\]/.test(md)
  );
}
