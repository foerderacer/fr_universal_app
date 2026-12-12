import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        mermaidSandbox: resolve(__dirname, "mermaid-sandbox.html"),
      },
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (
            /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)
          ) {
            return "vendor-react";
          }
          if (id.includes("three")) return "vendor-three";
          if (id.includes("pdfjs-dist")) return "vendor-pdfjs";
          if (id.includes("@tiptap") || id.includes("prosemirror")) {
            return "vendor-tiptap";
          }
          if (id.includes("@codemirror") || id.includes("@lezer")) {
            return "vendor-codemirror";
          }
          if (id.includes("katex")) return "vendor-katex";
          if (id.includes("highlight.js")) return "vendor-hljs";
          if (id.includes("mermaid") || id.includes("cytoscape") || id.includes("d3")) {
            return "vendor-mermaid";
          }
          if (
            id.includes("marked") ||
            id.includes("markdown-it") ||
            id.includes("turndown") ||
            id.includes("dompurify") ||
            id.includes("dxf-parser")
          ) {
            return "vendor-parsers";
          }
          if (id.includes("lucide-react")) return "vendor-icons";
        },
      },
    },
  },
});
