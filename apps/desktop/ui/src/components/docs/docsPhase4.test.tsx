import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauriMockState = vi.hoisted(() => ({ isTauri: false }));

vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/core")>();
  return {
    ...actual,
    isTauri: () => tauriMockState.isTauri,
  };
});

import { commands, type WorkspaceOverview_Serialize } from "../../bindings/tauri";
import {
  deriveCloudExportPath,
  deriveDocumentTitle,
  deriveExportFileName,
  isSafeStandaloneHref,
  printRenderedDocument,
  renderExportBodyHtml,
} from "../../lib/docsExport";
import * as mermaidClient from "../../lib/mermaidClient";
import {
  commitWorkspaceOverview,
  enqueueWorkspaceConfigMutation,
  getLatestWorkspaceOverview,
  resetWorkspaceConfigQueueForTests,
  seedWorkspaceOverviewIfUnset,
} from "../../lib/workspaceConfigQueue";
import { SettingsView } from "../../views/SettingsView";
import { ExportDocModal } from "./ExportDocModal";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  tauriMockState.isTauri = false;
  resetWorkspaceConfigQueueForTests();
  document.title = "FR Universal App";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  tauriMockState.isTauri = false;
  resetWorkspaceConfigQueueForTests();
  vi.restoreAllMocks();
  document.getElementById("fr-docs-print-root")?.remove();
  document.body.classList.remove("fr-printing-doc");
  document.title = "FR Universal App";
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe("Phase 4 Docs export & print helpers", () => {
  it("derives clean sibling cloud paths, filenames, and titles", () => {
    expect(deriveExportFileName("/Docs/Aero/wing-spec.md")).toBe(
      "wing-spec.html",
    );
    expect(deriveCloudExportPath("/Docs/Aero/wing-spec.markdown")).toBe(
      "/Docs/Aero/wing-spec.html",
    );
    expect(
      deriveDocumentTitle("/Docs/wing-spec.md", [
        { level: 2, text: "Sub", slug: "sub", line: 1 },
        { level: 1, text: "Wing Specification", slug: "wing", line: 2 },
      ]),
    ).toBe("Wing Specification");
    expect(deriveDocumentTitle("/Docs/wing-spec.md", [])).toBe("wing-spec");
  });

  it("strips code-copy buttons, task metadata, and loopback URLs from both images and links in standalone export HTML", async () => {
    const md = [
      "# Report",
      "",
      "- [x] Verified load case",
      "",
      "```ts",
      "const force = 1200;",
      "```",
      "",
      "![Local asset](./assets/plot.png)",
      "![Leaked loopback](http://127.0.0.1:43210/media?path=/secret&token=abc)",
      "![Dot localhost](http://localhost./secret-dot.png)",
      "![Mapped IPv6](http://[::ffff:127.0.0.1]:43210/v4mapped.png)",
      "![Mapped hex IPv6](http://[::ffff:7f00:1]/v4hex.png)",
      "![Decimal loopback](http://2130706433/dec.png)",
      "[Leaked link](http://127.0.0.1:43210/media?path=/doc&token=xyz)",
      "[Dot localhost link](http://localhost./doc-dot)",
      "[Sub localhost link](http://sub.localhost./doc-sub)",
      "[Mapped IPv6 link](http://[::ffff:127.0.0.1]:8080/doc-mapped)",
      "[Unspecified IPv6 link](http://[::]/doc-unspec)",
      "[Proto-relative loopback](//localhost./doc-netpath)",
      "[Public link](https://example.com/spec)",
      "[Numeric label host](https://127.example.com/spec)",
      "![Public](https://example.com/chart.png)",
      "![Numeric label img](https://127.example.com/chart.png)",
    ].join("\n");

    const html = await renderExportBodyHtml(md, "/Docs/report.md", {
      theme: "light",
      hydrateCloudImagesForPrint: false,
    });

    // Real `.fr-code-copy` button and task nonces must be stripped
    expect(html).not.toContain("fr-code-copy");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("data-task-nonce");
    expect(html).toContain('disabled=""');

    // Relative asset and public URLs (including DNS label 127.example.com) preserved; loopback stripped
    expect(html).toContain("./assets/plot.png");
    expect(html).toContain("https://example.com/chart.png");
    expect(html).toContain("https://example.com/spec");
    expect(html).toContain("https://127.example.com/spec");
    expect(html).toContain("https://127.example.com/chart.png");
    expect(html).not.toContain("127.0.0.1");
    expect(html).not.toContain("localhost.");
    expect(html).not.toContain("::ffff:");
    expect(html).not.toContain("http://[::]");
    expect(html).not.toContain("2130706433");
    expect(html).not.toContain("doc-netpath");
    expect(html).not.toContain("token=abc");
    expect(html).not.toContain("token=xyz");

    // Direct URL policy checks for browser-equivalent network-path references & DNS 127 labels
    expect(isSafeStandaloneHref("/\\127.0.0.1/media")).toBe(false);
    expect(isSafeStandaloneHref("\\/localhost/media")).toBe(false);
    expect(isSafeStandaloneHref("\t//evil.example/x")).toBe(false);
    expect(isSafeStandaloneHref("http://[::ffff:0.0.0.0]/x")).toBe(false);
    expect(isSafeStandaloneHref("https://127.example.com/spec")).toBe(true);
    expect(isSafeStandaloneHref("./assets/plot.png")).toBe(true);
    expect(isSafeStandaloneHref("https://example.com/spec")).toBe(true);
  });

  it("calls renderMermaidIsolated with (renderId, source, theme) in the right argument order during export", async () => {
    const mermaidSpy = vi
      .spyOn(mermaidClient, "renderMermaidIsolated")
      .mockResolvedValue(
        '<svg id="fr-export-mmd-1" viewBox="0 0 100 50"><rect width="100" height="50"/></svg>',
      );

    const html = await renderExportBodyHtml(
      "```mermaid\nflowchart TD\n  A --> B\n```",
      "/Docs/flow.md",
      { theme: "dark", hydrateCloudImagesForPrint: false },
    );

    expect(mermaidSpy).toHaveBeenCalledTimes(1);
    const [renderId, source, theme] = mermaidSpy.mock.calls[0]!;
    expect(renderId).toMatch(/^fr-export-mmd-\d+$/);
    expect(source).toContain("flowchart TD");
    expect(source).toContain("A --> B");
    expect(theme).toBe("dark");
    expect(html).toContain('viewBox="0 0 100 50"');
    expect(html).not.toContain("fr-mermaid-error");
  });

  it("auto-cleans native Tauri print jobs without tearing down during active print media and reports silent no-ops honestly", async () => {
    tauriMockState.isTauri = true;
    document.title = "Workspace Title";
    let focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    const printCmdSpy = vi
      .spyOn(commands, "printActiveWindow")
      .mockResolvedValue(null);

    // Case A: Tauri returns Ok(()) without opening a sheet -> wait until listeners attach, then
    // verify focus and keydown NEVER report "completed"
    const focusNoopJob = printRenderedDocument(
      "Noop Focus Doc",
      "<p>Body</p>",
      [],
      false,
      { fallbackCleanupMs: 80 },
    );
    await new Promise((r) => window.setTimeout(r, 10));
    window.dispatchEvent(new Event("focus"));
    expect(await focusNoopJob).toBe("no_dialog_detected");

    const keyNoopJob = printRenderedDocument(
      "Noop Keydown Doc",
      "<p>Body</p>",
      [],
      false,
      { fallbackCleanupMs: 250 },
    );
    await new Promise((r) => window.setTimeout(r, 10));
    const keyStart = Date.now();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(await keyNoopJob).toBe("no_dialog_detected");
    expect(Date.now() - keyStart).toBeLessThan(200);
    expect(printCmdSpy).toHaveBeenCalledTimes(2);
    expect(document.getElementById("fr-docs-print-root")).toBeNull();
    expect(document.body.classList.contains("fr-printing-doc")).toBe(false);
    expect(document.title).toBe("Workspace Title");

    // Case B: While matchMedia("print").matches is true, focus must NOT tear down print root
    let printMediaMatches = false;
    const mqlListeners = new Set<(e: MediaQueryListEvent) => void>();
    const fakeMql = {
      get matches() {
        return printMediaMatches;
      },
      media: "print",
      addEventListener: (_: string, fn: (e: MediaQueryListEvent) => void) => {
        mqlListeners.add(fn);
      },
      removeEventListener: (
        _: string,
        fn: (e: MediaQueryListEvent) => void,
      ) => {
        mqlListeners.delete(fn);
      },
    } as unknown as MediaQueryList;
    const prevMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue(fakeMql);

    try {
      printCmdSpy.mockImplementationOnce(async () => {
        printMediaMatches = true;
        for (const fn of mqlListeners) {
          fn({ matches: true } as MediaQueryListEvent);
        }
        return null;
      });
      const mediaJob = printRenderedDocument(
        "Print Media Active Doc",
        "<p>Media body</p>",
        [],
        false,
        { fallbackCleanupMs: 40 },
      );
      await Promise.resolve();
      window.dispatchEvent(new Event("focus"));
      await new Promise((r) => window.setTimeout(r, 200));
      expect(document.getElementById("fr-docs-print-root")).not.toBeNull();
      expect(document.title).toBe("Print Media Active Doc");

      printMediaMatches = false;
      for (const fn of mqlListeners) {
        fn({ matches: false } as MediaQueryListEvent);
      }
      expect(await mediaJob).toBe("completed");
      expect(document.getElementById("fr-docs-print-root")).toBeNull();
    } finally {
      window.matchMedia = prevMatchMedia;
    }

    // Case C: Window blur & focus return without DOM print lifecycle (e.g. macOS sheet OR app switch
    // during a silent no-op) cleans up automatically and reports "window_returned" (NEVER "completed")
    printCmdSpy.mockImplementationOnce(async () => {
      focused = false;
      window.dispatchEvent(new Event("blur"));
      return null;
    });
    const nativeJob = printRenderedDocument(
      "Modal Sheet Doc",
      "<p>Sheet body</p>",
      [],
      false,
      { fallbackCleanupMs: 40 },
    );
    await new Promise((r) => window.setTimeout(r, 70));
    // Still mounted while sheet holds focus
    expect(document.getElementById("fr-docs-print-root")).not.toBeNull();
    expect(document.title).toBe("Modal Sheet Doc");

    // Native sheet closes / user switches back -> cleans up and reports honest "window_returned"
    focused = true;
    expect(await nativeJob).toBe("window_returned");
    expect(document.getElementById("fr-docs-print-root")).toBeNull();
    expect(document.body.classList.contains("fr-printing-doc")).toBe(false);
    expect(document.title).toBe("Workspace Title");
  });

  it("cleans up print DOM and title immediately if print throws, and guards overlapping nonblocking prints", async () => {
    document.title = "Workspace Title";

    // Case 1: throwing print must tear down immediately
    const printMock = vi.spyOn(window, "print").mockImplementation(() => {
      throw new Error("Print driver unavailable");
    });

    await expect(
      printRenderedDocument("Doc A", "<p>Body A</p>", [], false),
    ).rejects.toThrow("Print driver unavailable");
    expect(document.getElementById("fr-docs-print-root")).toBeNull();
    expect(document.body.classList.contains("fr-printing-doc")).toBe(false);
    expect(document.title).toBe("Workspace Title");

    // Case 2: nonblocking print rejects overlapping print and restores original title on afterprint
    printMock.mockImplementation(() => {});
    const firstJob = printRenderedDocument("Doc A", "<p>Body A</p>", [], false);
    await Promise.resolve();
    expect(document.getElementById("fr-docs-print-root")).not.toBeNull();
    expect(document.title).toBe("Doc A");

    await expect(
      printRenderedDocument("Doc B", "<p>Body B</p>", [], false),
    ).rejects.toThrow("already open");

    window.dispatchEvent(new Event("afterprint"));
    await firstJob;
    expect(document.getElementById("fr-docs-print-root")).toBeNull();
    expect(document.body.classList.contains("fr-printing-doc")).toBe(false);
    expect(document.title).toBe("Workspace Title");
  });

  it("blocks modal dismissal while cloud HTML export is in flight, exposes accessible states, and defaults overwrite to false", async () => {
    tauriMockState.isTauri = true;
    let resolveExport!: (path: string) => void;
    const exportSpy = vi
      .spyOn(commands, "exportDocHtmlToCloud")
      .mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            resolveExport = resolve;
          }),
      );

    const onClose = vi.fn();
    const onReveal = vi.fn();

    await act(async () => {
      root.render(
        <ExportDocModal
          docPath="/Docs/spec.md"
          markdown={"# Chassis Spec\n\nBody text."}
          onRevealInFiles={onReveal}
          onClose={onClose}
        />,
      );
    });

    // Theme buttons expose accessible aria-pressed state
    const lightBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Light",
    ) as HTMLButtonElement;
    const darkBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Dark",
    ) as HTMLButtonElement;
    expect(lightBtn.getAttribute("aria-pressed")).toBe("true");
    expect(darkBtn.getAttribute("aria-pressed")).toBe("false");

    const saveCloudBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Save to Cloud"),
    ) as HTMLButtonElement;

    await act(async () => {
      saveCloudBtn.click();
    });

    // Default overwrite flag must be false
    expect(exportSpy).toHaveBeenCalledTimes(1);
    expect(exportSpy.mock.calls[0]?.[5]).toBe(false);

    // Close button and Escape must be blocked while export is in flight
    const closeBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Close",
    ) as HTMLButtonElement;
    expect(closeBtn.disabled).toBe(true);
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();

    // Settle export and verify status live-region and Reveal in Files appear
    await act(async () => {
      resolveExport("/Docs/spec.html");
    });

    const statusBanner = document.querySelector('[role="status"]');
    expect(statusBanner?.textContent).toContain("/Docs/spec.html");

    const revealBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Reveal in Files"),
    ) as HTMLButtonElement;
    expect(revealBtn).toBeDefined();
    await act(async () => {
      revealBtn.click();
    });
    expect(onReveal).toHaveBeenCalledWith("/Docs/spec.html");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("cancels stale cloud export and feedback when the target document is renamed mid-render or mid-upload", async () => {
    tauriMockState.isTauri = true;

    // Case 1: Rename arrives while Mermaid rendering is still paused -> must NOT write old.html
    let resolveMermaid!: (svg: string) => void;
    vi.spyOn(mermaidClient, "renderMermaidIsolated").mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveMermaid = resolve;
        }),
    );
    const exportSpy = vi
      .spyOn(commands, "exportDocHtmlToCloud")
      .mockResolvedValue("/Docs/old.html");

    await act(async () => {
      root.render(
        <ExportDocModal
          docPath="/Docs/old.md"
          markdown={"# Diagram\n\n```mermaid\nflowchart TD\n  A --> B\n```"}
          onClose={() => {}}
        />,
      );
    });

    const saveCloudBtn = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Save to Cloud"),
    ) as HTMLButtonElement;

    await act(async () => {
      saveCloudBtn.click();
    });

    // Rename document to new.md while renderExportBodyHtml is still awaiting Mermaid
    await act(async () => {
      root.render(
        <ExportDocModal
          docPath="/Docs/new.md"
          markdown={"# Diagram\n\n```mermaid\nflowchart TD\n  A --> B\n```"}
          onClose={() => {}}
        />,
      );
    });

    await act(async () => {
      resolveMermaid('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
    });

    expect(exportSpy).not.toHaveBeenCalled();

    // Case 2: Rename arrives while exportDocHtmlToCloud is in flight -> reports stale completion to parent instead of silently hiding write
    const onCloudExportCompleted = vi.fn();
    vi.spyOn(mermaidClient, "renderMermaidIsolated").mockResolvedValue(
      '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    );
    let resolveUpload!: (path: string) => void;
    exportSpy.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveUpload = resolve;
        }),
    );

    await act(async () => {
      root.render(
        <ExportDocModal
          docPath="/Docs/new.md"
          markdown={"# Diagram"}
          onCloudExportCompleted={onCloudExportCompleted}
          onClose={() => {}}
        />,
      );
    });

    const saveBtn2 = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("Save to Cloud"),
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn2.click();
    });
    expect(exportSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <ExportDocModal
          docPath="/Docs/renamed-again.md"
          markdown={"# Diagram"}
          onCloudExportCompleted={onCloudExportCompleted}
          onClose={() => {}}
        />,
      );
    });
    await act(async () => {
      resolveUpload("/Docs/new.html");
    });

    expect(document.querySelector('[role="status"]')).toBeNull();
    expect(onCloudExportCompleted).toHaveBeenCalledWith(
      "/Docs/new.html",
      "/Docs/new.md",
      true,
    );
  });

  it("commits a successful SettingsView Docs notebook save even after Settings unmounts and serializes follow-up Docs edits", async () => {
    tauriMockState.isTauri = true;

    const makeOverview = (
      docsNotebooks: string[],
    ): WorkspaceOverview_Serialize => ({
      appVersion: "0.1.0",
      platform: "windows",
      config: {
        nextcloudUrl: "https://cloud.example.com",
        nextcloudLoginName: "alice",
        cacheLimitMb: 2048,
        mcpServerEnabled: false,
        mcpServerPort: 38451,
        mcpRequireWriteApproval: true,
        theme: "system",
        pinnedFolders: [],
        financeFolder: "/Finance",
        docsNotebooks,
        docsTemplatesFolder: null,
        docsDefaultViewMode: "split",
        prusaslicerPath: null,
        skippedUpdateVersion: null,
        lastUpdateCheckAt: null,
      },
      connectionStatus: {
        state: "connected",
        serverUrl: "https://cloud.example.com",
        loginName: "alice",
      },
      accountInfo: null,
      defaultNextcloudUrl: "https://cloud.example.com",
      loginPendingUrl: null,
      modules: [],
      mcpServer: {
        enabled: false,
        bindHost: "127.0.0.1",
        port: 38451,
        requireWriteApproval: true,
      },
      startupError: null,
    });

    let resolveFirstSave!: (ov: WorkspaceOverview_Serialize) => void;
    const setNotebooksSpy = vi
      .spyOn(commands, "setDocsNotebooks")
      .mockImplementationOnce(
        () =>
          new Promise<WorkspaceOverview_Serialize>((resolve) => {
            resolveFirstSave = resolve;
          }),
      )
      .mockImplementationOnce(async (folders) => makeOverview(folders));

    const committedOverviews: WorkspaceOverview_Serialize[] = [];
    const onOverviewUpdated = (ov: WorkspaceOverview_Serialize) => {
      committedOverviews.push(ov);
    };

    await act(async () => {
      root.render(
        <SettingsView
          overview={makeOverview(["/Docs"])}
          onSave={async () => {}}
          onResetUrl={async () => "https://cloud.example.com"}
          onSignOut={async () => {}}
          onOverviewUpdated={onOverviewUpdated}
          onOpenUpdateDialog={() => {}}
          error={null}
          onClearError={() => {}}
          sidebarOpen={true}
          onToggleSidebar={() => {}}
          quickChatInspector={null}
          onToggleInspector={() => {}}
        />,
      );
    });

    const nbInput = document.querySelector(
      'input[aria-label="Add notebook folder path"]',
    ) as HTMLInputElement;
    expect(nbInput).not.toBeNull();

    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      valueSetter?.call(nbInput, "/Work");
      nbInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const addBtn = Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Add Folder"),
    ) as HTMLButtonElement;
    expect(addBtn).toBeDefined();

    await act(async () => {
      addBtn.click();
    });
    expect(setNotebooksSpy).toHaveBeenCalledWith(["/Docs", "/Work"]);

    // Navigate away to Docs -> SettingsView unmounts while save is still pending
    await act(async () => {
      root.unmount();
    });

    // Queue a follow-up DocsView notebook add while the Settings save is still in flight
    const followUp = enqueueWorkspaceConfigMutation(async () => {
      const current = getLatestWorkspaceOverview()?.config.docsNotebooks ?? [
        "/Docs",
      ];
      const updated = await commands.setDocsNotebooks([...current, "/Personal"]);
      commitWorkspaceOverview(updated, onOverviewUpdated);
    });

    // Resolve the SettingsView save after Settings has unmounted, then confirm a late seed cannot roll back latest snapshot
    await act(async () => {
      resolveFirstSave(makeOverview(["/Docs", "/Work"]));
      await followUp;
    });

    seedWorkspaceOverviewIfUnset(makeOverview(["/Docs"]));
    expect(getLatestWorkspaceOverview()?.config.docsNotebooks).toEqual([
      "/Docs",
      "/Work",
      "/Personal",
    ]);

    // Both commits reached App in order and the second save preserved /Work
    expect(committedOverviews.map((o) => o.config.docsNotebooks)).toEqual([
      ["/Docs", "/Work"],
      ["/Docs", "/Work", "/Personal"],
    ]);
    expect(setNotebooksSpy).toHaveBeenNthCalledWith(2, [
      "/Docs",
      "/Work",
      "/Personal",
    ]);

    // Case 2: Settings update check resolving after Files pinned a folder via App's commitWorkspaceOverview
    // must preserve the pinned folder instead of rolling it back.
    let resolveUpdate!: (res: {
      configured: boolean;
      available: boolean;
      skipped: boolean;
      currentVersion: string;
      latestVersion: string | null;
      notes: string | null;
      releaseUrl: string;
      lastCheckedAt: string | null;
      message: string;
    }) => void;
    vi.spyOn(commands, "checkForAppUpdate").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        }),
    );

    const baseOv = makeOverview(["/Docs"]);
    let currentAppOverview = baseOv;
    const appCommit = (next: WorkspaceOverview_Serialize) => {
      commitWorkspaceOverview(next, (ov) => {
        currentAppOverview = ov;
      });
    };
    appCommit(baseOv);

    const settingsRoot = createRoot(host);
    await act(async () => {
      settingsRoot.render(
        <SettingsView
          overview={baseOv}
          onSave={async () => {}}
          onResetUrl={async () => "https://cloud.example.com"}
          onSignOut={async () => {}}
          onOverviewUpdated={appCommit}
          onOpenUpdateDialog={() => {}}
          error={null}
          onClearError={() => {}}
          sidebarOpen={true}
          onToggleSidebar={() => {}}
          quickChatInspector={null}
          onToggleInspector={() => {}}
        />,
      );
    });

    const checkBtn = Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Check Updates"),
    ) as HTMLButtonElement;
    expect(checkBtn).toBeDefined();
    await act(async () => {
      checkBtn.click();
    });

    // Switch to Files (Settings unmounts) and pin /Team via App's shared commit handler
    await act(async () => {
      settingsRoot.unmount();
    });
    appCommit({
      ...baseOv,
      config: { ...baseOv.config, pinnedFolders: ["/Team"] },
    });

    // Now the in-flight Settings update check resolves
    await act(async () => {
      resolveUpdate({
        configured: true,
        available: false,
        skipped: false,
        currentVersion: "0.1.0",
        latestVersion: "0.1.0",
        notes: null,
        releaseUrl: "https://github.com/foerderacer/fr_universal_app/releases",
        lastCheckedAt: "2026-12-13T00:00:00Z",
        message: "Up to date",
      });
    });

    expect(currentAppOverview.config.pinnedFolders).toEqual(["/Team"]);
    expect(currentAppOverview.config.lastUpdateCheckAt).toBe(
      "2026-12-13T00:00:00Z",
    );
  });
});
