import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root,
  plugins: [react()],
  resolve: { alias: { "@": `${root}src`, "@server": `${root}../server/src` } },
  build: { outDir: `${root}../dist/web`, emptyOutDir: true, sourcemap: true, chunkSizeWarningLimit: 800 },
  css: { postcss: `${root}` },
  server: {
    port: 5173,
    proxy: { "/api": { target: "http://127.0.0.1:8090", changeOrigin: false } },
  },
});
