import { copyFileSync, createReadStream, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const require = createRequire(import.meta.url);

function mermaidVendorPlugin(): Plugin {
  const mermaidBundlePath = require.resolve("mermaid/dist/mermaid.min.js");
  let outDir = resolve(__dirname, "dist");

  return {
    name: "fr-mermaid-vendor-sandbox-bundle",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use("/vendor/mermaid.min.js", (_req, res) => {
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.setHeader("Cache-Control", "public, max-age=3600");
        createReadStream(mermaidBundlePath).pipe(res);
      });
    },
    closeBundle() {
      const targetDir = resolve(outDir, "vendor");
      mkdirSync(targetDir, { recursive: true });
      copyFileSync(mermaidBundlePath, resolve(targetDir, "mermaid.min.js"));
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), mermaidVendorPlugin()],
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
