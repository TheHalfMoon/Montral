#!/usr/bin/env node
/**
 * Deterministically generate THIRD-PARTY-NOTICES.md from workspace package lock
 * / installed npm packages, terraform-provider-montral/go.mod, and Montral
 * license provenance.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

function collectLicensesByPackage() {
  const map = new Map();
  const pnpmDir = join(ROOT, "node_modules", ".pnpm");
  if (!existsSync(pnpmDir)) return map;
  for (const storeEntry of readdirSync(pnpmDir)) {
    if (storeEntry.startsWith(".")) continue;
    const nmDir = join(pnpmDir, storeEntry, "node_modules");
    if (!existsSync(nmDir)) continue;
    for (const item of readdirSync(nmDir)) {
      if (item.startsWith(".")) continue;
      const targets = item.startsWith("@")
        ? readdirSync(join(nmDir, item)).map((sub) => join(nmDir, item, sub))
        : [join(nmDir, item)];
      for (const dir of targets) {
        const pj = join(dir, "package.json");
        if (!existsSync(pj)) continue;
        const data = JSON.parse(readFileSync(pj, "utf8"));
        if (!data.name || data.name.startsWith("@montral/")) continue;
        const license = typeof data.license === "string" ? data.license : data.license?.type || "MIT";
        map.set(`${data.name}@${data.version}`, license);
      }
    }
  }
  return map;
}

function parseLockfilePackages() {
  const raw = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");
  const lines = raw.split(/\r?\n/);
  const items = new Map();
  let inPackages = false;
  for (const line of lines) {
    if (line === "packages:") {
      inPackages = true;
      continue;
    }
    if (inPackages && /^[a-zA-Z0-9_-]+:/.test(line)) {
      break;
    }
    if (!inPackages) continue;
    if (!line.startsWith("  ") || line.startsWith("   ") || !line.endsWith(":")) continue;
    let spec = line.slice(2, -1);
    if (spec.startsWith("'") && spec.endsWith("'")) spec = spec.slice(1, -1);
    const paren = spec.indexOf("(");
    const base = paren >= 0 ? spec.slice(0, paren) : spec;
    const at = base.lastIndexOf("@");
    if (at <= 0) continue;
    const name = base.slice(0, at);
    const version = base.slice(at + 1);
    if (name && version) {
      items.set(`${name}@${version}`, { name, version });
    }
  }
  return [...items.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

function parseGoModules() {
  const content = readFileSync(join(ROOT, "terraform-provider-montral", "go.mod"), "utf8");
  const modules = [];
  for (const line of content.split(/\r?\n/)) {
    const match = line.trim().match(/^([a-zA-Z0-9._/-]+)\s+(v[0-9]+\S*)/);
    if (match) {
      modules.push({ name: match[1], version: match[2] });
    }
  }
  return modules.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

function main() {
  const localLicenses = collectLicensesByPackage();
  const lockPackages = parseLockfilePackages();
  const goModules = parseGoModules();

  const sections = [];
  sections.push("# Third-Party Notices");
  sections.push("");
  sections.push("Montral itself is licensed under the MIT License (see [LICENSE](LICENSE)).");
  sections.push("");
  sections.push("## Source Identity & Provenance");
  sections.push("");
  sections.push(
    "Montral is maintained as a unified Montral codebase under `apps/`, `packages/`, `docker/`, `scripts/`, and `terraform-provider-montral/` (verified by `scripts/verify_sources.py`). Where open-source libraries are linked or bundled, their respective licenses and copyright obligations remain intact below.",
  );
  sections.push("");
  sections.push("## Note on Optional Image Prebuilds (`sharp` / `libvips`)");
  sections.push("");
  sections.push(
    "The web workspace depends on `sharp` (`Apache-2.0`), whose optional platform-specific prebuilt native binaries (`@img/sharp-*`, `@img/sharp-libvips-*`) carry `Apache-2.0 AND LGPL-3.0-or-later` / `LGPL-3.0-or-later` notices for bundled `libvips` native artifacts.",
  );
  sections.push("");
  sections.push(`## JavaScript / TypeScript Dependencies (${lockPackages.length} locked entries)`);
  sections.push("");
  sections.push("| Package | Version | License |");
  sections.push("| --- | --- | --- |");
  for (const pkg of lockPackages) {
    const key = `${pkg.name}@${pkg.version}`;
    let lic = localLicenses.get(key);
    if (!lic) {
      if (pkg.name.startsWith("@img/sharp-libvips-")) lic = "LGPL-3.0-or-later";
      else if (pkg.name.startsWith("@img/sharp-")) lic = "Apache-2.0 AND LGPL-3.0-or-later";
      else lic = "See package registry / pnpm-lock.yaml metadata";
    }
    sections.push(`| \`${pkg.name}\` | \`${pkg.version}\` | ${lic} |`);
  }
  sections.push("");
  sections.push(`## Go Dependencies — \`terraform-provider-montral\` (${goModules.length} modules)`);
  sections.push("");
  sections.push("| Module | Version |");
  sections.push("| --- | --- |");
  for (const mod of goModules) {
    sections.push(`| \`${mod.name}\` | \`${mod.version}\` |`);
  }
  sections.push("");

  writeFileSync(join(ROOT, "THIRD-PARTY-NOTICES.md"), sections.join("\n"), "utf8");
  console.log(`THIRD_PARTY_NOTICES_WRITTEN npm=${lockPackages.length} go=${goModules.length}`);
}

main();
