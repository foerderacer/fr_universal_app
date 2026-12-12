import { sanitizeMermaidSvg, validateMermaidSource } from "./markdownPipeline";

export type MermaidTheme = "default" | "dark";

interface PendingRequest {
  resolve: (svg: string) => void;
  reject: (err: Error) => void;
  timer: number;
}

const SANDBOX_TIMEOUT_MS = 12_000;

let sandboxIframe: HTMLIFrameElement | null = null;
let sandboxReadyPromise: Promise<HTMLIFrameElement> | null = null;
let listenerAttached = false;
let reqCounter = 0;
const pendingRequests = new Map<string, PendingRequest>();

function getExpectedOrigin(): string {
  return window.location.origin && window.location.origin !== "null"
    ? window.location.origin
    : "*";
}

function attachMessageListener() {
  if (listenerAttached) return;
  listenerAttached = true;

  window.addEventListener("message", (event: MessageEvent) => {
    if (!sandboxIframe || event.source !== sandboxIframe.contentWindow) return;
    const expectedOrigin = getExpectedOrigin();
    if (expectedOrigin !== "*" && event.origin !== expectedOrigin) return;
    const data = event.data as {
      type?: string;
      requestId?: string;
      svg?: string;
      error?: string;
    } | null;
    if (!data || typeof data.type !== "string") return;

    if (
      (data.type === "fr-mermaid-result" || data.type === "fr-mermaid-error") &&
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
  });
}

function ensureSandboxIframe(): Promise<HTMLIFrameElement> {
  if (sandboxReadyPromise && sandboxIframe?.isConnected) {
    return sandboxReadyPromise;
  }

  attachMessageListener();

  sandboxReadyPromise = new Promise<HTMLIFrameElement>((resolve, reject) => {
    if (sandboxIframe) {
      sandboxIframe.remove();
      sandboxIframe = null;
    }

    const iframe = document.createElement("iframe");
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

    let settled = false;
    const readyTimer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener("message", onReady);
      sandboxReadyPromise = null;
      iframe.remove();
      sandboxIframe = null;
      reject(new Error("Mermaid sandbox failed to initialize in time."));
    }, SANDBOX_TIMEOUT_MS);

    const onReady = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow) return;
      const expectedOrigin = getExpectedOrigin();
      if (expectedOrigin !== "*" && event.origin !== expectedOrigin) return;
      const data = event.data as { type?: string } | null;
      if (data?.type !== "fr-mermaid-ready") return;
      if (settled) return;
      settled = true;
      window.clearTimeout(readyTimer);
      window.removeEventListener("message", onReady);
      resolve(iframe);
    };

    window.addEventListener("message", onReady);
    sandboxIframe = iframe;
    document.body.appendChild(iframe);
  });

  return sandboxReadyPromise;
}

/**
 * Renders a Mermaid diagram inside a dedicated hidden iframe whose CSP locks out
 * all network, image, font, and connect access (`img-src 'none'; connect-src 'none'`),
 * and strictly sanitizes the returned SVG before it ever reaches the live app DOM.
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

  const iframe = await ensureSandboxIframe();
  const targetWindow = iframe.contentWindow;
  if (!targetWindow) {
    throw new Error("Mermaid sandbox window is unavailable.");
  }

  const requestId = `mmd-req-${++reqCounter}`;
  const rawSvg = await new Promise<string>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pendingRequests.delete(requestId);
      reject(new Error("Mermaid diagram render timed out."));
    }, SANDBOX_TIMEOUT_MS);

    pendingRequests.set(requestId, { resolve, reject, timer });
    targetWindow.postMessage(
      {
        type: "fr-mermaid-render",
        requestId,
        renderId,
        source,
        theme,
      },
      getExpectedOrigin(),
    );
  });

  const safeSvg = sanitizeMermaidSvg(rawSvg, renderId);
  if (!safeSvg) {
    throw new Error("Mermaid diagram produced empty output.");
  }
  return safeSvg;
}
