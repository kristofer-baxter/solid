import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  define: {
    __DEV__: "true",
    __OBSERVE__: "true",
    __TEST__: "true"
  },
  resolve: {
    alias: [
      {
        find: "@solidjs/signals/attribution",
        replacement: fileURLToPath(new URL("../signals/src/attribution.ts", import.meta.url))
      },
      {
        find: "@solidjs/signals",
        replacement: fileURLToPath(new URL("../signals/src/index.ts", import.meta.url))
      },
      {
        find: "@solidjs/diagnostics",
        replacement: fileURLToPath(new URL("../diagnostics/src/index.ts", import.meta.url))
      },
      {
        find: "solid-js",
        replacement: fileURLToPath(new URL("../solid/src/index.ts", import.meta.url))
      }
    ]
  },
  test: {
    globals: true,
    dir: "./tests",
    pool: "threads"
  }
});
