import DOMPurify from "dompurify";
import hljs from "highlight.js";
import katex from "katex";
import MarkdownIt from "markdown-it";
import markdownItFootnote from "markdown-it-footnote";
import { isSafeHref, isSafeRelativeRef, isStrictHttpUrl } from "./markdownHelpers";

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
}

export interface RenderPipelineResult {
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
  "data-source-line",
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

function makeUniqueSlug(rawText: string, counts: Map<string, number>): string {
  const base = slugifyHeading(rawText);
  const seen = counts.get(base) ?? 0;
  counts.set(base, seen + 1);
  return seen === 0 ? base : `${base}-${seen}`;
}

/**
 * Extracts Markdown headings (skipping fenced code blocks) with 1-based line numbers
 * and deduplicated slugs matching the rendered preview IDs.
 */
export function extractHeadings(markdown: string): HeadingItem[] {
  const lines = markdown.split(/\r?\n/);
  const headings: HeadingItem[] = [];
  const slugCounts = new Map<string, number>();
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      if (!fenceChar) {
        fenceChar = marker[0] ?? "`";
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;

    const headingMatch = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!headingMatch) continue;
    const hashes = headingMatch[1] ?? "#";
    const text = (headingMatch[2] ?? "").trim();
    if (!text) continue;
    headings.push({
      level: hashes.length,
      text,
      slug: makeUniqueSlug(text, slugCounts),
      line: i + 1,
    });
  }

  return headings;
}

/**
 * Extracts GFM footnote definitions (`[^label]: content`), skipping fenced code blocks.
 */
export function extractFootnotes(markdown: string): FootnoteItem[] {
  const lines = markdown.split(/\r?\n/);
  const footnotes: FootnoteItem[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      if (!fenceChar) {
        fenceChar = marker[0] ?? "`";
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;

    const fnMatch = line.match(/^\s{0,3}\[\^([^\]]+)\]:\s*(.*)$/);
    if (!fnMatch) continue;
    const id = (fnMatch[1] ?? "").trim();
    if (!id) continue;
    footnotes.push({
      id,
      text: (fnMatch[2] ?? "").trim(),
      line: i + 1,
    });
  }

  return footnotes;
}

export function computeDocStats(markdown: string): DocStats {
  const lines = markdown.length === 0 ? 0 : markdown.split(/\r?\n/).length;
  const trimmed = markdown.trim();
  const words = trimmed ? trimmed.split(/\s+/).length : 0;
  const chars = markdown.length;
  const readingMinutes = words === 0 ? 0 : Math.max(1, Math.ceil(words / 200));
  return { lines, words, chars, readingMinutes };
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
  const lineParts = markdown.split(/(\r?\n)/);
  const targetIdx = (oneBasedLine - 1) * 2;
  if (targetIdx < 0 || targetIdx >= lineParts.length) return markdown;

  const line = lineParts[targetIdx] ?? "";
  const updated = line.replace(
    /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])/,
    (_m, pre: string, state: string, post: string) =>
      `${pre}${state === " " ? "x" : " "}${post}`,
  );
  if (updated === line) return markdown;

  lineParts[targetIdx] = updated;
  return lineParts.join("");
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
  const slugCounts = new Map<string, number>();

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

  // Annotate block tokens with 1-based data-source-line and detect task list checkboxes
  md.core.ruler.after("inline", "fr_source_lines_and_tasks", (state) => {
    const tokens = state.tokens;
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
        token.attrSet("data-source-line", String(token.map[0] + 1));
      }

      // Heading slug & TOC capture
      if (token.type === "heading_open") {
        const inlineTok = tokens[i + 1];
        const headingText = inlineTok?.content?.trim() ?? "";
        const level = Number.parseInt(token.tag.slice(1), 10) || 1;
        const line = token.map ? token.map[0] + 1 : 1;
        const slug = makeUniqueSlug(headingText, slugCounts);
        token.attrSet("id", slug);
        if (headingText) {
          headings.push({ level, text: headingText, slug, line });
        }
      }

      // Clickable task checkboxes inside list items (`[ ] ` / `[x] `)
      if (token.type === "list_item_open") {
        // Find the first inline token inside this list item's first paragraph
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
            const m = firstChild.content.match(/^\[([ xX])\]\s+/);
            if (m) {
              const checked = m[1] !== " ";
              const line = token.map ? token.map[0] + 1 : 1;
              const id = `fr-task-${nonce}-${taskCheckboxes.length}`;
              taskCheckboxes.push({ id, checked, line });
              firstChild.content = firstChild.content.slice(m[0].length);
              token.attrJoin("class", "fr-task-item");

              const placeholderTok = new state.Token("html_inline", "", 0);
              placeholderTok.content = `<span id="${id}"></span>`;
              inlineTok.children.unshift(placeholderTok);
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
    return `<div id="${id}" data-source-line="${line}"></div>`;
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
      return `<div id="${id}" class="fr-mermaid-block" data-source-line="${line}"></div>`;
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
    return `<div id="${id}" data-source-line="${line}"></div>`;
  };

  const rawHtml = md.render(markdown);

  // Strict DOMPurify pass on ALL untrusted Markdown & raw HTML
  const cleanHtml = DOMPurify.sanitize(rawHtml, {
    ALLOWED_TAGS: PREVIEW_ALLOWED_TAGS,
    ALLOWED_ATTR: PREVIEW_ALLOWED_ATTR,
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

  const parser = new DOMParser();
  const parsed = parser.parseFromString(cleanHtml, "text/html");

  // Enforce strict URL allowlist and numeric data-source-line on all untrusted elements
  for (const el of Array.from(parsed.querySelectorAll("[data-source-line]"))) {
    const val = el.getAttribute("data-source-line") ?? "";
    if (!/^\d+$/.test(val)) {
      el.removeAttribute("data-source-line");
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
    const input = parsed.createElement("input");
    input.type = "checkbox";
    input.className = "fr-task-checkbox";
    input.setAttribute("data-task-line", String(task.line));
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

  if (mode === "mixed") {
    const numMatch = lineText.match(/^(\s*)(\d+)\.\s+(.*)$/);
    if (numMatch) {
      return {
        indent: numMatch[1] ?? "",
        marker: numMatch[2] ?? "1",
        rest: numMatch[3] ?? "",
        kind: "numeric",
      };
    }
    const alphaMatch = lineText.match(/^(\s*)([a-z])\.\s+(.*)$/);
    if (alphaMatch) {
      return {
        indent: alphaMatch[1] ?? "",
        marker: alphaMatch[2] ?? "a",
        rest: alphaMatch[3] ?? "",
        kind: "alphaLower",
      };
    }
    const romanMatch = lineText.match(/^(\s*)([IVXLCDM]+)\.\s+(.*)$/);
    if (romanMatch && fromRoman(romanMatch[2] ?? "") !== null) {
      return {
        indent: romanMatch[1] ?? "",
        marker: romanMatch[2] ?? "I",
        rest: romanMatch[3] ?? "",
        kind: "roman",
      };
    }
    return null;
  }

  // Roman mode: I. -> A. -> 1.
  const romanMatch = lineText.match(/^(\s*)([IVXLCDM]+)\.\s+(.*)$/);
  if (romanMatch && fromRoman(romanMatch[2] ?? "") !== null) {
    return {
      indent: romanMatch[1] ?? "",
      marker: romanMatch[2] ?? "I",
      rest: romanMatch[3] ?? "",
      kind: "roman",
    };
  }
  const upperMatch = lineText.match(/^(\s*)([A-Z])\.\s+(.*)$/);
  if (upperMatch) {
    return {
      indent: upperMatch[1] ?? "",
      marker: upperMatch[2] ?? "A",
      rest: upperMatch[3] ?? "",
      kind: "alphaUpper",
    };
  }
  const numMatch = lineText.match(/^(\s*)(\d+)\.\s+(.*)$/);
  if (numMatch) {
    return {
      indent: numMatch[1] ?? "",
      marker: numMatch[2] ?? "1",
      rest: numMatch[3] ?? "",
      kind: "numeric",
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
