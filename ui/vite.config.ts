import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react()],
  build: {
    outDir: "../dist/ui",
    emptyOutDir: true,
    // It is served from this machine, so size matters less than being one plain file.
    chunkSizeWarningLimit: 2_000,
  },
});
