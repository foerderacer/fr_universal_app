import { isTauri } from "@tauri-apps/api/core";
import {
  commands,
  type DocsSessionState_Deserialize,
  type DocsSessionState_Serialize,
  type NotebookNode_Serialize,
  type WorkspaceOverview_Serialize,
} from "../bindings/tauri";
import { PREVIEW_FILES_BY_DIR } from "./previewFixtures";
import { loadWorkspaceOverview } from "./workspaceClient";

const BROWSER_DOCS_SESSION_KEY = "fr.docs.previewSession.v1";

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
