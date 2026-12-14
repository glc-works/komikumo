#!/usr/bin/env node
/**
 * Assembles the self-contained MSync web frontend + Rust WASM bundle into
 * `apps/android/app/src/main/assets/msync/` for the MSync Android (Experimental) APK.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildWebPages } from "./build-web-pages.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ANDROID_ASSETS_DIR = path.join(ROOT, "apps", "android", "app", "src", "main", "assets", "msync");

export function assembleAndroidAssets(outDir = ANDROID_ASSETS_DIR) {
  buildWebPages(outDir);
  // Cloudflare Pages routing files are not needed inside Android APK assets.
  fs.rmSync(path.join(outDir, "_redirects"), { force: true });
  fs.rmSync(path.join(outDir, "_headers"), { force: true });
  return outDir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = assembleAndroidAssets();
  console.log(`Assembled MSync Android assets at ${out}`);
}
