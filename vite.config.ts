import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { engineHash } from "./scripts/engine-hash.ts";

// The browser app lives in web/. It bundles the pure parser and engine from src/. Nothing that reads the API key is ever bundled.
export default defineConfig({
  root: "web",
  plugins: [react()],
  define: { __ENGINE_HASH__: JSON.stringify(engineHash()) },
  server: {
    port: 5173,
    proxy: { "/api": "http://localhost:8787", "/mcp": "http://localhost:8787" },
  },
  build: { outDir: "../dist/web", emptyOutDir: true, sourcemap: false },
});
