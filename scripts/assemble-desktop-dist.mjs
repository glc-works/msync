#!/usr/bin/env node
/**
 * Assembles the self-contained static frontend bundle for MSync Desktop (Tauri v2)
 * into `apps/desktop/dist/`, preserving the exact relative module layout between
 * `apps/web/` and `packages/core-ts/src/` used by GitHub Pages and local dev.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(ROOT, "apps", "desktop", "dist");

export function assembleDesktopDist(outDir = DIST_DIR) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, "apps"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "packages", "core-ts"), { recursive: true });

  fs.cpSync(path.join(ROOT, "apps", "web"), path.join(outDir, "apps", "web"), {
    recursive: true,
  });
  fs.cpSync(
    path.join(ROOT, "packages", "core-ts", "src"),
    path.join(outDir, "packages", "core-ts", "src"),
    { recursive: true },
  );
  fs.copyFileSync(path.join(ROOT, "apps", "web", "privacy.html"), path.join(outDir, "privacy.html"));
  fs.copyFileSync(path.join(ROOT, "apps", "web", "icon.svg"), path.join(outDir, "icon.svg"));

  fs.writeFileSync(
    path.join(outDir, "index.html"),
    `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="refresh" content="0; url=./apps/web/index.html" />
  <title>MSync Desktop</title>
</head>
<body>
  <p>Loading <a href="./apps/web/index.html">MSync</a>…</p>
</body>
</html>
`,
    "utf8",
  );

  // Sanity-check key entrypoints so broken bundles fail build immediately.
  for (const rel of [
    "index.html",
    "apps/web/index.html",
    "apps/web/src/app.mjs",
    "apps/web/wasm/msync_wasm.js",
    "apps/web/wasm/msync_wasm_bg.wasm",
    "packages/core-ts/src/index.mjs",
  ]) {
    const full = path.join(outDir, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Desktop dist assembly missing required file: ${rel}`);
    }
  }
  return outDir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = assembleDesktopDist();
  console.log(`Assembled MSync Desktop frontend dist at ${out}`);
}
