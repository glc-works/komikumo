#!/usr/bin/env node
/**
 * Verifies syntax AND static ES module import/export linkage across apps/web and packages/core-ts
 * so missing named exports (which crash browser/Android WebView module boot) are caught in CI.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function collectJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectJsFiles(full, out);
    else if (full.endsWith(".mjs") || full.endsWith(".js")) out.push(full);
  }
  return out;
}

function parseExports(filePath) {
  const src = fs.readFileSync(filePath, "utf8");
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) {
    names.add(m[1]);
  }
  for (const m of src.matchAll(/export\s*\{([^}]+)\}(?:\s*from\s*["'][^"']+["'])?/g)) {
    for (const part of m[1].split(",")) {
      const cleaned = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (cleaned) names.add(cleaned);
    }
  }
  if (/export\s+default\b/.test(src)) {
    names.add("default");
  }
  return names;
}

const files = [
  ...collectJsFiles(path.join(ROOT, "apps", "web", "src")),
  ...collectJsFiles(path.join(ROOT, "apps", "web", "wasm")),
  ...collectJsFiles(path.join(ROOT, "packages", "core-ts", "src")),
  ...collectJsFiles(path.join(ROOT, "scripts")),
];

for (const file of files) {
  execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
}

const exportCache = new Map();
const getExports = (p) => {
  if (!exportCache.has(p)) exportCache.set(p, parseExports(p));
  return exportCache.get(p);
};

let errors = 0;
for (const file of files) {
  const src = fs.readFileSync(file, "utf8");
  const rel = path.relative(ROOT, file);
  for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)) {
    const spec = m[2];
    if (!spec.startsWith(".")) continue;
    const target = path.resolve(path.dirname(file), spec);
    if (!fs.existsSync(target)) {
      console.error(`Missing import target: ${rel} -> ${spec}`);
      errors++;
      continue;
    }
    const targetExports = getExports(target);
    for (const raw of m[1].split(",")) {
      const name = raw.trim().split(/\s+as\s+/)[0]?.trim();
      if (name && !targetExports.has(name)) {
        console.error(`Broken named import: ${rel} imports '${name}' from '${spec}', which is not exported.`);
        errors++;
      }
    }
  }
}

if (errors > 0) {
  console.error(`Found ${errors} ES module link error(s).`);
  process.exit(1);
}
console.log(`Verified syntax and ES module exports across ${files.length} files.`);
