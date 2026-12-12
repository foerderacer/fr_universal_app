import DOMPurify from "dompurify";
import hljs from "highlight.js";
import katex from "katex";
import MarkdownIt from "markdown-it";
import markdownItFootnote from "markdown-it-footnote";
import { isSafeHref, isSafeRelativeRef, isStrictHttpUrl } from "./markdownHelpers";
export { createMermaidSafeConfig, type MermaidTheme } from "./mermaidConfig";

type MarkdownItInstance = InstanceType<typeof MarkdownIt>;
type InlineRule = Parameters<MarkdownItInstance["inline"]["ruler"]["before"]>[2];
type BlockRule = Parameters<MarkdownItInstance["block"]["ruler"]["before"]>[2];

export interface HeadingItem {
  level: number;
  text: string;
  slug: string;
  line: number;
}

export interface FootnoteItem {
  id: string;
  text: string;
  line: number;
}

export interface DocStats {
  lines: number;
  words: number;
  chars: number;
  readingMinutes: number;
}

export interface MermaidBlockSpec {
  id: string;
  source: string;
  line: number;
}

export interface CodeBlockSpec {
  id: string;
  code: string;
  lang: string;
  highlightedHtml: string;
  line: number;
}

export interface TaskCheckboxSpec {
  id: string;
  checked: boolean;
  line: number;
  markerOffset: number;
}

export interface RenderPipelineResult {
  nonce: string;
  html: string;
  mermaidBlocks: MermaidBlockSpec[];
  codeBlocks: CodeBlockSpec[];
  taskCheckboxes: TaskCheckboxSpec[];
  headings: HeadingItem[];
}

export type OutlineMode = "off" | "numeric" | "mixed" | "roman";

export interface OutlineEditResult {
  fromOffset: number;
  toOffset: number;
  insert: string;
  cursorOffset: number;
}

const PREVIEW_ALLOWED_TAGS = [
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

const PREVIEW_ALLOWED_ATTR = [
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

const ALLOWED_FOOTNOTE_CLASSES = new Set([
  "footnotes",
  "footnotes-sep",
  "footnotes-list",
  "footnote-item",
  "footnote-ref",
  "footnote-backref",
]);

const LOCAL_FRAGMENT_REF_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;
const SAFE_CSS_LOCAL_URL_RE = /^url\(\s*['"]?#[A-Za-z_][A-Za-z0-9_.:-]*['"]?\s*\)$/i;

function isLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "[::1]" ||
      host.startsWith("127.")
    );
  } catch {
    return false;
  }
}

/**
 * Validates Mermaid diagram source BEFORE passing it to `mermaid.render()` so
 * Mermaid's internal image/icon loaders or config directives cannot make
 * loopback/external requests or inject unscoped CSS.
 * Returns a user-friendly error message when blocked, or `null` when safe.
 */
export function validateMermaidSource(source: string): string | null {
  if (/^\s*---(?:\r?\n|$)/.test(source)) {
    return "Mermaid frontmatter configuration is disabled for security.";
  }
  if (/%%[\t ]*\{/.test(source)) {
    return "Mermaid directives are disabled for security.";
  }
  if (
    /@\{[\s\S]*?(?:^|[\s,{])["']?(?:img|icon)["']?\s*:/im.test(source) ||
    /\bshape\s*:\s*["']?image["']?/i.test(source)
  ) {
    return "External images and icons in Mermaid diagrams are disabled for security.";
  }
  if (/<(?:img|image|iframe|script|object|embed|foreignobject|style)\b/i.test(source)) {
    return "Embedded HTML media or style tags in Mermaid diagrams are disabled for security.";
  }
  if (/\burl\s*\(|@import\b/i.test(source)) {
    return "External CSS URLs in Mermaid diagrams are disabled for security.";
  }
  // Reject unsafe click link destinations (quoted or unquoted)
  const clickMatches = source.matchAll(
    /^\s*click\s+\S+\s+(?:href\s+)?(?:"([^"]+)"|'([^']+)'|(\S+))/gim,
  );
  for (const m of clickMatches) {
    const dest = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!dest || dest.toLowerCase() === "call") continue;
    if (!isStrictHttpUrl(dest) || isLoopbackUrl(dest)) {
      return "Unsafe click link URL in Mermaid diagram.";
    }
  }
  return null;
}

function hasUnsafeCssUrl(value: string): boolean {
  // Match both complete `url(...)` and unterminated `url(...` at end-of-input
  const matches = Array.from(value.matchAll(/url\s*\([^)]*\)?/gi));
  if (matches.length === 0) {
    return /url\s*\(/i.test(value);
  }
  for (const m of matches) {
    if (!SAFE_CSS_LOCAL_URL_RE.test(m[0])) {
      return true;
    }
  }
  return false;
}

const ALLOWED_SVG_CSS_PROPERTIES = new Set([
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "color",
  "opacity",
  "visibility",
  "pointer-events",
  "cursor",
  "font",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant",
  "line-height",
  "letter-spacing",
  "text-anchor",
  "text-align",
  "text-decoration",
  "dominant-baseline",
  "alignment-baseline",
  "white-space",
  "word-break",
  "overflow-wrap",
  "margin",
  "padding",
  "width",
  "height",
  "max-width",
  "min-width",
  "max-height",
  "min-height",
  "rx",
  "ry",
  "background-color",
  "border",
  "border-color",
  "border-width",
  "border-style",
  "border-radius",
  "outline",
  "transform",
  "transform-origin",
  "animation",
  "transition",
  "shape-rendering",
  "vector-effect",
  "marker-start",
  "marker-mid",
  "marker-end",
]);

const LOCAL_URL_ALLOWED_PROPS = new Set([
  "marker-start",
  "marker-mid",
  "marker-end",
  "fill",
  "stroke",
]);

const UNSAFE_CSS_VALUE_RE =
  /\\|\/\*|\*\/|@|(?:^|[^a-z-])(?:image-set|image|cross-fade|element|expression|var)\s*\(|(?:https?|data|blob|asset|file|javascript|vbscript)\s*:|\/\//i;

function sanitizeSvgCssDeclarations(rawDeclarations: string): string {
  const safeParts: string[] = [];
  for (const part of rawDeclarations.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) continue;
    const prop = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const val = trimmed.slice(colonIdx + 1).trim();
    if (!prop || !val) continue;
    if (!ALLOWED_SVG_CSS_PROPERTIES.has(prop)) {
      continue;
    }
    if (UNSAFE_CSS_VALUE_RE.test(val)) {
      continue;
    }
    if (prop === "cursor" && !/^[a-z-]+(?:\s*!important)?$/i.test(val)) {
      continue;
    }
    if (/url\s*\(/i.test(val)) {
      if (!LOCAL_URL_ALLOWED_PROPS.has(prop) || hasUnsafeCssUrl(val)) {
        continue;
      }
    }
    safeParts.push(`${prop}:${val}`);
  }
  return safeParts.join(";");
}

const SAFE_SIMPLE_COMPOUND_RE =
  /^(?:[A-Za-z_][A-Za-z0-9_-]*|\*)?(?:(?:\.|#|:)[A-Za-z_][A-Za-z0-9_-]*)*$/;

function isSelectorStrictlyScopedToRoot(selector: string, svgId: string): boolean {
  const s = selector.trim();
  if (!s) return false;
  // Strictly disallow brackets, parens, quotes, CSS escapes, sibling combinators,
  // and at-rules/braces so no quoted-attribute or escape trick can smuggle a combinator.
  if (/[\\[\]()"'+~@;{}]/.test(s)) {
    return false;
  }
  // Disallow selectors targeting document-level elements
  if (/(?:^|[\s>.:#])(?:root|html|body)(?:$|[\s>.:#])/i.test(s)) {
    return false;
  }

  // Split into compound tokens separated solely by descendant (whitespace) or child (`>`) combinators
  const normalized = s.replace(/\s*>\s*/g, " > ").trim();
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;

  const first = tokens[0] ?? "";
  const rootPrefix = `#${svgId}`;
  if (first !== rootPrefix) {
    if (!first.startsWith(rootPrefix)) return false;
    const afterRoot = first.charAt(rootPrefix.length);
    if (afterRoot !== "." && afterRoot !== ":") return false;
    if (!SAFE_SIMPLE_COMPOUND_RE.test(first)) return false;
  }

  let prevWasChildCombinator = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    if (tok === ">") {
      if (prevWasChildCombinator || i === tokens.length - 1) return false;
      prevWasChildCombinator = true;
      continue;
    }
    prevWasChildCombinator = false;
    if (!SAFE_SIMPLE_COMPOUND_RE.test(tok)) {
      return false;
    }
  }
  return true;
}

function sanitizeScopedSvgStylesheet(css: string, svgId: string): string {
  if (!svgId || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(svgId)) {
    return "";
  }
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const safeRules: string[] = [];
  const ruleRe = /([^{}@]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = ruleRe.exec(stripped)) !== null) {
    const rawSelectors = (match[1] ?? "").trim();
    const rawBody = (match[2] ?? "").trim();
    if (!rawSelectors || !rawBody) continue;
    const scopedSelectors = rawSelectors
      .split(",")
      .map((s) => s.trim())
      .filter((s) => isSelectorStrictlyScopedToRoot(s, svgId))
      // Anchor every selector to `svg#<id>` so it can never match non-SVG HTML elements (e.g. headings)
      .map((s) => `svg${s}`);
    if (scopedSelectors.length === 0) continue;
    const cleanBody = sanitizeSvgCssDeclarations(rawBody);
    if (!cleanBody) continue;
    safeRules.push(`${scopedSelectors.join(",")}{${cleanBody}}`);
  }
  return safeRules.join("\n");
}

/**
 * Strictly sanitizes Mermaid-generated SVG output: removes image/foreignObject/script
 * elements, enforces URL policy on `href` and presentation `url(...)` attributes,
 * and scopes all CSS rules strictly to the diagram's own root `#id`.
 */
export function sanitizeMermaidSvg(rawSvg: string, expectedRootId?: string): string {
  const clean = DOMPurify.sanitize(rawSvg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: [
      "script",
      "foreignObject",
      "iframe",
      "object",
      "embed",
      "image",
      "img",
      "feImage",
      "use",
      "animate",
      "set",
    ],
    FORBID_ATTR: ["xlink:href", "srcset", "ping", "formaction"],
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });

  const parser = new DOMParser();
  const doc = parser.parseFromString(clean, "text/html");
  const svg = doc.querySelector("svg");
  if (!svg) return "";

  const svgId = expectedRootId || svg.getAttribute("id") || "";
  if (svgId) {
    svg.setAttribute("id", svgId);
  }

  for (const styleEl of Array.from(svg.querySelectorAll("style"))) {
    const safeCss = sanitizeScopedSvgStylesheet(styleEl.textContent ?? "", svgId);
    if (safeCss) {
      styleEl.textContent = safeCss;
    } else {
      styleEl.remove();
    }
  }

  const urlBearingAttrs = [
    "fill",
    "stroke",
    "filter",
    "clip-path",
    "mask",
    "marker-start",
    "marker-mid",
    "marker-end",
  ];

  for (const el of [svg, ...Array.from(svg.querySelectorAll("*"))]) {
    el.removeAttribute("xlink:href");

    if (el.hasAttribute("href")) {
      const href = (el.getAttribute("href") ?? "").trim();
      if (el.tagName.toLowerCase() === "a") {
        if (
          LOCAL_FRAGMENT_REF_RE.test(href) ||
          (isStrictHttpUrl(href) && !isLoopbackUrl(href))
        ) {
          if (isStrictHttpUrl(href)) {
            el.setAttribute("rel", "noopener noreferrer");
          }
        } else {
          el.removeAttribute("href");
        }
      } else if (!LOCAL_FRAGMENT_REF_RE.test(href)) {
        el.removeAttribute("href");
      }
    }

    if (el.hasAttribute("style")) {
      const cleanStyle = sanitizeSvgCssDeclarations(el.getAttribute("style") ?? "");
      if (cleanStyle) {
        el.setAttribute("style", cleanStyle);
      } else {
        el.removeAttribute("style");
      }
    }

    for (const attr of urlBearingAttrs) {
      const val = el.getAttribute(attr);
      if (val && hasUnsafeCssUrl(val)) {
        el.removeAttribute(attr);
      }
    }
  }

  return svg.outerHTML;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function slugifyHeading(text: string): string {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return base || "section";
}

const INTERNAL_SLOT_ID_RE = /^fr-(?:mmd|mermaid|katex|code|task)-/;

function allocateUniqueSlug(rawText: string, usedIds: Set<string>): string {
  const rawBase = slugifyHeading(rawText);
  // Reserve only internal diagram/placeholder ID prefixes so headings like `# FR Setup` keep `#fr-setup`
  const base = INTERNAL_SLOT_ID_RE.test(rawBase)
    ? `heading-${rawBase}`
    : rawBase;
  let candidate = base;
  let suffix = 1;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function createConfiguredMarkdownIt(): MarkdownItInstance {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    typographer: false,
    breaks: false,
  });
  md.use(markdownItFootnote);
  md.inline.ruler.before("escape", "math_inline", mathInlineRule);
  md.block.ruler.before("fence", "math_block", mathBlockRule, {
    alt: ["paragraph", "reference", "blockquote", "list"],
  });
  return md;
}

function reserveFootnoteIds(
  tokens: ReturnType<MarkdownItInstance["parse"]>,
  usedIds: Set<string>,
): void {
  for (const tok of tokens) {
    if (tok.type === "footnote_open") {
      const idNum =
        typeof tok.meta?.id === "number" ? tok.meta.id + 1 : null;
      if (idNum !== null) {
        usedIds.add(`fn${idNum}`);
      }
    }
    if (tok.children) {
      for (const child of tok.children) {
        if (child.type === "footnote_ref") {
          const idNum =
            typeof child.meta?.id === "number" ? child.meta.id + 1 : null;
          if (idNum !== null) {
            usedIds.add(`fn${idNum}`);
            const subId =
              typeof child.meta?.subId === "number" && child.meta.subId > 0
                ? `:${child.meta.subId}`
                : "";
            usedIds.add(`fnref${idNum}${subId}`);
          }
        }
      }
    }
  }
}

function extractInlineHeadingText(
  inlineTok: ReturnType<MarkdownItInstance["parse"]>[number] | undefined,
): string {
  if (!inlineTok) return "";
  if (!inlineTok.children || inlineTok.children.length === 0) {
    return inlineTok.content.trim();
  }
  let text = "";
  for (const child of inlineTok.children) {
    if (
      child.type === "text" ||
      child.type === "text_special" ||
      child.type === "code_inline" ||
      child.type === "math_inline"
    ) {
      text += child.content;
    } else if (child.type === "softbreak" || child.type === "hardbreak") {
      text += " ";
    } else if (child.type === "image") {
      text += child.content;
    }
  }
  return text.trim() || inlineTok.content.trim();
}

/**
 * Extracts Markdown headings using the exact same `markdown-it` parser and
 * collision-free ID allocator as `renderMarkdownPipeline`, so Setext headings,
 * blockquoted headings, raw HTML blocks, and footnote IDs always match 1:1.
 */
export function extractHeadings(markdown: string): HeadingItem[] {
  const md = createConfiguredMarkdownIt();
  const tokens = md.parse(markdown, {});
  const usedIds = new Set<string>();
  reserveFootnoteIds(tokens, usedIds);

  const headings: HeadingItem[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token?.type !== "heading_open") continue;
    const inlineTok = tokens[i + 1];
    const headingText = extractInlineHeadingText(inlineTok);
    const level = Number.parseInt(token.tag.slice(1), 10) || 1;
    const line = token.map ? token.map[0] + 1 : 1;
    const slug = allocateUniqueSlug(headingText, usedIds);
    if (headingText) {
      headings.push({ level, text: headingText, slug, line });
    }
  }
  return headings;
}

/**
 * Extracts GFM footnote definitions (`[^label]: content`) using the exact same
 * `markdown-it` + `markdown-it-footnote` parser as the live renderer, so
 * definitions inside block quotes or lists are detected while fenced/indented
 * code blocks and raw HTML blocks are skipped.
 */
export function extractFootnotes(markdown: string): FootnoteItem[] {
  const md = createConfiguredMarkdownIt();
  const collected: FootnoteItem[] = [];
  const seenLabels = new Set<string>();
  const lines = markdown.split(/\r\n|\r|\n/);

  md.core.ruler.before("footnote_tail", "collect_footnotes", (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok?.type !== "footnote_reference_open") continue;
      const label =
        typeof tok.meta?.label === "string" ? tok.meta.label.trim() : "";
      if (!label) continue;

      let line = 0;
      const textParts: string[] = [];
      let depth = 1;
      for (let j = i + 1; j < tokens.length; j += 1) {
        const inner = tokens[j];
        if (!inner) continue;
        if (inner.type === "footnote_reference_open") {
          depth += 1;
        } else if (inner.type === "footnote_reference_close") {
          depth -= 1;
          if (depth === 0) break;
        }
        if (line === 0 && inner.map && inner.map.length > 0) {
          line = inner.map[0] + 1;
        }
        if (inner.type === "inline" && inner.content.trim()) {
          textParts.push(inner.content.trim());
        }
      }

      if (line === 0) {
        const needle = `[^${label}]:`;
        const foundIdx = lines.findIndex((l) => l.includes(needle));
        line = foundIdx >= 0 ? foundIdx + 1 : 1;
      }

      seenLabels.add(label);
      collected.push({
        id: label,
        text: textParts.join(" ").replace(/\s+/g, " ").trim(),
        line,
      });
    }
  });

  const env: { footnotes?: { refs?: Record<string, number> } } = {};
  md.parse(markdown, env);

  // Safety net: ensure any label recorded in `env.footnotes.refs` is present.
  const refs = env.footnotes?.refs;
  if (refs) {
    for (const key of Object.keys(refs)) {
      const label = key.startsWith(":") ? key.slice(1) : key;
      if (label && !seenLabels.has(label)) {
        const needle = `[^${label}]:`;
        const foundIdx = lines.findIndex((l) => l.includes(needle));
        collected.push({
          id: label,
          text: "",
          line: foundIdx >= 0 ? foundIdx + 1 : 1,
        });
      }
    }
  }

  return collected;
}

export function computeDocStats(markdown: string): DocStats {
  const lines = markdown.length === 0 ? 0 : markdown.split(/\r\n|\r|\n/).length;
  const trimmed = markdown.trim();
  const words = trimmed ? trimmed.split(/\s+/).length : 0;
  const chars = markdown.length;
  const readingMinutes = words === 0 ? 0 : Math.max(1, Math.ceil(words / 200));
  return { lines, words, chars, readingMinutes };
}

const TASK_LINE_PREFIX_RE =
  /^((?:\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)*\s*(?:>\s*)*)\[([ xX])\](?=\s|$)/;

function computeLineStarts(markdown: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < markdown.length; i += 1) {
    const ch = markdown.charCodeAt(i);
    if (ch === 0x0d /* \r */) {
      if (markdown.charCodeAt(i + 1) === 0x0a /* \n */) {
        i += 1;
      }
      starts.push(i + 1);
    } else if (ch === 0x0a /* \n */) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function findTaskMarkerOffsetOnLine(
  markdown: string,
  lineStarts: number[],
  zeroBasedLine: number,
): number | null {
  if (zeroBasedLine < 0 || zeroBasedLine >= lineStarts.length) return null;
  const lineStart = lineStarts[zeroBasedLine] ?? 0;
  const nextLineStart =
    zeroBasedLine + 1 < lineStarts.length
      ? (lineStarts[zeroBasedLine + 1] ?? markdown.length)
      : markdown.length;
  let lineEnd = nextLineStart;
  if (lineEnd > lineStart && markdown.charCodeAt(lineEnd - 1) === 0x0a) {
    lineEnd -= 1;
  }
  if (lineEnd > lineStart && markdown.charCodeAt(lineEnd - 1) === 0x0d) {
    lineEnd -= 1;
  }
  const lineText = markdown.slice(lineStart, lineEnd);
  const match = lineText.match(TASK_LINE_PREFIX_RE);
  if (!match) return null;
  const prefix = match[1] ?? "";
  const stateOffset = lineStart + prefix.length + 1;
  if (
    markdown.charAt(stateOffset - 1) !== "[" ||
    markdown.charAt(stateOffset + 1) !== "]"
  ) {
    return null;
  }
  return stateOffset;
}

/**
 * Toggles a Markdown task checkbox state character at the exact UTF-16 offset
 * of the character inside `[ ]` / `[x]` / `[X]`. Preserves all surrounding text
 * and line endings.
 */
export function toggleCheckboxAtOffset(
  markdown: string,
  markerOffset: number,
): string {
  if (
    markerOffset < 1 ||
    markerOffset >= markdown.length - 1 ||
    markdown.charAt(markerOffset - 1) !== "[" ||
    markdown.charAt(markerOffset + 1) !== "]"
  ) {
    return markdown;
  }
  const ch = markdown.charAt(markerOffset);
  if (ch !== " " && ch !== "x" && ch !== "X") return markdown;
  const replacement = ch === " " ? "x" : " ";
  return (
    markdown.slice(0, markerOffset) +
    replacement +
    markdown.slice(markerOffset + 1)
  );
}

/**
 * Toggles a Markdown task checkbox (`[ ]` <-> `[x]`) on the given 1-based line number
 * without modifying any surrounding lines or altering line endings.
 */
export function toggleCheckboxAtLine(
  markdown: string,
  oneBasedLine: number,
): string {
  if (oneBasedLine < 1) return markdown;
  const lineStarts = computeLineStarts(markdown);
  const offset = findTaskMarkerOffsetOnLine(
    markdown,
    lineStarts,
    oneBasedLine - 1,
  );
  if (offset === null) return markdown;
  return toggleCheckboxAtOffset(markdown, offset);
}

// ---------------------------------------------------------------------------
// KaTeX math rules for markdown-it
// ---------------------------------------------------------------------------

const mathInlineRule: InlineRule = (state, silent) => {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x24 /* $ */) return false;
  // Don't consume block math `$$`
  if (src.charCodeAt(pos + 1) === 0x24) return false;
  // Previous char must not be an unescaped backslash
  if (pos > 0 && src.charCodeAt(pos - 1) === 0x5c /* \ */) return false;

  const start = pos + 1;
  if (start >= state.posMax) return false;
  // Opening `$` cannot be immediately followed by whitespace
  const firstChar = src.charAt(start);
  if (firstChar === " " || firstChar === "\t" || firstChar === "\n") {
    return false;
  }

  let match = start;
  while ((match = src.indexOf("$", match)) !== -1 && match < state.posMax) {
    // Count preceding backslashes
    let bsCount = 0;
    let k = match - 1;
    while (k >= start && src.charCodeAt(k) === 0x5c) {
      bsCount += 1;
      k -= 1;
    }
    if (bsCount % 2 === 1) {
      match += 1;
      continue;
    }
    // Closing `$` cannot be preceded by whitespace or followed by a digit (currency like `$5 and $10`)
    const prevCh = src.charAt(match - 1);
    const nextCh = src.charAt(match + 1);
    if (
      prevCh === " " ||
      prevCh === "\t" ||
      prevCh === "\n" ||
      (nextCh >= "0" && nextCh <= "9")
    ) {
      return false;
    }
    const expr = src.slice(start, match);
    if (!expr.trim() || expr.includes("\n")) return false;

    if (!silent) {
      const token = state.push("math_inline", "math", 0);
      token.markup = "$";
      token.content = expr;
    }
    state.pos = match + 1;
    return true;
  }

  return false;
}

const mathBlockRule: BlockRule = (state, startLine, endLine, silent) => {
  const startPos = state.bMarks[startLine] + state.tShift[startLine];
  const maxPos = state.eMarks[startLine];
  if (startPos + 2 > maxPos) return false;
  if (state.src.slice(startPos, startPos + 2) !== "$$") return false;

  const firstLineRest = state.src.slice(startPos + 2, maxPos).trim();

  // Single-line block math: `$$ E = mc^2 $$`
  if (firstLineRest.endsWith("$$") && firstLineRest.length >= 2) {
    if (silent) return true;
    const expr = firstLineRest.slice(0, -2).trim();
    const token = state.push("math_block", "math", 0);
    token.block = true;
    token.content = expr;
    token.map = [startLine, startLine + 1];
    token.markup = "$$";
    state.line = startLine + 1;
    return true;
  }

  let nextLine = startLine + 1;
  let foundClosing = false;
  let lastLineContent = "";

  while (nextLine < endLine) {
    const lineStart = state.bMarks[nextLine] + state.tShift[nextLine];
    const lineEnd = state.eMarks[nextLine];
    const trimmed = state.src.slice(lineStart, lineEnd).trim();
    if (trimmed.endsWith("$$")) {
      lastLineContent = trimmed.slice(0, -2).trim();
      foundClosing = true;
      break;
    }
    nextLine += 1;
  }

  if (!foundClosing) return false;
  if (silent) return true;

  const bodyLines: string[] = [];
  if (firstLineRest) bodyLines.push(firstLineRest);
  for (let ln = startLine + 1; ln < nextLine; ln += 1) {
    bodyLines.push(state.src.slice(state.bMarks[ln], state.eMarks[ln]));
  }
  if (lastLineContent) bodyLines.push(lastLineContent);

  const token = state.push("math_block", "math", 0);
  token.block = true;
  token.content = bodyLines.join("\n").trim();
  token.map = [startLine, nextLine + 1];
  token.markup = "$$";
  state.line = nextLine + 1;
  return true;
}

function renderKatexSafe(
  expr: string,
  displayMode: boolean,
  sourceLine?: number,
): string {
  try {
    const rendered = katex.renderToString(expr, {
      displayMode,
      throwOnError: false,
      trust: false,
      strict: "ignore",
      output: "htmlAndMathml",
    });
    if (!displayMode) return rendered;
    const lineAttr = sourceLine ? ` data-source-line="${sourceLine}"` : "";
    return `<div class="fr-math-block"${lineAttr}>${rendered}</div>`;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid LaTeX";
    return `<span class="fr-math-error" title="${escapeHtml(msg)}">${escapeHtml(expr)}</span>`;
  }
}

/**
 * Renders Markdown into strictly sanitized HTML plus structured side-tables for
 * Mermaid diagrams, syntax-highlighted code blocks, clickable task checkboxes, and headings.
 */
export function renderMarkdownPipeline(markdown: string): RenderPipelineResult {
  const nonce =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 12);
  const katexSlots = new Map<string, string>();
  const mermaidBlocks: MermaidBlockSpec[] = [];
  const codeBlocks: CodeBlockSpec[] = [];
  const taskCheckboxes: TaskCheckboxSpec[] = [];
  const headings: HeadingItem[] = [];
  const usedIds = new Set<string>();
  const lineStarts = computeLineStarts(markdown);
  const noncedLineAttr = `data-fr-line-${nonce}`;
  const noncedHeadingIdAttr = `data-fr-hid-${nonce}`;
  const noncedFnProvenanceAttr = `data-fr-fn-${nonce}`;

  const md = createConfiguredMarkdownIt();

  // Stamp nonced provenance on markdown-it-footnote generated tags so raw HTML cannot claim fn IDs
  const origFootnoteOpen = md.renderer.rules.footnote_open;
  if (origFootnoteOpen) {
    md.renderer.rules.footnote_open = (tokens, idx, options, env, self) =>
      origFootnoteOpen(tokens, idx, options, env, self).replace(
        /^<li\b/,
        `<li ${noncedFnProvenanceAttr}="1"`,
      );
  }
  const origFootnoteRef = md.renderer.rules.footnote_ref;
  if (origFootnoteRef) {
    md.renderer.rules.footnote_ref = (tokens, idx, options, env, self) =>
      origFootnoteRef(tokens, idx, options, env, self).replace(
        /<a\b/,
        `<a ${noncedFnProvenanceAttr}="1"`,
      );
  }

  // Run at the END of the core ruler (after text_join & footnote_tail) so tokens match extractHeadings 1:1
  md.core.ruler.push("fr_source_lines_and_tasks", (state) => {
    const tokens = state.tokens;
    reserveFootnoteIds(tokens, usedIds);

    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token) continue;

      if (
        token.map &&
        token.map.length >= 2 &&
        (token.nesting === 1 ||
          token.type === "hr" ||
          token.type === "fence" ||
          token.type === "code_block" ||
          token.type === "math_block")
      ) {
        token.attrSet(noncedLineAttr, String(token.map[0] + 1));
      }

      // Heading slug & TOC capture (shares collision-free usedIds with footnotes)
      if (token.type === "heading_open") {
        const inlineTok = tokens[i + 1];
        const headingText = extractInlineHeadingText(inlineTok);
        const level = Number.parseInt(token.tag.slice(1), 10) || 1;
        const line = token.map ? token.map[0] + 1 : 1;
        const slug = allocateUniqueSlug(headingText, usedIds);
        token.attrSet(noncedHeadingIdAttr, slug);
        if (headingText) {
          headings.push({ level, text: headingText, slug, line });
        }
      }

      // Clickable task checkboxes inside list items (`[ ] ` / `[x] `)
      if (token.type === "list_item_open") {
        const pOpen = tokens[i + 1];
        const inlineTok = tokens[i + 2];
        if (
          pOpen?.type === "paragraph_open" &&
          inlineTok?.type === "inline" &&
          inlineTok.children &&
          inlineTok.children.length > 0
        ) {
          const firstChild = inlineTok.children[0];
          if (firstChild?.type === "text") {
            const m = firstChild.content.match(/^\[([ xX])\](?:\s+|$)/);
            if (m) {
              const pStartLine = pOpen.map?.[0] ?? token.map?.[0] ?? 0;
              const markerOffset = findTaskMarkerOffsetOnLine(
                markdown,
                lineStarts,
                pStartLine,
              );
              if (markerOffset !== null) {
                const checked = m[1] !== " ";
                const line = pStartLine + 1;
                const id = `fr-task-${nonce}-${taskCheckboxes.length}`;
                taskCheckboxes.push({ id, checked, line, markerOffset });
                firstChild.content = firstChild.content.slice(m[0].length);

                const placeholderTok = new state.Token("html_inline", "", 0);
                placeholderTok.content = `<span id="${id}"></span>`;
                inlineTok.children.unshift(placeholderTok);
              }
            }
          }
        }
      }
    }
  });

  md.renderer.rules.math_inline = (tokens, idx) => {
    const expr = tokens[idx]?.content ?? "";
    const id = `fr-katex-${nonce}-${katexSlots.size}`;
    katexSlots.set(id, renderKatexSafe(expr, false));
    return `<span id="${id}"></span>`;
  };

  md.renderer.rules.math_block = (tokens, idx) => {
    const tok = tokens[idx];
    const expr = tok?.content ?? "";
    const line = tok?.map ? tok.map[0] + 1 : 1;
    const id = `fr-katex-${nonce}-${katexSlots.size}`;
    katexSlots.set(id, renderKatexSafe(expr, true, line));
    return `<div id="${id}" ${noncedLineAttr}="${line}"></div>`;
  };

  md.renderer.rules.fence = (tokens, idx) => {
    const tok = tokens[idx];
    const code = tok?.content ?? "";
    const info = (tok?.info ?? "").trim();
    const lang = info.split(/\s+/)[0]?.toLowerCase() ?? "";
    const line = tok?.map ? tok.map[0] + 1 : 1;

    if (lang === "mermaid") {
      const id = `fr-mermaid-${nonce}-${mermaidBlocks.length}`;
      mermaidBlocks.push({ id, source: code.trim(), line });
      return `<div id="${id}" ${noncedLineAttr}="${line}"></div>`;
    }

    let highlightedHtml: string;
    if (lang && hljs.getLanguage(lang)) {
      try {
        highlightedHtml = hljs.highlight(code, {
          language: lang,
          ignoreIllegals: true,
        }).value;
      } catch {
        highlightedHtml = escapeHtml(code);
      }
    } else {
      highlightedHtml = escapeHtml(code);
    }

    const id = `fr-code-${nonce}-${codeBlocks.length}`;
    codeBlocks.push({
      id,
      code,
      lang: lang || "text",
      highlightedHtml,
      line,
    });
    return `<div id="${id}" ${noncedLineAttr}="${line}"></div>`;
  };

  const rawHtml = md.render(markdown);

  // Strict DOMPurify pass on ALL untrusted Markdown & raw HTML
  const cleanHtml = DOMPurify.sanitize(rawHtml, {
    ALLOWED_TAGS: PREVIEW_ALLOWED_TAGS,
    ALLOWED_ATTR: [
      ...PREVIEW_ALLOWED_ATTR,
      noncedLineAttr,
      noncedHeadingIdAttr,
      noncedFnProvenanceAttr,
    ],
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
    FORBID_ATTR: [
      "style",
      "srcset",
      "ping",
      "formaction",
      "xlink:href",
      "data-source-line",
    ],
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });

  const parser = new DOMParser();
  const parsed = parser.parseFromString(cleanHtml, "text/html");

  // 1. Strip untrusted CSS classes (blocks Tailwind/app utility injection from raw HTML)
  for (const el of Array.from(parsed.querySelectorAll("[class]"))) {
    const safeClasses = (el.getAttribute("class") ?? "")
      .split(/\s+/)
      .filter((cls) => ALLOWED_FOOTNOTE_CLASSES.has(cls));
    if (safeClasses.length > 0) {
      el.setAttribute("class", safeClasses.join(" "));
    } else {
      el.removeAttribute("class");
    }
  }

  // 2. Prevent raw HTML from forging heading/footnote/slot IDs (verified via nonced provenance)
  const slotIdPrefix = `fr-`;
  const reservedFootnoteIdRe = /^fn(?:ref)?\d+(?::\d+)?$/;
  for (const el of Array.from(parsed.querySelectorAll("[id]"))) {
    const id = el.getAttribute("id") ?? "";
    const isOwnSlot =
      id.startsWith(`${slotIdPrefix}katex-${nonce}-`) ||
      id.startsWith(`${slotIdPrefix}code-${nonce}-`) ||
      id.startsWith(`${slotIdPrefix}mermaid-${nonce}-`) ||
      id.startsWith(`${slotIdPrefix}task-${nonce}-`);
    if (isOwnSlot) continue;
    const isLegitFootnote =
      reservedFootnoteIdRe.test(id) &&
      el.hasAttribute(noncedFnProvenanceAttr);
    if (isLegitFootnote) continue;
    // Strip any raw HTML id that collides with headings/footnotes or internal slot prefixes
    if (
      usedIds.has(id) ||
      INTERNAL_SLOT_ID_RE.test(id) ||
      reservedFootnoteIdRe.test(id)
    ) {
      el.removeAttribute("id");
    }
  }
  for (const el of Array.from(
    parsed.querySelectorAll(`[${noncedFnProvenanceAttr}]`),
  )) {
    el.removeAttribute(noncedFnProvenanceAttr);
  }

  // 3. Transfer parser-generated heading IDs and source-line markers from nonced attrs
  for (const el of Array.from(
    parsed.querySelectorAll(`[${noncedHeadingIdAttr}]`),
  )) {
    const slug = el.getAttribute(noncedHeadingIdAttr) ?? "";
    el.removeAttribute(noncedHeadingIdAttr);
    if (slug) {
      el.setAttribute("id", slug);
    }
  }

  for (const el of Array.from(parsed.querySelectorAll(`[${noncedLineAttr}]`))) {
    const val = el.getAttribute(noncedLineAttr) ?? "";
    el.removeAttribute(noncedLineAttr);
    if (/^\d+$/.test(val)) {
      el.setAttribute("data-source-line", val);
    }
  }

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
    }
  }

  // Hydrate trusted nonced placeholders AFTER untrusted Markdown is sanitized
  for (const block of mermaidBlocks) {
    const slot = parsed.getElementById(block.id);
    if (!slot) continue;
    slot.className = "fr-mermaid-block";
  }

  for (const [id, katexHtml] of katexSlots.entries()) {
    const slot = parsed.getElementById(id);
    if (!slot) continue;
    const temp = parsed.createElement("div");
    temp.innerHTML = katexHtml;
    const replacement = temp.firstElementChild;
    if (replacement) {
      slot.replaceWith(replacement);
    }
  }

  for (const block of codeBlocks) {
    const slot = parsed.getElementById(block.id);
    if (!slot) continue;
    const wrapper = parsed.createElement("div");
    wrapper.className = "fr-code-block";
    wrapper.setAttribute("data-source-line", String(block.line));

    const header = parsed.createElement("div");
    header.className = "fr-code-header";

    const langSpan = parsed.createElement("span");
    langSpan.className = "fr-code-lang";
    langSpan.textContent = block.lang;

    const copyBtn = parsed.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "fr-code-copy";
    copyBtn.setAttribute("data-copy-block-id", block.id);
    copyBtn.textContent = "Copy";

    header.append(langSpan, copyBtn);

    const pre = parsed.createElement("pre");
    const codeEl = parsed.createElement("code");
    const safeLang = block.lang.replace(/[^a-z0-9_-]/gi, "") || "text";
    codeEl.className = `hljs language-${safeLang}`;
    codeEl.innerHTML = block.highlightedHtml;
    pre.append(codeEl);

    wrapper.append(header, pre);
    slot.replaceWith(wrapper);
  }

  for (const task of taskCheckboxes) {
    const slot = parsed.getElementById(task.id);
    if (!slot) continue;
    const li = slot.closest("li");
    li?.classList.add("fr-task-item");
    const input = parsed.createElement("input");
    input.type = "checkbox";
    input.className = "fr-task-checkbox";
    input.setAttribute("data-task-line", String(task.line));
    input.setAttribute("data-task-offset", String(task.markerOffset));
    input.setAttribute("data-task-nonce", nonce);
    input.setAttribute(
      "aria-label",
      `Toggle task on line ${task.line}`,
    );
    if (task.checked) {
      input.setAttribute("checked", "");
    }
    slot.replaceWith(input);
  }

  return {
    nonce,
    html: parsed.body.innerHTML,
    mermaidBlocks,
    codeBlocks,
    taskCheckboxes,
    headings,
  };
}

// ---------------------------------------------------------------------------
// Outline Numbering Engine (Entropy-inspired Numeric / Mixed / Roman)
// ---------------------------------------------------------------------------

const ROMAN_VALUES: ReadonlyArray<[number, string]> = [
  [1000, "M"],
  [900, "CM"],
  [500, "D"],
  [400, "CD"],
  [100, "C"],
  [90, "XC"],
  [50, "L"],
  [40, "XL"],
  [10, "X"],
  [9, "IX"],
  [5, "V"],
  [4, "IV"],
  [1, "I"],
];

export function toRoman(num: number): string {
  if (num < 1 || num > 3999) return String(num);
  let rem = num;
  let out = "";
  for (const [val, sym] of ROMAN_VALUES) {
    while (rem >= val) {
      out += sym;
      rem -= val;
    }
  }
  return out;
}

export function fromRoman(raw: string): number | null {
  const s = raw.toUpperCase();
  if (!/^[IVXLCDM]+$/.test(s)) return null;
  const vals: Record<string, number> = {
    I: 1,
    V: 5,
    X: 10,
    L: 50,
    C: 100,
    D: 500,
    M: 1000,
  };
  let total = 0;
  for (let i = 0; i < s.length; i += 1) {
    const cur = vals[s[i] ?? ""] ?? 0;
    const next = vals[s[i + 1] ?? ""] ?? 0;
    if (cur < next) total -= cur;
    else total += cur;
  }
  return total > 0 && toRoman(total) === s ? total : null;
}

interface ParsedOutlineLine {
  indent: string;
  marker: string;
  rest: string;
  kind: "numeric" | "alphaLower" | "alphaUpper" | "roman";
}

function indentDepth(indent: string): number {
  return Math.floor(indent.replace(/\t/g, "  ").length / 2);
}

function parseOutlineLine(
  lineText: string,
  mode: OutlineMode,
): ParsedOutlineLine | null {
  if (mode === "off") return null;

  if (mode === "numeric") {
    const m = lineText.match(/^(\s*)(\d+(?:\.\d+)*)\.\s+(.*)$/);
    if (!m) return null;
    return {
      indent: m[1] ?? "",
      marker: m[2] ?? "1",
      rest: m[3] ?? "",
      kind: "numeric",
    };
  }

  const indentMatch = lineText.match(/^(\s*)/);
  const depth = indentDepth(indentMatch?.[1] ?? "");

  if (mode === "mixed") {
    const levelKind = depth % 3;
    const numMatch = lineText.match(/^(\s*)(\d+)\.\s+(.*)$/);
    const alphaMatch = lineText.match(/^(\s*)([a-z])\.\s+(.*)$/);
    const romanMatch = lineText.match(/^(\s*)([IVXLCDM]+)\.\s+(.*)$/);
    const validRoman = romanMatch && fromRoman(romanMatch[2] ?? "") !== null;

    if (levelKind === 0 && numMatch) {
      return {
        indent: numMatch[1] ?? "",
        marker: numMatch[2] ?? "1",
        rest: numMatch[3] ?? "",
        kind: "numeric",
      };
    }
    if (levelKind === 1 && alphaMatch) {
      return {
        indent: alphaMatch[1] ?? "",
        marker: alphaMatch[2] ?? "a",
        rest: alphaMatch[3] ?? "",
        kind: "alphaLower",
      };
    }
    if (levelKind === 2 && validRoman) {
      return {
        indent: romanMatch[1] ?? "",
        marker: romanMatch[2] ?? "I",
        rest: romanMatch[3] ?? "",
        kind: "roman",
      };
    }
    // Unambiguous fallbacks when user typed an explicit marker at another depth
    if (numMatch) {
      return {
        indent: numMatch[1] ?? "",
        marker: numMatch[2] ?? "1",
        rest: numMatch[3] ?? "",
        kind: "numeric",
      };
    }
    if (alphaMatch) {
      return {
        indent: alphaMatch[1] ?? "",
        marker: alphaMatch[2] ?? "a",
        rest: alphaMatch[3] ?? "",
        kind: "alphaLower",
      };
    }
    if (validRoman) {
      return {
        indent: romanMatch[1] ?? "",
        marker: romanMatch[2] ?? "I",
        rest: romanMatch[3] ?? "",
        kind: "roman",
      };
    }
    return null;
  }

  // Roman mode: level 0 -> I. (roman), level 1 -> A. (alphaUpper), level 2 -> 1. (numeric)
  const levelKind = depth % 3;
  const romanMatch = lineText.match(/^(\s*)([IVXLCDM]+)\.\s+(.*)$/);
  const validRoman = romanMatch && fromRoman(romanMatch[2] ?? "") !== null;
  const upperMatch = lineText.match(/^(\s*)([A-Z])\.\s+(.*)$/);
  const numMatch = lineText.match(/^(\s*)(\d+)\.\s+(.*)$/);

  if (levelKind === 1 && upperMatch) {
    return {
      indent: upperMatch[1] ?? "",
      marker: upperMatch[2] ?? "A",
      rest: upperMatch[3] ?? "",
      kind: "alphaUpper",
    };
  }
  if (levelKind === 0 && validRoman) {
    return {
      indent: romanMatch[1] ?? "",
      marker: romanMatch[2] ?? "I",
      rest: romanMatch[3] ?? "",
      kind: "roman",
    };
  }
  if (levelKind === 2 && numMatch) {
    return {
      indent: numMatch[1] ?? "",
      marker: numMatch[2] ?? "1",
      rest: numMatch[3] ?? "",
      kind: "numeric",
    };
  }
  if (numMatch) {
    return {
      indent: numMatch[1] ?? "",
      marker: numMatch[2] ?? "1",
      rest: numMatch[3] ?? "",
      kind: "numeric",
    };
  }
  if (validRoman) {
    return {
      indent: romanMatch[1] ?? "",
      marker: romanMatch[2] ?? "I",
      rest: romanMatch[3] ?? "",
      kind: "roman",
    };
  }
  if (upperMatch) {
    return {
      indent: upperMatch[1] ?? "",
      marker: upperMatch[2] ?? "A",
      rest: upperMatch[3] ?? "",
      kind: "alphaUpper",
    };
  }
  return null;
}

function incrementOutlineMarker(parsed: ParsedOutlineLine): string {
  if (parsed.kind === "numeric") {
    const parts = parsed.marker.split(".");
    const last = Number.parseInt(parts[parts.length - 1] ?? "0", 10);
    parts[parts.length - 1] = String(Number.isFinite(last) ? last + 1 : 1);
    return `${parts.join(".")}. `;
  }
  if (parsed.kind === "alphaLower") {
    const code = parsed.marker.charCodeAt(0);
    const nextChar =
      code >= 97 && code < 122 ? String.fromCharCode(code + 1) : "a";
    return `${nextChar}. `;
  }
  if (parsed.kind === "alphaUpper") {
    const code = parsed.marker.charCodeAt(0);
    const nextChar =
      code >= 65 && code < 90 ? String.fromCharCode(code + 1) : "A";
    return `${nextChar}. `;
  }
  const n = fromRoman(parsed.marker) ?? 1;
  return `${toRoman(n + 1)}. `;
}

export function computeOutlineEnter(
  lineText: string,
  cursorColInLine: number,
  mode: OutlineMode,
): OutlineEditResult | null {
  const parsed = parseOutlineLine(lineText, mode);
  if (!parsed) return null;

  const prefixLen = parsed.indent.length + parsed.marker.length + 2;
  if (cursorColInLine < prefixLen) return null;

  // Empty item: exit outline numbering by clearing the prefix
  if (parsed.rest.trim().length === 0) {
    return {
      fromOffset: 0,
      toOffset: lineText.length,
      insert: "",
      cursorOffset: 0,
    };
  }

  const nextPrefix = `${parsed.indent}${incrementOutlineMarker(parsed)}`;
  return {
    fromOffset: cursorColInLine,
    toOffset: cursorColInLine,
    insert: `\n${nextPrefix}`,
    cursorOffset: cursorColInLine + 1 + nextPrefix.length,
  };
}

export function computeOutlineTab(
  lineText: string,
  mode: OutlineMode,
  outdent: boolean,
): OutlineEditResult | null {
  const parsed = parseOutlineLine(lineText, mode);
  if (!parsed) return null;

  const prefixLen = parsed.indent.length + parsed.marker.length + 2;

  if (mode === "numeric") {
    if (!outdent) {
      const nextPrefix = `${parsed.indent}  ${parsed.marker}.1. `;
      return {
        fromOffset: 0,
        toOffset: prefixLen,
        insert: nextPrefix,
        cursorOffset: nextPrefix.length,
      };
    }
    const parts = parsed.marker.split(".");
    if (parts.length <= 1) return null;
    parts.pop();
    const nextIndent = parsed.indent.startsWith("  ")
      ? parsed.indent.slice(2)
      : parsed.indent.startsWith("\t")
        ? parsed.indent.slice(1)
        : "";
    const nextPrefix = `${nextIndent}${parts.join(".")}. `;
    return {
      fromOffset: 0,
      toOffset: prefixLen,
      insert: nextPrefix,
      cursorOffset: nextPrefix.length,
    };
  }

  if (mode === "mixed") {
    if (!outdent) {
      const nextMarker =
        parsed.kind === "numeric"
          ? "a. "
          : parsed.kind === "alphaLower"
            ? "I. "
            : "1. ";
      const nextPrefix = `${parsed.indent}  ${nextMarker}`;
      return {
        fromOffset: 0,
        toOffset: prefixLen,
        insert: nextPrefix,
        cursorOffset: nextPrefix.length,
      };
    }
    if (parsed.indent.length === 0) return null;
    const nextIndent = parsed.indent.startsWith("  ")
      ? parsed.indent.slice(2)
      : parsed.indent.startsWith("\t")
        ? parsed.indent.slice(1)
        : "";
    const nextMarker =
      parsed.kind === "roman"
        ? "a. "
        : parsed.kind === "alphaLower"
          ? "1. "
          : "I. ";
    const nextPrefix = `${nextIndent}${nextMarker}`;
    return {
      fromOffset: 0,
      toOffset: prefixLen,
      insert: nextPrefix,
      cursorOffset: nextPrefix.length,
    };
  }

  // Roman mode: I. -> A. -> 1.
  if (!outdent) {
    const nextMarker =
      parsed.kind === "roman"
        ? "A. "
        : parsed.kind === "alphaUpper"
          ? "1. "
          : "I. ";
    const nextPrefix = `${parsed.indent}  ${nextMarker}`;
    return {
      fromOffset: 0,
      toOffset: prefixLen,
      insert: nextPrefix,
      cursorOffset: nextPrefix.length,
    };
  }
  if (parsed.indent.length === 0) return null;
  const nextIndent = parsed.indent.startsWith("  ")
    ? parsed.indent.slice(2)
    : parsed.indent.startsWith("\t")
      ? parsed.indent.slice(1)
      : "";
  const nextMarker =
    parsed.kind === "numeric"
      ? "A. "
      : parsed.kind === "alphaUpper"
        ? "I. "
        : "1. ";
  const nextPrefix = `${nextIndent}${nextMarker}`;
  return {
    fromOffset: 0,
    toOffset: prefixLen,
    insert: nextPrefix,
    cursorOffset: nextPrefix.length,
  };
}

export function computeOutlineBackspace(
  lineText: string,
  cursorColInLine: number,
  mode: OutlineMode,
): OutlineEditResult | null {
  const parsed = parseOutlineLine(lineText, mode);
  if (!parsed) return null;
  const prefixLen = parsed.indent.length + parsed.marker.length + 2;
  if (parsed.rest.length === 0 && cursorColInLine === prefixLen) {
    return {
      fromOffset: 0,
      toOffset: prefixLen,
      insert: "",
      cursorOffset: 0,
    };
  }
  return null;
}
