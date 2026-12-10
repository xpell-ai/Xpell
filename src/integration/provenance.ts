import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { isWithin, pathKey, type Manifest } from "./manifest.js";
import { IntegrationError } from "./runner.js";

export function required(condition: unknown, message: string): asserts condition {
  if (!condition) throw new IntegrationError(message);
}

export const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
export const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function entryExists(path: string) {
  return Boolean(lstatSync(path, { throwIfNoEntry: false }));
}

export function canonical(root: string, path: string, type: "file" | "directory") {
  required(isWithin(root, path), "Path escapes the integration workspace.");
  let parent = root;
  const parts = relative(root, path).split("/").filter(Boolean);
  for (const [index, part] of parts.entries()) {
    const current = join(parent, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    const file = index === parts.length - 1 && type === "file";
    required(entry && (file ? entry.isFile() && entry.nlink === 1 : entry.isDirectory()) &&
      readdirSync(parent).includes(part), "Workspace path is missing, aliased, or has the wrong type.");
    parent = current;
  }
  required(realpathSync(path) === path, "Workspace path is not canonical.");
  return lstatSync(path);
}

export function guardRootPaths(root: string) {
  for (const path of [".npmrc", ".npm-user-config", ".npm-global-config", ".pnpmfile.cjs", "pnpmfile.cjs"]) {
    required(!entryExists(join(root, path)), "Unexpected package manager configuration. Prepare a fresh workspace.");
  }
  for (const path of ["node_modules", "artifacts", ".npm-cache", ".pnpm-store", ".cache", ".config", ".data"]) {
    if (entryExists(join(root, path))) canonical(root, join(root, path), "directory");
  }
}

export function verifySourceLinks(root: string, manifest: Manifest, installed?: Set<string>) {
  const inventory: Record<string, string> = Object.create(null);
  const sources = new Set<string>();
  for (const source of manifest.sources) {
    const path = join(root, source.path);
    const stat = canonical(root, path, "directory");
    const identity = `${stat.dev}:${stat.ino}`;
    required(!sources.has(identity), "Source directories alias one another.");
    sources.add(identity);
    walk(path, path);
  }
  return inventory;

  function walk(source: string, dir: string) {
    const keys = new Set<string>();
    for (const name of readdirSync(dir).sort()) {
      const key = pathKey(name);
      required(!keys.has(key), "Source contains case-aliased entries.");
      keys.add(key);
      const path = join(dir, name);
      const entry = lstatSync(path);
      if (key === "node_modules") {
        required(installed && name === "node_modules" && entry.isDirectory(),
          "Source contains an unexpected node_modules path.");
        installed.add(path);
        continue;
      }
      const mode = entry.mode & 0o777;
      const pathFromRoot = relative(root, path);
      if (entry.isDirectory()) {
        inventory[pathFromRoot] = `directory:${mode}`;
        walk(source, path);
      } else if (entry.isFile()) {
        required(entry.nlink === 1, "Source contains a hard-linked file.");
        inventory[pathFromRoot] = `file:${mode}:${digest(path)}`;
      } else if (entry.isSymbolicLink()) {
        const target = readlinkSync(path);
        required(!target.startsWith("/") && isWithin(source, resolve(dir, target)) &&
          existsSync(path) && isWithin(source, realpathSync(path)), "Source contains an escaping or unresolved symlink.");
        inventory[pathFromRoot] = `symlink:${target}`;
      } else {
        throw new IntegrationError("Source contains an unsupported filesystem entry.");
      }
    }
  }
}

export type Inventory = ReturnType<typeof verifySourceLinks>;

export function installedFingerprint(root: string, paths: Set<string>) {
  const hash = createHash("sha256");
  for (const path of [...paths].sort()) walk(path);
  return hash.digest("hex");

  function walk(path: string) {
    const entry = lstatSync(path);
    hash.update(JSON.stringify([relative(root, path), entry.mode]));
    if (entry.isDirectory()) {
      for (const name of readdirSync(path).sort()) walk(join(path, name));
    } else if (entry.isFile()) {
      hash.update(digest(path));
    } else if (entry.isSymbolicLink()) {
      const target = readlinkSync(path);
      required(!target.startsWith("/") && isWithin(root, resolve(dirname(path), target)) &&
        existsSync(path) && isWithin(root, realpathSync(path)), "Installed dependency link escapes the workspace or is unresolved.");
      hash.update(JSON.stringify(target));
    } else {
      throw new IntegrationError("Installed dependency contains an unsupported filesystem entry.");
    }
  }
}

export function generatedPaths(prepared: Inventory, current: Inventory) {
  for (const [path, expected] of Object.entries(prepared)) {
    required(current[path] === expected, "Prepared source changed. Prepare a fresh workspace from the pinned commits.");
  }
  return Object.keys(current).filter(path => !Object.hasOwn(prepared, path));
}

export function clearGenerated(root: string, paths: string[]) {
  // Check the tree before calling this. Remove each known generated entry from its canonical parent.
  for (const path of [...paths].sort((a, b) => b.split("/").length - a.split("/").length)) {
    const destination = resolve(root, path);
    canonical(root, dirname(destination), "directory");
    rmSync(destination, { recursive: lstatSync(destination).isDirectory() });
  }
}
