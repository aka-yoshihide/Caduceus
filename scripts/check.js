#!/usr/bin/env node
// Syntax-check every project source file before committing. Uses `node --check`
// in a child process so ESM + top-level await both parse exactly as they run.
import { readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const targets = ["bin", "src", "scripts"];
let checked = 0;
let failed = 0;

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (full.endsWith(".js") || full.endsWith(".mjs")) check(full);
  }
}

function check(file) {
  checked++;
  const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (r.status !== 0) {
    failed++;
    console.error(`FAIL ${relative(root, file)}\n${r.stderr}`);
  }
}

for (const t of targets) {
  try {
    walk(join(root, t));
  } catch {
    // optional folder
  }
}

console.log(`checked ${checked} files, ${failed} failed`);
process.exit(failed ? 1 : 0);
