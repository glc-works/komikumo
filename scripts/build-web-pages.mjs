#!/usr/bin/env node
/**
 * Assembles the Cloudflare Pages bundle for MSync Web PWA (msync-app.glcode.id)
 * into `dist-web/`, serving `apps/web/` directly at `/` while keeping
 * `/packages/core-ts/src/` at the root so relative ES module imports resolve cleanly.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(ROOT, "dist-web");

export function buildWebPages(outDir = DIST_DIR) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  fs.cpSync(path.join(ROOT, "apps", "web"), outDir, { recursive: true });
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

/sw.js
  Cache-Control: no-cache

/manifest.webmanifest
  Content-Type: application/manifest+json; charset=utf-8
  Cache-Control: public, max-age=3600

/wasm/*.wasm
  Content-Type: application/wasm
  Cache-Control: public, max-age=31536000, immutable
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
  const out = buildWebPages();
  console.log(`Assembled Komikumo Web PWA bundle at ${out}`);
}
