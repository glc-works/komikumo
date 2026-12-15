#!/usr/bin/env node
/**
 * Copies freshly built `msync-wasm` artifacts from a sibling `../msync-core/target/wasm-pkg`
 * (or custom `--from <dir>`) into `apps/web/wasm/`, optionally shrinking `msync_wasm_bg.wasm`
 * with `wasm-opt -Oz` when Binaryen is installed.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const targetDir = path.join(repoRoot, "apps", "web", "wasm");

const args = process.argv.slice(2);
const fromIdx = args.indexOf("--from");
const optimizeOnly = args.includes("--optimize-only");
const sourceDir =
  fromIdx >= 0 && args[fromIdx + 1]
    ? path.resolve(args[fromIdx + 1])
    : path.resolve(repoRoot, "..", "msync-core", "crates", "msync-wasm", "pkg");

const FILES = ["msync_wasm.js", "msync_wasm.d.ts", "msync_wasm_bg.wasm", "msync_wasm_bg.wasm.d.ts"];

if (!optimizeOnly) {
  if (!fs.existsSync(path.join(sourceDir, "msync_wasm_bg.wasm"))) {
    console.error(`Source WASM package not found at ${sourceDir}`);
    console.error("Build it first in msync-core (`wasm-pack build crates/msync-wasm --target web --release`) or pass --optimize-only.");
    process.exit(1);
  }
  fs.mkdirSync(targetDir, { recursive: true });
  for (const name of FILES) {
    const src = path.join(sourceDir, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(targetDir, name));
      console.log(`Synced ${name}`);
    }
  }
}

const wasmPath = path.join(targetDir, "msync_wasm_bg.wasm");
if (!fs.existsSync(wasmPath)) {
  console.error(`Missing ${wasmPath}`);
  process.exit(1);
}

const beforeBytes = fs.statSync(wasmPath).size;
try {
  const tmpOut = `${wasmPath}.opt.tmp`;
  execFileSync(
    "wasm-opt",
    [
      "-Oz",
      "--strip-debug",
      "--strip-producers",
      "--enable-bulk-memory",
      "--enable-mutable-globals",
      "--enable-sign-ext",
      "--enable-nontrapping-float-to-int",
      wasmPath,
      "-o",
      tmpOut,
    ],
    { stdio: "inherit" },
  );
  const afterBytes = fs.statSync(tmpOut).size;
  if (afterBytes > 0 && afterBytes < beforeBytes) {
    fs.renameSync(tmpOut, wasmPath);
    const savedPct = (((beforeBytes - afterBytes) / beforeBytes) * 100).toFixed(1);
    console.log(
      `wasm-opt -Oz: ${(beforeBytes / 1024 / 1024).toFixed(2)} MB -> ${(afterBytes / 1024 / 1024).toFixed(2)} MB (-${savedPct}%)`,
    );
  } else {
    fs.rmSync(tmpOut, { force: true });
    console.log(`wasm-opt -Oz: already optimal (${(beforeBytes / 1024 / 1024).toFixed(2)} MB)`);
  }
} catch (err) {
  console.warn(`wasm-opt unavailable or skipped: ${err.message}`);
}
