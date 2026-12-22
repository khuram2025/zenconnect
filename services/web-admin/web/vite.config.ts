import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { translateScreens } from "./i18n/plugin.ts";

const root = fileURLToPath(new URL(".", import.meta.url));

/**
 * Meeting background effects use MediaPipe's WebAssembly runtime. Serve it from the console itself
 * (/meet/mediapipe/...) instead of a CDN, so it works on appliances without internet access.
 * The files come from node_modules at build time; they are not committed.
 */
function mediapipeAssets(): Plugin {
  const dir = join(dirname(createRequire(import.meta.url).resolve("@mediapipe/tasks-vision")), "wasm");
  const files = ["vision_wasm_internal.js", "vision_wasm_internal.wasm", "vision_wasm_nosimd_internal.js", "vision_wasm_nosimd_internal.wasm"];
  return {
    name: "zc-mediapipe-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const f = req.url?.startsWith("/meet/mediapipe/") ? req.url.slice("/meet/mediapipe/".length).split("?")[0] : null;
        if (!f || !files.includes(f)) return next();
        res.setHeader("Content-Type", f.endsWith(".wasm") ? "application/wasm" : "text/javascript");
        res.end(readFileSync(join(dir, f)));
      });
    },
    generateBundle() {
      for (const f of files) this.emitFile({ type: "asset", fileName: `meet/mediapipe/${f}`, source: readFileSync(join(dir, f)) });
    },
  };
}

export default defineConfig({
  root,
  plugins: [translateScreens(`${root}src`), react(), mediapipeAssets()],
  resolve: { alias: { "@": `${root}src`, "@server": `${root}../server/src` } },
  build: { outDir: `${root}../dist/web`, emptyOutDir: true, sourcemap: true, chunkSizeWarningLimit: 800 },
  css: { postcss: `${root}` },
  server: {
    port: 5173,
    proxy: { "/api": { target: "http://127.0.0.1:8090", changeOrigin: false } },
  },
});
