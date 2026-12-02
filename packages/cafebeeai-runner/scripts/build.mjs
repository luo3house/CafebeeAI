/**
 * Bundle the runner into ONE self-contained ESM file (`dist/runner.mjs`).
 *
 * Why bundle instead of shipping node_modules: the deployed artifact is a single file the human copies to the
 * runner host together with a config and a leaf certificate. `fflate` is pure JS and gets inlined, so the host
 * needs nothing but Node >= 22 - which is the whole point of a "deploy this one file" workbench.
 *
 * Run after `npm install` (at the repo root is enough - resolution walks up the tree).
 */
import { build } from "esbuild"

await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/runner.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  // Externalize nothing: the bundle must run on a host with no node_modules at all.
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "info",
})