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

import { commands } from "../../bindings/tauri";
import {
  deriveCloudExportPath,
  deriveDocumentTitle,
  deriveExportFileName,
  printRenderedDocument,
  renderExportBodyHtml,
} from "../../lib/docsExport";
import { ExportDocModal } from "./ExportDocModal";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  tauriMockState.isTauri = false;
  document.title = "FR Universal App";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  tauriMockState.isTauri = false;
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
      "[Leaked link](http://127.0.0.1:43210/media?path=/doc&token=xyz)",
      "[Public link](https://example.com/spec)",
      "![Public](https://example.com/chart.png)",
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

    // Relative asset and public URLs preserved; loopback proxy URLs stripped from both img and a
    expect(html).toContain("./assets/plot.png");
    expect(html).toContain("https://example.com/chart.png");
    expect(html).toContain("https://example.com/spec");
    expect(html).not.toContain("127.0.0.1");
    expect(html).not.toContain("token=abc");
    expect(html).not.toContain("token=xyz");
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
});
