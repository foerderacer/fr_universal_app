import { sanitizeMermaidSvg, validateMermaidSource } from "./markdownPipeline";
import type { MermaidTheme } from "./mermaidConfig";

export type { MermaidTheme };

interface PendingRequest {
  resolve: (svg: string) => void;
  reject: (err: Error) => void;
  timer: number;
}

const SANDBOX_TIMEOUT_MS = 12_000;

let sandboxIframe: HTMLIFrameElement | null = null;
let sandboxPort: MessagePort | null = null;
let sandboxReadyPromise: Promise<MessagePort> | null = null;
let reqCounter = 0;
const pendingRequests = new Map<string, PendingRequest>();

function teardownSandbox() {
  if (sandboxPort) {
    sandboxPort.onmessage = null;
    sandboxPort.close();
    sandboxPort = null;
  }
  if (sandboxIframe) {
    sandboxIframe.remove();
    sandboxIframe = null;
  }
  sandboxReadyPromise = null;
}

function ensureSandboxPort(): Promise<MessagePort> {
  if (sandboxReadyPromise && sandboxIframe?.isConnected) {
    return sandboxReadyPromise;
  }

  teardownSandbox();

  sandboxReadyPromise = new Promise<MessagePort>((resolve, reject) => {
    const iframe = document.createElement("iframe");
    // Opaque-origin sandbox: script execution ONLY (no allow-same-origin), so the
    // Mermaid renderer has zero access to parent DOM, storage, or Tauri IPC.
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.src = "/mermaid-sandbox.html";
    iframe.setAttribute("aria-hidden", "true");
    iframe.tabIndex = -1;
    iframe.style.position = "fixed";
    iframe.style.width = "1024px";
    iframe.style.height = "768px";
    iframe.style.left = "-99999px";
    iframe.style.top = "-99999px";
    iframe.style.border = "0";
    iframe.style.visibility = "hidden";
    iframe.style.pointerEvents = "none";

    const channel = new MessageChannel();
    const port = channel.port1;
    let settled = false;

    const readyTimer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      teardownSandbox();
      reject(new Error("Mermaid sandbox failed to initialize in time."));
    }, SANDBOX_TIMEOUT_MS);

    port.onmessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: string;
        requestId?: string;
        svg?: string;
        error?: string;
      } | null;
      if (!data || typeof data.type !== "string") return;

      if (data.type === "fr-mermaid-ready") {
        if (!settled) {
          settled = true;
          window.clearTimeout(readyTimer);
          sandboxPort = port;
          resolve(port);
        }
        return;
      }

      if (
        (data.type === "fr-mermaid-result" ||
          data.type === "fr-mermaid-error") &&
        typeof data.requestId === "string"
      ) {
        const pending = pendingRequests.get(data.requestId);
        if (!pending) return;
        pendingRequests.delete(data.requestId);
        window.clearTimeout(pending.timer);
        if (data.type === "fr-mermaid-result" && typeof data.svg === "string") {
          pending.resolve(data.svg);
        } else {
          pending.reject(new Error(data.error || "Invalid Mermaid syntax"));
        }
      }
    };

    iframe.addEventListener("load", () => {
      try {
        iframe.contentWindow?.postMessage({ type: "fr-mermaid-connect" }, "*", [
          channel.port2,
        ]);
      } catch (err) {
        if (!settled) {
          settled = true;
          window.clearTimeout(readyTimer);
          teardownSandbox();
          reject(
            err instanceof Error
              ? err
              : new Error("Failed to connect to Mermaid sandbox."),
          );
        }
      }
    });

    iframe.addEventListener("error", () => {
      if (!settled) {
        settled = true;
        window.clearTimeout(readyTimer);
        teardownSandbox();
        reject(new Error("Failed to load Mermaid sandbox."));
      }
    });

    sandboxIframe = iframe;
    document.body.appendChild(iframe);
  });

  return sandboxReadyPromise;
}

/**
 * Renders a Mermaid diagram inside a dedicated opaque-origin `sandbox="allow-scripts"`
 * iframe whose CSP locks out all network, image, font, and connect access
 * (`img-src 'none'; connect-src 'none'`), communicating over a private `MessageChannel`,
 * and strictly sanitizes the returned SVG before it ever enters the live app DOM.
 */
export async function renderMermaidIsolated(
  renderId: string,
  source: string,
  theme: MermaidTheme,
): Promise<string> {
  const validationError = validateMermaidSource(source);
  if (validationError) {
    throw new Error(validationError);
  }

  const port = await ensureSandboxPort();

  const requestId = `mmd-req-${++reqCounter}`;
  const rawSvg = await new Promise<string>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error("Mermaid diagram render timed out."));
    }, SANDBOX_TIMEOUT_MS);

    pendingRequests.set(requestId, { resolve, reject, timer });
    port.postMessage({
      type: "fr-mermaid-render",
      requestId,
      renderId,
      source,
      theme,
    });
  });

  const safeSvg = sanitizeMermaidSvg(rawSvg, renderId);
  if (!safeSvg) {
    throw new Error("Mermaid diagram produced empty output.");
  }
  return safeSvg;
}
