import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5178,
    proxy: {
      "/v1": "http://127.0.0.1:4880",
      "/healthz": "http://127.0.0.1:4880",
      "/.well-known": "http://127.0.0.1:4880",
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
  },
});
