import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The browser app lives in web/. It imports types from src/core/ only. Nothing that reads the API key is ever bundled.
export default defineConfig({
  root: "web",
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { "/api": "http://localhost:8787", "/mcp": "http://localhost:8787" },
  },
  build: { outDir: "../dist/web", emptyOutDir: true, sourcemap: false },
});
