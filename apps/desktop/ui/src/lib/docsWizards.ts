import { isSafeHref, isSafeRelativeRef, isStrictHttpUrl } from "./markdownHelpers";
import { extractFootnotes } from "./markdownPipeline";

export type TableAlign = "left" | "center" | "right";

export type FlowchartDirection = "TD" | "LR" | "BT" | "RL";
export type FlowchartShape =
  | "rect"
  | "rounded"
  | "diamond"
  | "stadium"
  | "cylinder";
export type FlowchartEdgeStyle = "solid" | "dashed" | "thick";

export interface FlowchartNodeDraft {
  id: string;
  label: string;
  shape: FlowchartShape;
}

export interface FlowchartEdgeDraft {
  from: string;
  to: string;
  label: string;
  style: FlowchartEdgeStyle;
}

export type GanttTaskStatus = "" | "active" | "done" | "crit";

export interface GanttTaskDraft {
  id: string;
  label: string;
  status: GanttTaskStatus;
  startOrAfter: string;
  duration: string;
}

export interface GanttSectionDraft {
  name: string;
  tasks: GanttTaskDraft[];
}

export interface FootnoteCitationDraft {
  author: string;
  title: string;
  year: string;
  url: string;
  note: string;
}

function escapeTableCell(raw: string): string {
  return raw
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

export function buildMarkdownTable(
  headers: string[],
  rows: string[][],
  alignments: TableAlign[],
): string {
  const colCount = Math.max(1, headers.length);
  const cleanHeaders = Array.from({ length: colCount }, (_, i) =>
    escapeTableCell(headers[i] ?? "") || `Column ${i + 1}`,
  );
  const alignRow = Array.from({ length: colCount }, (_, i) => {
    const align = alignments[i] ?? "left";
    if (align === "center") return ":---:";
    if (align === "right") return "---:";
    return "---";
  });
  const bodyRows = rows.map((row) =>
    Array.from({ length: colCount }, (_, i) => escapeTableCell(row[i] ?? "")),
  );

  const lines = [
    `| ${cleanHeaders.join(" | ")} |`,
    `| ${alignRow.join(" | ")} |`,
    ...bodyRows.map((cells) => `| ${cells.join(" | ")} |`),
  ];
  return `\n${lines.join("\n")}\n`;
}

export function buildFormulaSnippet(
  rawLatex: string,
  displayMode: "inline" | "block",
): string {
  const trimmed = rawLatex.trim();
  if (!trimmed) return "";
  if (displayMode === "inline") {
    const singleLine = trimmed.replace(/\r?\n+/g, " ").trim();
    return `$${singleLine}$`;
  }
  return `\n$$\n${trimmed}\n$$\n`;
}

function sanitizeMermaidId(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_]/g, "_");
  if (!cleaned) return fallback;
  return /^[A-Za-z]/.test(cleaned) ? cleaned : `N_${cleaned}`;
}

function sanitizeMermaidText(raw: string): string {
  return raw
    .replace(/\r?\n/g, " ")
    .replace(/["<>`]/g, "")
    .replace(/%%\{/g, "")
    .replace(/@\{/g, "")
    .replace(/url\s*\(/gi, "")
    .trim();
}

export function buildFlowchartMermaidSource(
  direction: FlowchartDirection,
  nodes: FlowchartNodeDraft[],
  edges: FlowchartEdgeDraft[],
): string {
  const lines: string[] = [`flowchart ${direction}`];
  const idMap = new Map<string, string>();
  const usedIds = new Set<string>();

  nodes.forEach((node, idx) => {
    const baseId = sanitizeMermaidId(node.id, `N${idx + 1}`);
    let safeId = baseId;
    let suffix = 2;
    while (usedIds.has(safeId)) {
      safeId = `${baseId}_${suffix}`;
      suffix += 1;
    }
    usedIds.add(safeId);
    idMap.set(node.id, safeId);
    const label = sanitizeMermaidText(node.label) || safeId;
    let decl: string;
    switch (node.shape) {
      case "rounded":
        decl = `${safeId}("${label}")`;
        break;
      case "diamond":
        decl = `${safeId}{"${label}"}`;
        break;
      case "stadium":
        decl = `${safeId}(["${label}"])`;
        break;
      case "cylinder":
        decl = `${safeId}[("${label}")]`;
        break;
      default:
        decl = `${safeId}["${label}"]`;
        break;
    }
    lines.push(`  ${decl}`);
  });

  for (const edge of edges) {
    const fromId = idMap.get(edge.from);
    const toId = idMap.get(edge.to);
    if (!fromId || !toId) continue;
    const lbl = sanitizeMermaidText(edge.label).replace(/\|/g, "/");
    if (edge.style === "dashed") {
      lines.push(lbl ? `  ${fromId} -. "${lbl}" .-> ${toId}` : `  ${fromId} -.-> ${toId}`);
    } else if (edge.style === "thick") {
      lines.push(lbl ? `  ${fromId} == "${lbl}" ==> ${toId}` : `  ${fromId} ==> ${toId}`);
    } else {
      lines.push(lbl ? `  ${fromId} -- "${lbl}" --> ${toId}` : `  ${fromId} --> ${toId}`);
    }
  }

  return lines.join("\n");
}

export function buildFlowchartMarkdown(
  direction: FlowchartDirection,
  nodes: FlowchartNodeDraft[],
  edges: FlowchartEdgeDraft[],
): string {
  return `\n\`\`\`mermaid\n${buildFlowchartMermaidSource(direction, nodes, edges)}\n\`\`\`\n`;
}

export function buildGanttMermaidSource(
  title: string,
  dateFormat: string,
  sections: GanttSectionDraft[],
): string {
  const safeTitle = sanitizeMermaidText(title).replace(/:/g, " -") || "Project Schedule";
  const safeFormat = dateFormat.trim().replace(/[^A-Za-z0-9\-/ :]/g, "") || "YYYY-MM-DD";
  const lines: string[] = [
    "gantt",
    `  title ${safeTitle}`,
    `  dateFormat ${safeFormat}`,
  ];

  // First pass: assign sanitized, globally unique task IDs and build raw & normalized lookup maps.
  const usedIds = new Set<string>();
  const rawToSafeId = new Map<string, string>();
  const normalizedToSafeId = new Map<string, string>();
  const resolvedTaskIds: string[][] = sections.map((section, sIdx) =>
    section.tasks.map((task, tIdx) => {
      const baseId = sanitizeMermaidId(task.id, `t${sIdx + 1}_${tIdx + 1}`);
      let uniqueId = baseId;
      let suffix = 2;
      while (usedIds.has(uniqueId)) {
        uniqueId = `${baseId}_${suffix}`;
        suffix += 1;
      }
      usedIds.add(uniqueId);
      const trimmedRaw = task.id.trim();
      if (trimmedRaw && !rawToSafeId.has(trimmedRaw)) {
        rawToSafeId.set(trimmedRaw, uniqueId);
      }
      if (!normalizedToSafeId.has(baseId)) {
        normalizedToSafeId.set(baseId, uniqueId);
      }
      return uniqueId;
    }),
  );

  // Second pass: emit sections/tasks and remap `after <id...>` dependencies through the same ID map.
  sections.forEach((section, sIdx) => {
    const secName = sanitizeMermaidText(section.name).replace(/:/g, " -") || `Phase ${sIdx + 1}`;
    lines.push(`  section ${secName}`);
    section.tasks.forEach((task, tIdx) => {
      const label = sanitizeMermaidText(task.label).replace(/:/g, " -") || `Task ${tIdx + 1}`;
      const id = resolvedTaskIds[sIdx]?.[tIdx] ?? `t${sIdx + 1}_${tIdx + 1}`;
      const parts: string[] = [];
      if (task.status) parts.push(task.status);
      parts.push(id);
      const trimmedStart = sanitizeMermaidText(task.startOrAfter).trim();
      let start: string;
      const afterMatch = trimmedStart.match(/^after\s+(.+)$/i);
      if (afterMatch) {
        // Consult exact raw-ID map BEFORE splitting separator commas so IDs like `cad:freeze`
        // map to `cad_freeze`, while comma-separated lists like `after cad, fea` become `after cad fea`.
        const depTokens: string[] = [];
        for (const rawTok of afterMatch[1].split(/\s+/)) {
          const tok = rawTok.trim();
          if (!tok) continue;
          const direct = rawToSafeId.get(tok);
          if (direct) {
            depTokens.push(direct);
            continue;
          }
          const parts = tok.includes(",") ? tok.split(",") : [tok];
          for (const rawPart of parts) {
            const part = rawPart.trim();
            if (!part) continue;
            const partDirect = rawToSafeId.get(part);
            if (partDirect) {
              depTokens.push(partDirect);
            } else {
              const normalized = sanitizeMermaidId(part, part);
              depTokens.push(normalizedToSafeId.get(normalized) ?? normalized);
            }
          }
        }
        start =
          depTokens.length > 0 ? `after ${depTokens.join(" ")}` : "2026-01-01";
      } else {
        start = trimmedStart.replace(/[:,]/g, "").trim() || "2026-01-01";
      }
      const dur = sanitizeMermaidText(task.duration).replace(/[:,]/g, "").trim() || "5d";
      parts.push(start, dur);
      lines.push(`    ${label} :${parts.join(", ")}`);
    });
  });

  return lines.join("\n");
}

export function buildGanttMarkdown(
  title: string,
  dateFormat: string,
  sections: GanttSectionDraft[],
): string {
  return `\n\`\`\`mermaid\n${buildGanttMermaidSource(title, dateFormat, sections)}\n\`\`\`\n`;
}

export function computeNextFootnoteNumber(markdown: string): string {
  const existing = extractFootnotes(markdown);
  const used = new Set(existing.map((f) => f.id));
  let n = 1;
  while (used.has(String(n))) {
    n += 1;
  }
  return String(n);
}

export function formatFootnoteCitation(draft: FootnoteCitationDraft): string {
  const parts: string[] = [];
  const author = draft.author.trim();
  const year = draft.year.trim();
  const title = draft.title.trim();
  const url = draft.url.trim();
  const note = draft.note.trim();

  if (author && year) {
    parts.push(`${author} (${year}).`);
  } else if (author) {
    parts.push(`${author}.`);
  } else if (year) {
    parts.push(`(${year}).`);
  }
  if (title) {
    parts.push(`*${title.replace(/\*/g, "\\*")}*.`);
  }
  if (url && isSafeHref(url)) {
    const safeDest = formatMarkdownDestination(url);
    if (isStrictHttpUrl(url) || /^mailto:/i.test(url)) {
      parts.push(`<${safeDest}>`);
    } else {
      parts.push(`[${escapeMarkdownBracketText(url)}](${safeDest})`);
    }
  }
  if (note) {
    parts.push(note.replace(/\r?\n+/g, " "));
  }
  return parts.join(" ").trim();
}

export function appendFootnoteDefinition(
  markdown: string,
  id: string,
  text: string,
): string {
  const cleanId = id.trim().replace(/[\s\]]+/g, "") || "1";
  const cleanText = text.replace(/\r?\n+/g, " ").trim();
  const defLine = `[^${cleanId}]: ${cleanText}`;
  const trimmedEnd = markdown.replace(/\s+$/, "");
  if (!trimmedEnd) return `${defLine}\n`;
  return `${trimmedEnd}\n\n${defLine}\n`;
}

function escapeMarkdownBracketText(raw: string): string {
  return raw
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/\r?\n+/g, " ")
    .trim();
}

export function formatMarkdownDestination(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed
    .replace(/\s/g, (ch) => encodeURIComponent(ch))
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E");
}

export function buildMarkdownImage(alt: string, rawSrc: string): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  if (!isStrictHttpUrl(trimmed) && !isSafeRelativeRef(trimmed)) {
    return null;
  }
  const safeAlt = escapeMarkdownBracketText(alt);
  const safeDest = formatMarkdownDestination(trimmed);
  return `![${safeAlt}](${safeDest})`;
}

export function buildMarkdownLink(label: string, rawHref: string): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed || !isSafeHref(trimmed)) {
    return null;
  }
  const safeLabel =
    escapeMarkdownBracketText(label) || escapeMarkdownBracketText(trimmed);
  const safeDest = formatMarkdownDestination(trimmed);
  return `[${safeLabel}](${safeDest})`;
}

export const LATEX_SYMBOL_GROUPS: ReadonlyArray<{
  label: string;
  symbols: ReadonlyArray<{ display: string; latex: string; title: string }>;
}> = [
  {
    label: "Greek",
    symbols: [
      { display: "α", latex: "\\alpha", title: "Alpha" },
      { display: "β", latex: "\\beta", title: "Beta" },
      { display: "γ", latex: "\\gamma", title: "Gamma" },
      { display: "Δ", latex: "\\Delta", title: "Delta" },
      { display: "θ", latex: "\\theta", title: "Theta" },
      { display: "λ", latex: "\\lambda", title: "Lambda" },
      { display: "μ", latex: "\\mu", title: "Mu" },
      { display: "π", latex: "\\pi", title: "Pi" },
      { display: "ρ", latex: "\\rho", title: "Rho" },
      { display: "σ", latex: "\\sigma", title: "Sigma" },
      { display: "ω", latex: "\\omega", title: "Omega" },
      { display: "η", latex: "\\eta", title: "Eta" },
    ],
  },
  {
    label: "Operators",
    symbols: [
      { display: "a/b", latex: "\\frac{a}{b}", title: "Fraction" },
      { display: "√x", latex: "\\sqrt{x}", title: "Square root" },
      { display: "x²", latex: "x^{2}", title: "Superscript" },
      { display: "xᵢ", latex: "x_{i}", title: "Subscript" },
      { display: "±", latex: "\\pm", title: "Plus-minus" },
      { display: "·", latex: "\\cdot", title: "Dot product" },
      { display: "×", latex: "\\times", title: "Cross product" },
      { display: "≤", latex: "\\le", title: "Less or equal" },
      { display: "≥", latex: "\\ge", title: "Greater or equal" },
      { display: "≈", latex: "\\approx", title: "Approximately" },
      { display: "≠", latex: "\\neq", title: "Not equal" },
      { display: "→", latex: "\\rightarrow", title: "Arrow" },
    ],
  },
  {
    label: "Calculus & Vectors",
    symbols: [
      { display: "∑", latex: "\\sum_{i=1}^{n}", title: "Summation" },
      { display: "∫", latex: "\\int_{a}^{b}", title: "Definite integral" },
      { display: "∂", latex: "\\frac{\\partial f}{\\partial x}", title: "Partial derivative" },
      { display: "∇", latex: "\\nabla", title: "Nabla / Gradient" },
      { display: "∞", latex: "\\infty", title: "Infinity" },
      { display: "v⃗", latex: "\\vec{v}", title: "Vector" },
      { display: "[M]", latex: "\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}", title: "2x2 Matrix" },
    ],
  },
];
