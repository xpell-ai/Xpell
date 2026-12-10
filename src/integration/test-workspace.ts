import { cpSync, existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { isWithin, type Manifest, type Package, type Test } from "./manifest.js";
import { canonical, digest, fingerprint, guardRootPaths, installedFingerprint, required, verifySourceLinks } from "./provenance.js";
import { failure, IntegrationError, Runner } from "./runner.js";

const rootFiles = ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"];
const managerDirectories = [".npm-cache", ".pnpm-store", ".cache", ".config", ".data"];

export async function inTestCopy(
  root: string,
  manifest: Manifest,
  member: Package,
  memberPath: string,
  outputs: NonNullable<Test["output_dirs"]>,
  build: { tree: string; installed: string },
  runner: Runner,
  action: (runner: Runner, cwd: string) => Promise<void>,
) {
  const copy = realpathSync(mkdtempSync(join(tmpdir(), "xpell-test-")));
  let problem: IntegrationError | undefined;
  try {
    required(!isWithin(root, copy), "Test workspace must be outside the build workspace.");
    const fixedFiles = new Map(rootFiles.map(file => [file, digest(join(root, file))]));
    const containers = new Map<string, Set<string>>();
    containers.set(".", new Set([...rootFiles, "node_modules", ...managerDirectories]));
    for (const source of manifest.sources) {
      for (let path = source.path; path !== "."; path = dirname(path)) {
        const parent = dirname(path);
        const children = containers.get(parent) ?? new Set<string>();
        children.add(basename(path));
        containers.set(parent, children);
      }
    }
    cpSync(root, copy, {
      recursive: true, verbatimSymlinks: true,
      filter: file => file === root || containers.get(".").has(relative(root, file).split("/")[0]) &&
        !managerDirectories.includes(relative(root, file).split("/")[0]),
    });

    function snapshot() {
      guardRootPaths(copy);
      for (const [path, children] of containers) {
        const directory = join(copy, path);
        canonical(copy, directory, "directory");
        required(readdirSync(directory).every(name => children.has(name)), "Unexpected file outside test sources.");
      }
      for (const [file, expected] of fixedFiles) {
        const path = join(copy, file);
        canonical(copy, path, "file");
        required(digest(path) === expected, "Isolated test changed workspace configuration or lock.");
      }
      const installed = new Set<string>();
      if (existsSync(join(copy, "node_modules"))) installed.add(join(copy, "node_modules"));
      const sources = verifySourceLinks(copy, manifest, installed);
      required(installedFingerprint(copy, installed) === build.installed, "Isolated test changed installed dependencies.");
      return sources;
    }

    const before = snapshot();
    required(fingerprint(before) === build.tree, "Test copy does not match the verified build.");
    const memberRelative = relative(root, memberPath);
    const cwd = join(copy, memberRelative);
    const allowed = outputs.map(dir => join(memberRelative, dir));
    try {
      await action(new Runner(copy, runner.signal, runner.timeout), cwd);
    } catch (error) {
      problem = failure(error);
    }
    try {
      const after = snapshot();
      for (const entry of new Set([...Object.keys(before), ...Object.keys(after)])) {
        required(before[entry] === after[entry] || allowed.some(dir => isWithin(dir, entry)),
          `Isolated test changed files outside output_dirs for ${member.name}.`);
      }
      for (const dir of allowed) {
        const entry = after[dir];
        required(!entry || entry.startsWith("directory:"), "Isolated test output must be a directory.");
      }
    } catch (error) {
      const message = failure(error).message;
      problem = new IntegrationError(problem ? `${message} · ${problem.message}` : message,
        "configuration", problem?.cleanup, problem?.interrupted);
    }
  } catch (error) {
    problem = failure(error);
  } finally {
    try {
      rmSync(copy, { recursive: true, force: true });
    } catch {
      const cleanup = [problem?.cleanup, "Could not remove isolated test workspace"].filter(Boolean).join(" · ");
      problem = new IntegrationError(problem?.message ?? "Isolated test cleanup failed",
        problem?.kind ?? "infrastructure", cleanup, problem?.interrupted);
    }
  }
  if (problem) throw problem;
}
