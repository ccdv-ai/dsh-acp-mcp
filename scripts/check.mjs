#!/usr/bin/env node
// Run `node --check` on every .mjs file in the repository (zero-dependency, Node >= 18).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skippedDirs = new Set([".git", "node_modules"]);

function collectMjs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skippedDirs.has(entry.name)) collectMjs(path.join(dir, entry.name), out);
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

const files = collectMjs(root).sort();
for (const file of files) {
  execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
}
console.log(`Checked ${files.length} .mjs files.`);
