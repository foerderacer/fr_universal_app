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

const RICH_EDITOR_ALLOWED_ATTR = [
  ...MARKDOWN_ALLOWED_ATTR,
  "data-type",
  "data-checked",
];

const SENTINEL_ORIGIN = "https://fr-local.invalid";

function hasControlOrBackslash(s: string): boolean {
  if (s.includes("\\")) return true;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function isStrictHttpUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlOrBackslash(trimmed)) return false;
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isSafeRelativeRef(rawRef: string): boolean {
  const trimmed = rawRef.trim();
  if (!trimmed || hasControlOrBackslash(trimmed)) return false;
  if (trimmed.startsWith("//") || trimmed.startsWith("#")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed, `${SENTINEL_ORIGIN}/`);
    return parsed.origin === SENTINEL_ORIGIN;
  } catch {
    return false;
  }
}

export function isSafeHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed || hasControlOrBackslash(trimmed)) return false;
  if (trimmed.startsWith("#")) return true;
  if (isStrictHttpUrl(trimmed)) return true;
  if (/^mailto:/i.test(trimmed)) return true;
  return isSafeRelativeRef(trimmed);
}

export function resolveRelativeCloudPath(
  docParentDir: string,
  rawSrc: string,
): string | null {
  const trimmed = rawSrc.trim();
  if (!isSafeRelativeRef(trimmed)) {
    return null;
  }

  // Strip query string and hash fragment before decoding path segments
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (!withoutQuery || hasControlOrBackslash(withoutQuery)) {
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

function enforceUrlAllowlist(html: string): {
  html: string;
  strippedImageCount: number;
} {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(html, "text/html");
  let strippedImageCount = 0;

  for (const el of Array.from(parsed.querySelectorAll("a[href]"))) {
    const href = el.getAttribute("href") ?? "";
    if (!isSafeHref(href)) {
      el.removeAttribute("href");
    } else if (isStrictHttpUrl(href)) {
      el.setAttribute("rel", "noopener noreferrer");
    }
  }

  for (const img of Array.from(parsed.querySelectorAll("img[src]"))) {
    const src = img.getAttribute("src")?.trim() ?? "";
    if (!isStrictHttpUrl(src) && !isSafeRelativeRef(src)) {
      img.removeAttribute("src");
      strippedImageCount += 1;
    }
  }

  return { html: parsed.body.innerHTML, strippedImageCount };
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

  return enforceUrlAllowlist(clean).html;
}

export interface RichEditorSanitizeResult {
  html: string;
  hasOrderedTaskList: boolean;
  strippedImageCount: number;
}

/**
 * Converts marked's GFM checklist HTML (`<ul><li><input type="checkbox" checked>...`)
 * into TipTap's `taskList` / `taskItem` structure, then runs the strict Markdown sanitizer
 * while retaining only `data-type` and `data-checked` for TipTap task nodes.
 * Also reports ordered task lists and stripped image sources so Rich mode stays read-only.
 */
export function sanitizeRichEditorHtml(
  rawHtml: string,
): RichEditorSanitizeResult {
  const preParser = new DOMParser();
  const doc = preParser.parseFromString(rawHtml, "text/html");

  const hasOrderedTaskList = Boolean(
    doc.querySelector('ol li input[type="checkbox"]'),
  );
  const initialImagesWithSrc = Array.from(
    doc.querySelectorAll("img[src]"),
  ).filter((img) => Boolean(img.getAttribute("src")?.trim())).length;

  for (const ul of Array.from(doc.querySelectorAll("ul"))) {
    const directItems = Array.from(ul.children).filter(
      (child) => child.tagName === "LI",
    );
    const taskItems = directItems.filter((li) => {
      const firstInput = li.querySelector(
        ':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]',
      );
      return Boolean(firstInput);
    });
    if (taskItems.length === 0) continue;

    ul.setAttribute("data-type", "taskList");
    for (const li of taskItems) {
      const checkbox = li.querySelector<HTMLInputElement>(
        ':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]',
      );
      const checked = Boolean(checkbox?.hasAttribute("checked"));
      checkbox?.remove();
      li.setAttribute("data-type", "taskItem");
      li.setAttribute("data-checked", checked ? "true" : "false");
    }
  }

  const clean = DOMPurify.sanitize(doc.body.innerHTML, {
    ALLOWED_TAGS: MARKDOWN_ALLOWED_TAGS,
    ALLOWED_ATTR: RICH_EDITOR_ALLOWED_ATTR,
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

  const enforced = enforceUrlAllowlist(clean);
  const remainingImagesWithSrc = Array.from(
    new DOMParser()
      .parseFromString(enforced.html, "text/html")
      .querySelectorAll("img[src]"),
  ).filter((img) => Boolean(img.getAttribute("src")?.trim())).length;
  const strippedImageCount = Math.max(
    enforced.strippedImageCount,
    initialImagesWithSrc - remainingImagesWithSrc,
  );

  return {
    html: enforced.html,
    hasOrderedTaskList,
    strippedImageCount,
  };
}

export function hasAdvancedMarkdownSyntax(md: string): boolean {
  return (
    /\$\$[\s\S]+?\$\$/.test(md) ||
    /(^|[^\\])\$[^$\n]+\$/.test(md) ||
    /```mermaid\b/i.test(md) ||
    /\[\^[^\]]+\]/.test(md) ||
    /^\s*\d+\.\s+\[[ xX]\]/m.test(md) ||
    /<[a-zA-Z][^>]*>/.test(md)
  );
}
