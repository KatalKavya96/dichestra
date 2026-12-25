import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { imagetools } from "vite-imagetools";

/** Lets the browser fetch the block while it still reads the page, instead of after the first script. */
function preloadBlock(): Plugin {
  return {
    name: "preload-block",
    transformIndexHtml: {
      order: "post",
      handler: (_, { bundle = {} }) =>
        Object.values(bundle)
          .filter((file) => file.type === "chunk" && file.name === "scene")
          .map(({ fileName }) => ({
            tag: "link",
            attrs: { rel: "modulepreload", crossorigin: true, href: `./${fileName}` },
          })),
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  // Relative addresses, so that it works at the root of a domain and in a folder of GitHub Pages.
  base: "./",
  plugins: [imagetools(), preloadBlock()],
  server: { fs: { allow: [".."] } },
  build: {
    outDir: "../dist-site",
    emptyOutDir: true,
    // The 3D library, which loads after the text.
    chunkSizeWarningLimit: 800,
  },
});
