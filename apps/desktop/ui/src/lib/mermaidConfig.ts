export type MermaidTheme = "default" | "dark";

/**
 * Shared hardened Mermaid configuration used by both the CSP-isolated sandbox
 * renderer and unit tests. Disables HTML foreignObject labels across flowcharts
 * and class diagrams so native SVG `<text>` labels render cleanly after strict
 * SVG sanitization, and locks directive-overrideable security keys.
 */
export function createMermaidSafeConfig(theme: MermaidTheme) {
  return {
    startOnLoad: false,
    securityLevel: "strict" as const,
    htmlLabels: false,
    theme,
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
