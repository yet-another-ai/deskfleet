import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { normalizePath } from "vite"
import { viteStaticCopy } from "vite-plugin-static-copy"

// PDF.js resolves these files by their original names as it encounters them in a document.
export function pdfjsAssets() {
  const directory = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"))
  return viteStaticCopy({
    targets: ["cmaps", "standard_fonts", "iccs", "wasm"].map(folder => ({
      src: normalizePath(join(directory, folder, "*")),
      dest: `pdfjs/${folder}`,
      rename: { stripBase: true },
    })),
  })
}
