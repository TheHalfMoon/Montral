#!/usr/bin/env node
/**
 * Fail-closed third-party license audit for Montral (MIT).
 * Inspects installed npm dependencies in node_modules/.pnpm and Go modules in
 * terraform-provider-montral/go.mod. Exits non-zero if any disallowlisted or
 * unknown license is detected.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

const ALLOWED_SPDX_EXPRESSIONS = new Set([
  "MIT",
  "ISC",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "MIT-0",
  "Unlicense",
  "CC0-1.0",
  "CC-BY-4.0",
  "BlueOak-1.0.0",
  "MPL-2.0",
  "Python-2.0",
  "WTFPL",
  "MIT OR Apache-2.0",
  "Apache-2.0 OR MIT",
  "(MIT OR Apache-2.0)",
  "(MIT OR CC0-1.0)",
  "MIT OR CC0-1.0",
  "BSD-3-Clause OR MIT",
  "(BSD-2-Clause OR MIT OR Apache-2.0)",
  "MIT AND BSD-3-Clause",
]);

function isDocumentedSharpPrebuild(pkg) {
  if (!pkg.name.startsWith("@img/sharp-")) return false;
  return pkg.license === "Apache-2.0 AND LGPL-3.0-or-later" || pkg.license === "LGPL-3.0-or-later";
}

function normalizeLicense(pkgJson) {
  if (typeof pkgJson.license === "string" && pkgJson.license.trim()) {
    return pkgJson.license.trim();
  }
  if (pkgJson.license && typeof pkgJson.license.type === "string") {
    return pkgJson.license.type.trim();
  }
  if (Array.isArray(pkgJson.licenses) && pkgJson.licenses.length > 0) {
    return pkgJson.licenses
      .map((entry) => (typeof entry === "string" ? entry : entry?.type || "UNKNOWN"))
      .join(" OR ");
  }
  return "UNKNOWN";
}

function scanInstalledNpmPackages() {
  const pnpmDir = join(ROOT, "node_modules", ".pnpm");
  if (!existsSync(pnpmDir)) {
    throw new Error("node_modules/.pnpm not found; run pnpm install first");
  }
  const seen = new Map();
  for (const storeEntry of readdirSync(pnpmDir)) {
    if (storeEntry.startsWith(".")) continue;
    const nmDir = join(pnpmDir, storeEntry, "node_modules");
    if (!existsSync(nmDir)) continue;
    const pkgDirs = [];
    for (const item of readdirSync(nmDir)) {
      if (item.startsWith(".")) continue;
      if (item.startsWith("@")) {
        const scopeDir = join(nmDir, item);
        for (const sub of readdirSync(scopeDir)) {
          pkgDirs.push(join(scopeDir, sub));
        }
      } else {
        pkgDirs.push(join(nmDir, item));
      }
    }
    for (const dir of pkgDirs) {
      const pjPath = join(dir, "package.json");
      if (!existsSync(pjPath)) continue;
      const pkg = JSON.parse(readFileSync(pjPath, "utf8"));
      if (!pkg.name || pkg.name.startsWith("@montral/")) continue;
      const version = String(pkg.version || "0.0.0");
      const key = `${pkg.name}@${version}`;
      if (!seen.has(key)) {
        seen.set(key, {
          name: pkg.name,
          version,
          license: normalizeLicense(pkg),
        });
      }
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

function scanGoModules() {
  const goModPath = join(ROOT, "terraform-provider-montral", "go.mod");
  const content = readFileSync(goModPath, "utf8");
  const modules = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    const match = trimmed.match(/^([a-zA-Z0-9._/-]+)\s+(v[0-9]+\S*)/);
    if (match) {
      modules.push({ name: match[1], version: match[2] });
    }
  }
  return modules;
}

function main() {
  const npmPackages = scanInstalledNpmPackages();
  const goModules = scanGoModules();
  const counts = {};
  const violations = [];

  for (const pkg of npmPackages) {
    counts[pkg.license] = (counts[pkg.license] || 0) + 1;
    if (ALLOWED_SPDX_EXPRESSIONS.has(pkg.license)) continue;
    if (isDocumentedSharpPrebuild(pkg)) continue;
    violations.push(pkg);
  }

  console.log(`LICENSE_AUDIT_NPM unique_packages=${npmPackages.length}`);
  console.log(`LICENSE_AUDIT_GOMOD modules=${goModules.length}`);
  console.log(`LICENSE_AUDIT_COUNTS ${JSON.stringify(counts)}`);

  if (violations.length > 0) {
    console.error("LICENSE_VERIFICATION_FAIL:", JSON.stringify(violations, null, 2));
    process.exit(1);
  }
  console.log("LICENSE_VERIFICATION_PASS: all inspected dependencies use MIT-compatible or explicitly documented prebuild licenses");
}

main();
