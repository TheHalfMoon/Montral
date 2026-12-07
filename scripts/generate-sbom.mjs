#!/usr/bin/env node
/**
 * Deterministically generate a CycloneDX 1.5 JSON SBOM from pnpm-lock.yaml,
 * workspace manifests, and terraform-provider-montral/go.mod.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = join(ROOT, "docs", "releases", "v0.1.0-sbom.cdx.json");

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
        const license = typeof data.license === "string" ? data.license : data.license?.type;
        if (license) map.set(`${data.name}@${data.version}`, license);
      }
    }
  }
  return map;
}

function parseNpmLockfile() {
  const raw = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");
  const lines = raw.split(/\r?\n/);
  const items = new Map();
  let inPackages = false;
  for (const line of lines) {
    if (line === "packages:") {
      inPackages = true;
      continue;
    }
    if (inPackages && /^[a-zA-Z0-9_-]+:/.test(line)) break;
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
  return [...items.values()];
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
  return modules;
}

function toNpmPurl(name, version) {
  const encodedName = name
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  return `pkg:npm/${encodedName}@${encodeURIComponent(version)}`;
}

function toGoPurl(name, version) {
  return `pkg:golang/${name}@${version}`;
}

function main() {
  const localLicenses = collectLicensesByPackage();
  const npmPkgs = parseNpmLockfile();
  const goMods = parseGoModules();

  const components = [];
  for (const pkg of npmPkgs) {
    const purl = toNpmPurl(pkg.name, pkg.version);
    const lic = localLicenses.get(`${pkg.name}@${pkg.version}`);
    const comp = {
      type: "library",
      "bom-ref": purl,
      name: pkg.name,
      version: pkg.version,
      purl,
    };
    if (lic) comp.licenses = [{ expression: lic }];
    components.push(comp);
  }
  for (const mod of goMods) {
    const purl = toGoPurl(mod.name, mod.version);
    components.push({
      type: "library",
      "bom-ref": purl,
      name: mod.name,
      version: mod.version,
      purl,
    });
  }
  components.sort((a, b) => a.purl.localeCompare(b.purl));

  const sbom = {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber: "urn:uuid:6d6f6e74-7261-4c00-8000-000000000100",
    version: 1,
    metadata: {
      component: {
        type: "application",
        "bom-ref": "pkg:generic/montral@0.1.0",
        name: "montral",
        version: "0.1.0",
        licenses: [{ license: { id: "MIT" } }],
      },
      tools: [
        {
          vendor: "Montral",
          name: "scripts/generate-sbom.mjs",
          version: "1.0.0",
        },
      ],
    },
    components,
  };

  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(sbom, null, 2) + "\n", "utf8");
  console.log(`SBOM_GENERATED path=docs/releases/v0.1.0-sbom.cdx.json components=${components.length}`);
}

main();
