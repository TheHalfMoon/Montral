#!/usr/bin/env node
/**
 * Generate or verify SHA-256 checksums for Montral v0.1.0 release artifacts.
 * Usage:
 *   node scripts/generate-release-checksums.mjs          # write manifest
 *   node scripts/generate-release-checksums.mjs --check  # fail closed on drift
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const MANIFEST_REL = "docs/releases/v0.1.0-SHA256SUMS.txt";
const MANIFEST_ABS = join(ROOT, MANIFEST_REL);

const ARTIFACTS = [
  "LICENSE",
  "THIRD-PARTY-NOTICES.md",
  "Dockerfile",
  "docker-compose.yml",
  "examples/docker-compose.minimal.yml",
  "examples/.env.example",
  "examples/Caddyfile.example",
  "docs/SELF-HOST-INSTALL.md",
  "docs/releases/v0.1.0-RELEASE-NOTES.md",
  "docs/releases/v0.1.0-sbom.cdx.json",
];

function sha256File(relPath) {
  const normalized = readFileSync(join(ROOT, relPath), "utf8").replace(/\r\n/g, "\n");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

function renderManifest() {
  return ARTIFACTS.map((rel) => `${sha256File(rel)}  ${rel}`).join("\n") + "\n";
}

function main() {
  const check = process.argv.includes("--check");
  const expected = renderManifest();
  if (check) {
    const actual = readFileSync(MANIFEST_ABS, "utf8");
    if (actual !== expected) {
      console.error(`CHECKSUMS_MISMATCH: ${MANIFEST_REL} is out of date; re-run node scripts/generate-release-checksums.mjs`);
      process.exit(1);
    }
    console.log(`CHECKSUMS_VERIFIED_PASS files=${ARTIFACTS.length}`);
    return;
  }
  mkdirSync(dirname(MANIFEST_ABS), { recursive: true });
  writeFileSync(MANIFEST_ABS, expected, "utf8");
  console.log(`CHECKSUMS_WRITTEN path=${MANIFEST_REL} files=${ARTIFACTS.length}`);
}

main();
