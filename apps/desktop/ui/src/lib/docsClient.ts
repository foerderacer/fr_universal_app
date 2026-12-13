import { isTauri } from "@tauri-apps/api/core";
import {
  commands,
  type CloudPath,
  type DocsSessionState_Deserialize,
  type DocsSessionState_Serialize,
  type DocTemplateItem_Serialize,
  type ExportTocItem,
  type FormulaEntry,
  type ImportFormulasResult,
  type NotebookNode_Serialize,
  type UpsertFormulaRequest_Deserialize,
  type WorkspaceOverview_Serialize,
} from "../bindings/tauri";
import { PREVIEW_FILES_BY_DIR } from "./previewFixtures";
import { loadWorkspaceOverview } from "./workspaceClient";

const BROWSER_DOCS_SESSION_KEY = "fr.docs.previewSession.v1";
const BROWSER_FORMULAS_KEY = "fr.docs.previewFormulas.v1";

const PREVIEW_DEFAULT_FORMULAS: FormulaEntry[] = [
  {
    id: "builtin-fluid-downforce",
    name: "Aerodynamic Downforce",
    category: "Fluid Mechanics",
    latex: "F_L = \\frac{1}{2} \\rho v^2 C_L A",
    description: "Vertical aerodynamic load for wing/undertray",
    isBuiltin: true,
    updatedAt: "2026-12-01T12:00:00Z",
  },
  {
    id: "builtin-mech-bending",
    name: "Bending Stress",
    category: "Mechanics",
    latex: "\\sigma = \\frac{M y}{I}",
    description: "Normal stress in a beam under bending moment M",
    isBuiltin: true,
    updatedAt: "2026-12-01T12:00:00Z",
  },
  {
    id: "builtin-eng-pack-energy",
    name: "Accumulator Pack Energy",
    category: "Engineering",
    latex: "E_{\\text{pack}} = N_s V_{\\text{cell}} \\cdot N_p C_{\\text{cell}}",
    description: "Series/parallel HV battery pack energy (Wh)",
    isBuiltin: true,
    updatedAt: "2026-12-01T12:00:00Z",
  },
];

const PREVIEW_TEMPLATES: DocTemplateItem_Serialize[] = [
  {
    id: "builtin-blank",
    name: "Blank Note",
    description: "Clean Markdown document with a top-level title heading.",
    category: "Starter",
    source: "builtin",
    cloudPath: null,
    content: "# {{title}}\n\n",
  },
  {
    id: "builtin-meeting",
    name: "Meeting Notes",
    description: "Structured agenda, decisions, and actionable checklist.",
    category: "Team",
    source: "builtin",
    cloudPath: null,
    content: "# {{title}}\n\n**Date:** {{date}}\n\n## Agenda\n\n1. Status updates\n\n## Action Items\n\n- [ ] Follow up\n",
  },
  {
    id: "builtin-engineering-spec",
    name: "Engineering Specification",
    description: "Technical spec with requirements table, equations, and diagram.",
    category: "Engineering",
    source: "builtin",
    cloudPath: null,
    content: "# {{title}}\n\n**Date:** {{date}}\n\n## 1. Overview\n\n## 2. Requirements\n\n| ID | Parameter | Target |\n| --- | --- | ---: |\n| REQ-01 | Mass | 0.0 kg |\n",
  },
];

function readPreviewFormulas(): FormulaEntry[] {
  try {
    const raw = window.localStorage.getItem(BROWSER_FORMULAS_KEY);
    if (raw) {
      return JSON.parse(raw) as FormulaEntry[];
    }
  } catch {
    // Ignore storage errors
  }
  return [...PREVIEW_DEFAULT_FORMULAS];
}

function writePreviewFormulas(items: FormulaEntry[]) {
  try {
    window.localStorage.setItem(BROWSER_FORMULAS_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage errors
  }
}

function buildPreviewNotebookTree(rootPath: string): NotebookNode_Serialize[] {
  const normalized =
    rootPath === "/" ? "/" : rootPath.replace(/\/+$/, "") || "/";
  const direct = PREVIEW_FILES_BY_DIR[normalized];
  if (!direct) {
    if (normalized === "/Docs") {
      return [
        {
          path: "/chassis-rev4-spec.md",
          name: "chassis-rev4-spec.md",
          kind: "markdown",
          children: [],
          modifiedAt: "2026-11-26T15:10:00Z",
          size: 14820,
        },
        {
          path: "/Engineering",
          name: "Engineering",
          kind: "directory",
          children: [
            {
              path: "/Engineering/suspension-geometry.md",
              name: "suspension-geometry.md",
              kind: "markdown",
              children: [],
              modifiedAt: "2026-11-25T16:40:00Z",
              size: 9320,
            },
          ],
          modifiedAt: "2026-11-25T16:40:00Z",
          size: null,
        },
      ];
    }
    return [];
  }

  const nodes: NotebookNode_Serialize[] = [];
  for (const item of direct) {
    if (item.entry.kind === "directory") {
      nodes.push({
        path: item.entry.path,
        name: item.entry.name,
        kind: "directory",
        children: buildPreviewNotebookTree(item.entry.path),
        modifiedAt: item.entry.modifiedAt,
        size: null,
      });
    } else if (
      item.previewKind === "markdown" ||
      item.entry.name.toLowerCase().endsWith(".md") ||
      item.entry.name.toLowerCase().endsWith(".markdown")
    ) {
      nodes.push({
        path: item.entry.path,
        name: item.entry.name,
        kind: "markdown",
        children: [],
        modifiedAt: item.entry.modifiedAt,
        size: item.entry.size,
      });
    }
  }
  return nodes;
}

export async function listDocsNotebookTree(
  rootPath: string,
): Promise<NotebookNode_Serialize[]> {
  if (!isTauri()) {
    return buildPreviewNotebookTree(rootPath);
  }
  return commands.listDocsNotebookTree(rootPath);
}

export async function setDocsNotebooks(
  folders: string[],
): Promise<WorkspaceOverview_Serialize> {
  if (!isTauri()) {
    const overview = await loadWorkspaceOverview();
    return {
      ...overview,
      config: {
        ...overview.config,
        docsNotebooks: folders,
      },
    };
  }
  return commands.setDocsNotebooks(folders);
}

export async function getDocsSession(): Promise<DocsSessionState_Serialize> {
  if (!isTauri()) {
    try {
      const raw = window.localStorage.getItem(BROWSER_DOCS_SESSION_KEY);
      if (raw) {
        return JSON.parse(raw) as DocsSessionState_Serialize;
      }
    } catch {
      // Ignore storage failures in preview mode.
    }
    return {
      openTabs: ["/chassis-rev4-spec.md"],
      activeTab: "/chassis-rev4-spec.md",
      recentFiles: [
        {
          path: "/chassis-rev4-spec.md",
          name: "chassis-rev4-spec.md",
          lastOpenedAt: "2026-11-26T15:10:00Z",
        },
      ],
    };
  }
  return commands.getDocsSession();
}

export async function saveDocsSession(
  session: DocsSessionState_Deserialize,
): Promise<void> {
  if (!isTauri()) {
    try {
      window.localStorage.setItem(
        BROWSER_DOCS_SESSION_KEY,
        JSON.stringify(session),
      );
    } catch {
      // Ignore storage failures in preview mode.
    }
    return;
  }
  await commands.saveDocsSession(session);
}

export async function setDocsTemplatesFolder(
  folderPath: string | null,
): Promise<WorkspaceOverview_Serialize> {
  if (!isTauri()) {
    const overview = await loadWorkspaceOverview();
    return {
      ...overview,
      config: {
        ...overview.config,
        docsTemplatesFolder: folderPath,
      },
    };
  }
  return commands.setDocsTemplatesFolder(folderPath);
}

export async function setDocsDefaultViewMode(
  mode: string,
): Promise<WorkspaceOverview_Serialize> {
  if (!isTauri()) {
    const overview = await loadWorkspaceOverview();
    return {
      ...overview,
      config: {
        ...overview.config,
        docsDefaultViewMode: mode,
      },
    };
  }
  return commands.setDocsDefaultViewMode(mode);
}

export async function printActiveWindow(): Promise<void> {
  if (!isTauri()) {
    window.print();
    return;
  }
  await commands.printActiveWindow();
}

function escapePreviewHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export async function buildStandaloneDocHtml(
  title: string,
  renderedBodyHtml: string,
  theme: "light" | "dark",
  toc: ExportTocItem[],
): Promise<string> {
  if (!isTauri()) {
    const safeTitle = escapePreviewHtml(title.trim() || "Document");
    const cls = theme === "dark" ? ' class="dark"' : "";
    const tocMarkup =
      toc.length > 0
        ? `<nav aria-label="Table of contents"><ul>${toc
            .map(
              (item) =>
                `<li><a href="#${escapePreviewHtml(item.slug)}">${escapePreviewHtml(item.text)}</a></li>`,
            )
            .join("")}</ul></nav>`
        : "";
    return `<!DOCTYPE html><html lang="en"${cls}><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; img-src 'self' https: http: data:; style-src 'unsafe-inline'; font-src data:;"><title>${safeTitle}</title></head><body>${tocMarkup}<article class="fr-md-preview">${renderedBodyHtml}</article></body></html>`;
  }
  return commands.buildStandaloneDocHtml(title, renderedBodyHtml, theme, toc);
}

export async function exportDocHtmlToCloud(
  docPath: string,
  title: string,
  renderedBodyHtml: string,
  theme: "light" | "dark",
  toc: ExportTocItem[],
  overwrite: boolean,
): Promise<CloudPath> {
  if (!isTauri()) {
    return docPath.replace(/\.(md|markdown)$/i, ".html");
  }
  return commands.exportDocHtmlToCloud(
    docPath,
    title,
    renderedBodyHtml,
    theme,
    toc,
    overwrite,
  );
}

export async function listDocsTemplates(): Promise<DocTemplateItem_Serialize[]> {
  if (!isTauri()) {
    return PREVIEW_TEMPLATES;
  }
  return commands.listDocsTemplates();
}

export async function createDocFromTemplate(
  targetPath: string,
  templateContent: string,
  title: string,
): Promise<CloudPath> {
  if (!isTauri()) {
    return targetPath;
  }
  return commands.createDocFromTemplate(targetPath, templateContent, title);
}

export async function uploadDocAssetBase64(
  docPath: string,
  fileName: string,
  dataBase64: string,
): Promise<string> {
  if (!isTauri()) {
    const safeName = fileName.replace(/[^A-Za-z0-9._-]/g, "-") || "image.png";
    return `./assets/${safeName}`;
  }
  return commands.uploadDocAssetBase64(docPath, fileName, dataBase64);
}

let formulaLibraryQueue: Promise<unknown> = Promise.resolve();

function enqueueFormulaLibraryOp<T>(op: () => Promise<T>): Promise<T> {
  const next = formulaLibraryQueue.then(op, op);
  formulaLibraryQueue = next.catch(() => {});
  return next;
}

export async function listFormulaLibrary(
  category: string | null = null,
  query: string | null = null,
): Promise<FormulaEntry[]> {
  return enqueueFormulaLibraryOp(async () => {
    if (!isTauri()) {
      const all = readPreviewFormulas();
      const catNeedle = category?.trim().toLowerCase() ?? "";
      const qNeedle = query?.trim().toLowerCase() ?? "";
      return all.filter((f) => {
        if (
          catNeedle &&
          catNeedle !== "all" &&
          f.category.toLowerCase() !== catNeedle
        ) {
          return false;
        }
        if (
          qNeedle &&
          !f.name.toLowerCase().includes(qNeedle) &&
          !f.category.toLowerCase().includes(qNeedle) &&
          !f.latex.toLowerCase().includes(qNeedle) &&
          !f.description.toLowerCase().includes(qNeedle)
        ) {
          return false;
        }
        return true;
      });
    }
    return commands.listFormulaLibrary(category, query);
  });
}

export async function upsertFormulaEntry(
  request: UpsertFormulaRequest_Deserialize,
): Promise<FormulaEntry> {
  return enqueueFormulaLibraryOp(async () => {
    if (!isTauri()) {
      const all = readPreviewFormulas();
      const entry: FormulaEntry = {
        id: request.id?.trim() || `usr-${Date.now()}`,
        name: request.name.trim(),
        category: request.category.trim() || "Custom",
        latex: request.latex.trim(),
        description: request.description.trim(),
        isBuiltin: false,
        updatedAt: new Date().toISOString(),
      };
      const next = [...all.filter((f) => f.id !== entry.id), entry];
      writePreviewFormulas(next);
      return entry;
    }
    return commands.upsertFormulaEntry(request);
  });
}

export async function deleteFormulaEntry(id: string): Promise<boolean> {
  return enqueueFormulaLibraryOp(async () => {
    if (!isTauri()) {
      const all = readPreviewFormulas();
      const next = all.filter((f) => f.id !== id);
      writePreviewFormulas(next);
      return next.length !== all.length;
    }
    return commands.deleteFormulaEntry(id);
  });
}

export async function importFormulaLibraryJson(
  jsonText: string,
): Promise<ImportFormulasResult> {
  return enqueueFormulaLibraryOp(async () => {
    if (!isTauri()) {
      const parsed = JSON.parse(jsonText) as
        | Array<Partial<FormulaEntry>>
        | { formulas?: Array<Partial<FormulaEntry>> };
      const items = Array.isArray(parsed) ? parsed : (parsed.formulas ?? []);
      const all = readPreviewFormulas();
      let importedCount = 0;
      let skippedCount = 0;
      for (const item of items) {
        if (!item.name?.trim() || !item.latex?.trim()) {
          skippedCount += 1;
          continue;
        }
        all.push({
          id: `imp-${Date.now()}-${importedCount}`,
          name: item.name.trim(),
          category: item.category?.trim() || "Custom",
          latex: item.latex.trim(),
          description: item.description?.trim() || "",
          isBuiltin: false,
          updatedAt: new Date().toISOString(),
        });
        importedCount += 1;
      }
      writePreviewFormulas(all);
      return { importedCount, skippedCount, formulas: all };
    }
    return commands.importFormulaLibraryJson(jsonText);
  });
}

export const MAX_DOC_ASSET_BYTES = 15 * 1024 * 1024;
export const MAX_FORMULA_IMPORT_BYTES = 1024 * 1024;

export function fileToBase64(file: File): Promise<string> {
  if (file.size === 0) {
    return Promise.reject(new Error("Image file is empty."));
  }
  if (file.size > MAX_DOC_ASSET_BYTES) {
    return Promise.reject(
      new Error("Image file exceeds the 15 MiB maximum size."),
    );
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error("Could not read image file."));
    reader.readAsDataURL(file);
  });
}
