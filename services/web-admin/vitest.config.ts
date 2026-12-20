import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
export default defineConfig({
  // Same "@/..." and "@server/..." imports as the web app, so its helpers can be unit-tested here.
  resolve: { alias: { "@server": fileURLToPath(new URL("./server/src", import.meta.url)), "@": fileURLToPath(new URL("./web/src", import.meta.url)) } },
  test: { include: ["server/test/**/*.test.ts"], testTimeout: 20_000, hookTimeout: 60_000, fileParallelism: false },
});
