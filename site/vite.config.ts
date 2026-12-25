import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  // Relative addresses, so that it works at the root of a domain and in a folder of GitHub Pages.
  base: "./",
  server: { fs: { allow: [".."] } },
  build: {
    outDir: "../dist-site",
    emptyOutDir: true,
    // The 3D library, which loads after the text.
    chunkSizeWarningLimit: 800,
  },
});
