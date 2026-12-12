import mermaid from "mermaid";
import { createMermaidSafeConfig } from "./mermaidConfig";

interface MermaidRenderRequest {
  type: "fr-mermaid-render";
  requestId: string;
  renderId: string;
  source: string;
  theme: "default" | "dark";
}

interface MermaidRenderResponse {
  type: "fr-mermaid-result" | "fr-mermaid-error";
  requestId: string;
  svg?: string;
  error?: string;
}

const stage = document.getElementById("mermaid-stage") as HTMLDivElement | null;
let renderQueue: Promise<void> = Promise.resolve();

function getTargetOrigin(): string {
  return window.location.origin && window.location.origin !== "null"
    ? window.location.origin
    : "*";
}

function postToParent(msg: MermaidRenderResponse | { type: "fr-mermaid-ready" }) {
  window.parent.postMessage(msg, getTargetOrigin());
}

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window.parent) return;
  if (
    window.location.origin &&
    window.location.origin !== "null" &&
    event.origin !== window.location.origin
  ) {
    return;
  }
  const data = event.data as Partial<MermaidRenderRequest> | null;
  if (!data || data.type !== "fr-mermaid-render") return;
  const { requestId, renderId, source, theme } = data;
  if (
    typeof requestId !== "string" ||
    typeof renderId !== "string" ||
    typeof source !== "string" ||
    (theme !== "default" && theme !== "dark")
  ) {
    return;
  }

  renderQueue = renderQueue.then(async () => {
    try {
      mermaid.initialize(createMermaidSafeConfig(theme));
      if (stage) {
        stage.replaceChildren();
      }
      const { svg } = await mermaid.render(
        renderId,
        source,
        stage ?? undefined,
      );
      if (stage) {
        stage.replaceChildren();
      }
      postToParent({ type: "fr-mermaid-result", requestId, svg });
    } catch (err) {
      if (stage) {
        stage.replaceChildren();
      }
      const msg =
        err instanceof Error ? err.message : "Invalid Mermaid syntax";
      postToParent({ type: "fr-mermaid-error", requestId, error: msg });
    }
  });
});

postToParent({ type: "fr-mermaid-ready" });
