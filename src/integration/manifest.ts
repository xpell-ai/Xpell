import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { IntegrationError } from "./runner.js";

export interface Source {
  id: string;
  checkout: string;
  ref: string;
  sha?: string;
  path: string;
  exclude?: string[];
}

export interface Package {
  source: string;
  path: string;
  name: string;
  build?: string;
  pack?: boolean;
  browser_smoke?: string[];
}

export type Database = "none" | "sqlite" | "postgresql";

export interface Test {
  id: string;
  package: string;
  command: ["node" | "pnpm", ...string[]];
  database?: Database;
  database_version?: string;
  output_dirs?: string[];
}

interface LockedFile {
  path: string;
  sha256: string;
}

export interface BrowserAsset extends LockedFile {
  url: string;
}

export interface Manifest {
  schema: 1;
  profile: "baseline" | "candidate";
  node: string;
  pnpm: string;
  sources: Source[];
  packages: Package[];
  tests?: Test[];
  lockfile?: LockedFile;
  consumer_lockfile?: LockedFile & { tarballs: Record<string, string> };
  browser_assets?: BrowserAsset[];
  overrides?: Record<string, string>;
  allow_builds?: string[];
  postgresql?: string;
  timeout_ms?: number;
}

const id = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const name = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const version = /^\d+\.\d+\.\d+$/;
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const sha256 = /^[a-f0-9]{64}$/;
export const browserAssetFile = (index: number) => `.browser-asset-${index}`;

export function readJson(path: string) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function requireValue(valid: unknown, field: string): asserts valid {
  if (!valid) throw new IntegrationError(`Invalid manifest field: ${field}`);
}

function matches(value: unknown, pattern: RegExp) {
  return typeof value === "string" && pattern.test(value);
}

function parsedUrl(value: unknown) {
  try {
    return typeof value === "string" ? new URL(value) : undefined;
  } catch {
    return undefined;
  }
}

function safePath(path: unknown, allowRoot = false): boolean {
  return (allowRoot && path === ".") ||
    (typeof path === "string" && path.split("/").every(part => id.test(part)));
}

function unique(values: string[], field: string) {
  requireValue(new Set(values).size === values.length, `duplicate ${field}`);
}

export function readManifest(path: string): Manifest {
  let manifest: unknown;
  try {
    manifest = readJson(path);
  } catch {
    throw new IntegrationError("Cannot read integration manifest JSON");
  }

  return validateManifest(manifest);
}

export function pathKey(path: string) {
  return path.normalize("NFC").toLowerCase();
}

export function validateManifest(value: unknown): Manifest {
  const manifest = value as Manifest;
  requireValue(manifest?.schema === 1, "schema");
  requireValue(["baseline", "candidate"].includes(manifest.profile), "profile");
  requireValue(matches(manifest.node, version) && matches(manifest.pnpm, version), "node/pnpm versions");
  requireValue(Array.isArray(manifest.sources) && manifest.sources.length, "sources");
  requireValue(Array.isArray(manifest.packages) && manifest.packages.length, "packages");

  for (const source of manifest.sources) {
    requireValue(matches(source?.id, id) && safePath(source.path) &&
      !["toolchain", "packages", "lockfile", "complete"].includes(source.id), "source id/path");
    requireValue(typeof source.checkout === "string" && source.checkout.length, "source checkout");
    requireValue(matches(source.ref, /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/), "source ref");
    requireValue(source.sha === undefined || matches(source.sha, sha), "source sha");
    requireValue(source.exclude === undefined ||
      (Array.isArray(source.exclude) && source.exclude.every(path => safePath(path))), "source exclusions");
    requireValue(!["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml", "integration.json",
      "report.json", "report.md", "node_modules", "artifacts", "pnpmfile.cjs"].includes(pathKey(source.path.split("/")[0])),
      "reserved source path");
  }
  unique(manifest.sources.map(source => source.id), "source id");
  for (const source of manifest.sources) {
    const path = pathKey(source.path);
    requireValue(!manifest.sources.some(other => other !== source &&
      (pathKey(other.path) === path || path.startsWith(pathKey(other.path) + "/"))), "overlapping source paths");
  }

  for (const pkg of manifest.packages) {
    requireValue(matches(pkg?.name, name) && safePath(pkg.path, true), "package name/path");
    requireValue(manifest.sources.some(source => source.id === pkg.source), "package source");
    requireValue(pkg.build === undefined || matches(pkg.build, /^[a-zA-Z0-9][a-zA-Z0-9:._-]*$/), "package build");
    requireValue(pkg.pack === undefined || typeof pkg.pack === "boolean", "package pack");
    if (pkg.browser_smoke !== undefined) {
      requireValue(pkg.pack && Array.isArray(pkg.browser_smoke) && pkg.browser_smoke.length &&
        pkg.browser_smoke.every(entry => typeof entry === "string" &&
          (entry === "." || (entry.startsWith("./") && safePath(entry.slice(2))))), "package browser_smoke");
      unique(pkg.browser_smoke, "browser entrypoint");
    }
  }
  unique(manifest.packages.map(pkg => pkg.name), "package name");
  unique(manifest.packages.map(pkg => pathKey(`${pkg.source}/${pkg.path}`)), "package path");
  const prefixes = new Map<string, string>();
  const sourcePaths = new Map(manifest.sources.map(source => [source.id, source.path]));
  for (const path of [...sourcePaths.values(), ...manifest.packages.map(pkg =>
    pkg.path === "." ? sourcePaths.get(pkg.source) : sourcePaths.get(pkg.source) + "/" + pkg.path)]) {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      const key = pathKey(prefix);
      requireValue(!prefixes.has(key) || prefixes.get(key) === prefix, "case-aliased workspace paths");
      prefixes.set(key, prefix);
    }
  }

  for (const [field, lock] of [["lockfile", manifest.lockfile], ["consumer_lockfile", manifest.consumer_lockfile]] as const) {
    if (lock === undefined) continue;
    requireValue(typeof lock?.path === "string" && lock.path.length && matches(lock.sha256, sha256), `${field} path/digest`);
  }
  if (manifest.consumer_lockfile !== undefined) {
    const { tarballs } = manifest.consumer_lockfile;
    const packed = manifest.packages.filter(pkg => pkg.pack);
    requireValue(tarballs && typeof tarballs === "object" && !Array.isArray(tarballs) &&
      packed.length === Object.keys(tarballs).length && packed.length &&
      packed.every(pkg => Object.hasOwn(tarballs, pkg.name) && matches(tarballs[pkg.name], sha256)), "consumer_lockfile tarballs");
  }
  if (manifest.browser_assets !== undefined) {
    requireValue(Array.isArray(manifest.browser_assets) && manifest.packages.some(pkg => pkg.browser_smoke), "browser_assets");
    for (const asset of manifest.browser_assets) {
      requireValue(typeof asset?.path === "string" && asset.path.length && matches(asset.sha256, sha256),
        "browser asset path/digest");
      const url = parsedUrl(asset.url);
      requireValue(url && url.protocol === "https:" && url.href === asset.url && !url.username && !url.password && !url.hash,
        "browser asset URL");
    }
    unique(manifest.browser_assets.map(asset => asset.url), "browser asset URL");
  }
  if (manifest.allow_builds !== undefined) {
    requireValue(Array.isArray(manifest.allow_builds) &&
      manifest.allow_builds.every(value => matches(value, name)), "allow_builds");
  }
  if (manifest.overrides !== undefined) {
    requireValue(manifest.overrides !== null && typeof manifest.overrides === "object" &&
      !Array.isArray(manifest.overrides), "overrides");
    for (const [dependency, pinned] of Object.entries(manifest.overrides)) {
      requireValue(matches(dependency, name) && matches(pinned, version), "override name/version");
    }
  }
  requireValue(manifest.postgresql === undefined || matches(manifest.postgresql, /^\d+\.\d+(?:\.\d+)?$/), "postgresql");
  requireValue(manifest.timeout_ms === undefined ||
    (Number.isInteger(manifest.timeout_ms) && manifest.timeout_ms >= 100 && manifest.timeout_ms <= 86_400_000), "timeout_ms");
  if (manifest.tests !== undefined) requireValue(Array.isArray(manifest.tests), "tests");
  for (const test of manifest.tests ?? []) {
    requireValue(matches(test?.id, id) && manifest.packages.some(pkg => pkg.name === test.package) &&
      !["inputs", "toolchain", "packages", "build-evidence", "complete", "selection"].includes(test.id), "test id/package");
    requireValue(Array.isArray(test.command) && ["node", "pnpm"].includes(test.command[0]) &&
      test.command.length > 1 && test.command.every(arg => typeof arg === "string" && !arg.includes("\0")), "test command");
    requireValue([undefined, "none", "sqlite", "postgresql"].includes(test.database), "test database");
    requireValue(test.database !== "postgresql" || manifest.postgresql, "postgresql version for test");
    requireValue(test.database_version === undefined || (test.database === "sqlite" &&
      matches(test.database_version, version)), "SQLite test database_version");
    if (test.output_dirs !== undefined) {
      requireValue(Array.isArray(test.output_dirs) && test.output_dirs.length && test.output_dirs.every(path =>
        safePath(path) && !path.split("/").some(part => ["node_modules", "package.json", "pnpm-lock.yaml",
          "pnpm-workspace.yaml", "pnpmfile.cjs"].includes(pathKey(part)))), "test output_dirs");
      unique(test.output_dirs.map(pathKey), "test output directory");
    }
  }
  unique((manifest.tests ?? []).map(test => test.id), "test id");
  return manifest;
}

export const isWithin = (root: string, path: string) => path === root || path.startsWith(root + "/");

export function packagePath(root: string, manifest: Manifest, pkg: Package) {
  return resolve(root, manifest.sources.find(source => source.id === pkg.source).path, pkg.path);
}
