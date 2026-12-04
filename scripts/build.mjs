// Bundles the CLI into one self-contained file (dist/simline-mac.mjs) so the published
// package has no runtime dependencies: @simline/protocol, effect and ws are inlined.
import { build } from "esbuild"
import { chmodSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const outfile = fileURLToPath(new URL("../dist/simline-mac.mjs", import.meta.url))

await build({
  entryPoints: [fileURLToPath(new URL("../src/main.ts", import.meta.url))],
  outfile,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  legalComments: "none",
  // ws loads these optional native addons inside try/catch; never bundle them.
  external: ["bufferutil", "utf-8-validate"],
  define: { __SIMLINE_MAC_VERSION__: JSON.stringify(pkg.version) },
  banner: {
    js: [
      "#!/usr/bin/env node",
      // The bundled CommonJS (ws) calls require(); give the ESM output one.
      "import { createRequire as __simlineCreateRequire } from 'node:module';",
      "const require = __simlineCreateRequire(import.meta.url);"
    ].join("\n")
  }
})
chmodSync(outfile, 0o755)
console.log(`built ${outfile}`)
