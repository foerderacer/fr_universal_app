/* global mermaid */
(function () {
  "use strict";

  const stage = document.getElementById("mermaid-stage");
  let port = null;
  let renderQueue = Promise.resolve();

  function createSafeConfig(theme) {
    return {
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      theme: theme === "dark" ? "dark" : "default",
      flowchart: { htmlLabels: false },
      class: { htmlLabels: false },
      secure: [
        "secure",
        "securityLevel",
        "startOnLoad",
        "maxTextSize",
        "suppressErrorRendering",
        "themeCSS",
        "htmlLabels",
        "flowchart",
        "class",
      ],
    };
  }

  function handlePortMessage(event) {
    const data = event.data;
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
        if (typeof mermaid === "undefined") {
          throw new Error("Mermaid runtime failed to load.");
        }
        mermaid.initialize(createSafeConfig(theme));
        if (stage) {
          stage.replaceChildren();
        }
        const { svg } = await mermaid.render(
          renderId,
          source,
          stage || undefined,
        );
        if (stage) {
          stage.replaceChildren();
        }
        port.postMessage({ type: "fr-mermaid-result", requestId, svg });
      } catch (err) {
        if (stage) {
          stage.replaceChildren();
        }
        const msg =
          err instanceof Error ? err.message : "Invalid Mermaid syntax";
        port.postMessage({ type: "fr-mermaid-error", requestId, error: msg });
      }
    });
  }

  window.addEventListener("message", function onConnect(event) {
    if (port) return;
    if (event.source !== window.parent) return;
    const data = event.data;
    if (!data || data.type !== "fr-mermaid-connect") return;
    const transferred = event.ports && event.ports[0];
    if (!transferred) return;
    port = transferred;
    window.removeEventListener("message", onConnect);
    port.onmessage = handlePortMessage;
    port.postMessage({ type: "fr-mermaid-ready" });
  });
})();
