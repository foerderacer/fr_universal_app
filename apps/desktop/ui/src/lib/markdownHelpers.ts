import DOMPurify from "dompurify";

const MARKDOWN_ALLOWED_TAGS = [
  "a",
  "abbr",
  "b",
  "blockquote",
  "br",
  "code",
  "dd",
  "del",
  "details",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "ins",
  "kbd",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "q",
  "s",
  "section",
  "small",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
];

const MARKDOWN_ALLOWED_ATTR = [
  "alt",
  "align",
  "class",
  "colspan",
  "height",
  "href",
  "id",
  "open",
  "rel",
  "rowspan",
  "src",
  "start",
  "title",
  "width",
];

export function isSafeHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("#")) return true;
  if (trimmed.startsWith("//")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return /^(https?|mailto):/i.test(trimmed);
  }
  return false;
}

export function resolveRelativeCloudPath(
  docParentDir: string,
  rawSrc: string,
): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  // Reject protocol-relative URLs (//host/path), explicit schemes (http:, data:, javascript:, ...), and pure hashes
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("#") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return null;
  }

  // Strip query string and hash fragment before decoding path segments
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (!withoutQuery || withoutQuery.includes("\\")) {
    return null;
  }

  const baseParts =
    docParentDir === "/" ? [] : docParentDir.split("/").filter(Boolean);
  const relParts = withoutQuery.startsWith("/") ? [] : [...baseParts];

  for (const rawSeg of withoutQuery.split("/")) {
    if (!rawSeg || rawSeg === ".") continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return null;
    }
    if (decoded === "..") {
      if (relParts.length === 0) return null;
      relParts.pop();
    } else {
      relParts.push(decoded);
    }
  }

  if (relParts.length === 0) return null;
  return `/${relParts.join("/")}`;
}

export function sanitizeMarkdownHtml(rawHtml: string): string {
  const clean = DOMPurify.sanitize(rawHtml, {
    ALLOWED_TAGS: MARKDOWN_ALLOWED_TAGS,
    ALLOWED_ATTR: MARKDOWN_ALLOWED_ATTR,
    FORBID_TAGS: [
      "script",
      "style",
      "iframe",
      "object",
      "embed",
      "form",
      "input",
      "button",
      "textarea",
      "select",
      "meta",
      "link",
      "base",
    ],
    FORBID_ATTR: ["style", "srcset", "ping", "formaction", "xlink:href"],
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });

  // Enforce strict URL protocol validation on all retained href and src attributes
  const parser = new DOMParser();
  const parsed = parser.parseFromString(clean, "text/html");

  for (const el of Array.from(parsed.querySelectorAll("a[href]"))) {
    const href = el.getAttribute("href") ?? "";
    if (!isSafeHref(href)) {
      el.removeAttribute("href");
    } else if (/^https?:/i.test(href)) {
      el.setAttribute("rel", "noopener noreferrer");
    }
  }

  for (const img of Array.from(parsed.querySelectorAll("img[src]"))) {
    const src = img.getAttribute("src")?.trim() ?? "";
    const isHttp = /^https?:\/\//i.test(src);
    const isRelative =
      Boolean(src) &&
      !src.startsWith("//") &&
      !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(src);
    if (!isHttp && !isRelative) {
      img.removeAttribute("src");
    }
  }

  return parsed.body.innerHTML;
}

export function hasAdvancedMarkdownSyntax(md: string): boolean {
  return (
    /\$\$[\s\S]+?\$\$/.test(md) ||
    /(^|[^\\])\$[^$\n]+\$/.test(md) ||
    /```mermaid\b/i.test(md) ||
    /\[\^[^\]]+\]/.test(md) ||
    /<[a-zA-Z][^>]*>/.test(md)
  );
}
