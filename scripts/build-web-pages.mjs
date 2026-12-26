#!/usr/bin/env node
/**
 * Assembles the Cloudflare Pages bundle for MSync Web PWA (msync-app.glcode.id)
 * into `dist-web/`, serving `apps/web/` directly at `/` while keeping
 * `/packages/core-ts/src/` at the root so relative ES module imports resolve cleanly.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { USAGE_STATS_META_NAME, parseWebsiteId } from "../apps/web/src/modules/usageStats.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(ROOT, "dist-web");

/**
 * `usageStatsWebsiteId` turns on anonymous page counting for this bundle. Only the web deploy
 * passes it; the Android and Desktop assemblers never do.
 */
export function buildWebPages(outDir = DIST_DIR, { usageStatsWebsiteId = "" } = {}) {
  const websiteId = parseWebsiteId(usageStatsWebsiteId);
  if (String(usageStatsWebsiteId || "").trim() && !websiteId) {
    throw new Error("UMAMI_WEBSITE_ID is set but is not a valid Umami website ID (UUID).");
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  fs.cpSync(path.join(ROOT, "apps", "web"), outDir, { recursive: true });
  if (websiteId) {
    const indexPath = path.join(outDir, "index.html");
    const html = fs.readFileSync(indexPath, "utf8");
    fs.writeFileSync(
      indexPath,
      html.replace("</head>", `  <meta name="${USAGE_STATS_META_NAME}" content="${websiteId}" />\n</head>`),
      "utf8",
    );
  }
  fs.mkdirSync(path.join(outDir, "packages", "core-ts"), { recursive: true });
  fs.cpSync(
    path.join(ROOT, "packages", "core-ts", "src"),
    path.join(outDir, "packages", "core-ts", "src"),
    { recursive: true },
  );

  fs.writeFileSync(
    path.join(outDir, "_redirects"),
    `/apps/web / 301\n/apps/web/ / 301\n/apps/web/* /:splat 301\n`,
    "utf8",
  );

  fs.writeFileSync(
    path.join(outDir, "_headers"),
    `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: DENY
  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob: https://static.cloudflareinsights.com; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https: http:; connect-src 'self' https: http:; frame-ancestors 'none'; base-uri 'self'; form-action 'self' https://account.glcode.id

/sw.js
  Cache-Control: no-cache

/manifest.webmanifest
  Content-Type: application/manifest+json; charset=utf-8
  Cache-Control: public, max-age=3600

/wasm/*.wasm
  Content-Type: application/wasm
  Cache-Control: public, max-age=3600, must-revalidate
`,
    "utf8",
  );

  for (const rel of [
    "index.html",
    "manifest.webmanifest",
    "sw.js",
    "privacy.html",
    "favicon.svg",
    "icon-192.png",
    "brand/komikumo-latin-horizontal-primary.svg",
    "brand/komikumo-latin-horizontal-reverse.svg",
    "brand/komikumo-mark-primary.svg",
    "brand/kumo-wave.svg",
    "brand/kumo-reading.svg",
    "src/app.mjs",
    "wasm/msync_wasm.js",
    "wasm/msync_wasm_bg.wasm",
    "packages/core-ts/src/index.mjs",
  ]) {
    if (!fs.existsSync(path.join(outDir, rel))) {
      throw new Error(`Web Pages bundle missing required file: ${rel}`);
    }
  }

  return outDir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = buildWebPages(DIST_DIR, { usageStatsWebsiteId: process.env.UMAMI_WEBSITE_ID });
  console.log(`Assembled Komikumo Web PWA bundle at ${out}`);
}
