import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readlinkSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { isWithin, Manifest, Package, packagePath, readJson, readManifest } from "./manifest.js";
import { commandEnvironment, IntegrationError, run, withinDatabase } from "./runner.js";

type Stage = "prepare" | "lock" | "build" | "test" | "pack";
type Status = "passed" | "failed";

interface Step {
  stage: Stage;
  id: string;
  status: Status;
  kind?: IntegrationError["kind"];
  detail?: string;
}

interface State {
  manifest: Manifest;
  revisions: Record<string, string>;
  lock_sha256?: string;
  pack_lock_sha256?: string;
  tarballs?: Record<string, { file: string; sha256: string }>;
  steps: Step[];
}

interface PackageJson {
  name: string;
  private?: boolean;
  version?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface Member {
  pkg: Package;
  path: string;
  metadata: PackageJson;
  local: Map<string, Member>;
}

const stateFile = "integration.json";
const lockFile = "pnpm-lock.yaml";
const workspaceFile = "pnpm-workspace.yaml";
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function writeAtomic(path: string, contents: string) {
  const temporary = path + "." + randomUUID();
  try {
    writeFileSync(temporary, contents, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function writeJson(path: string, value: unknown) {
  writeAtomic(path, JSON.stringify(value, null, 2) + "\n");
}

function required(condition: unknown, message: string): asserts condition {
  if (!condition) throw new IntegrationError(message);
}

function config(root: string, manifest: Manifest, dirs: string[], overrides = manifest.overrides) {
  const allowBuilds = Object.fromEntries((manifest.allow_builds ?? []).map(pkg => [pkg, true]));
  // A JSON object is also valid YAML.
  writeFileSync(join(root, workspaceFile), JSON.stringify({
    packages: dirs,
    overrides,
    allowBuilds,
    linkWorkspacePackages: false,
    verifyDepsBeforeRun: false,
    disallowWorkspaceCycles: true,
    engineStrict: true,
  }, null, 2) + "\n");
  writeJson(join(root, "package.json"), {
    private: true,
    engines: { node: manifest.node, pnpm: manifest.pnpm },
  });
}

function verifyToolchain(manifest: Manifest, root: string, env: NodeJS.ProcessEnv) {
  const node = run("node", ["--version"], root, env, "Node.js version check", "pipe");
  const pnpm = run("pnpm", ["--version"], root, env, "pnpm version check", "pipe");
  if (node !== `v${manifest.node}` || process.version !== node || pnpm !== manifest.pnpm) {
    throw new IntegrationError(
      `Toolchain mismatch (need Node ${manifest.node} and pnpm ${manifest.pnpm})`, "infrastructure",
    );
  }
}

function dependencies(metadata: PackageJson) {
  return [metadata.dependencies, metadata.devDependencies, metadata.optionalDependencies, metadata.peerDependencies]
    .flatMap(section => Object.entries(section ?? {}));
}

function workspacePackages(root: string, manifest: Manifest) {
  const members = new Map<string, Member>();
  for (const pkg of manifest.packages) {
    const path = packagePath(root, manifest, pkg);
    required(existsSync(join(path, "package.json")), `Missing package.json for ${pkg.name}`);
    required(realpathSync(path) === path && realpathSync(join(path, "package.json")) === join(path, "package.json"),
      `Workspace package path uses a symlink: ${pkg.name}`);
    const metadata = readJson(join(path, "package.json")) as PackageJson;
    required(metadata.name === pkg.name, `Unexpected package name for ${pkg.name}`);
    required(!pkg.build || metadata.scripts?.[pkg.build], `Missing build script for ${pkg.name}`);
    required(!pkg.pack || (!metadata.private && metadata.version), `Package cannot be packed: ${pkg.name}`);
    members.set(pkg.name, { pkg, path, metadata, local: new Map() });
  }

  for (const member of members.values()) {
    for (const [dependency, spec] of dependencies(member.metadata)) {
      const target = members.get(dependency);
      if (!target && !spec.startsWith("workspace:")) continue;
      required(target && spec.startsWith("workspace:") && !Object.hasOwn(manifest.overrides ?? {}, dependency),
        `Explicit workspace dependency required for ${member.pkg.name} -> ${dependency}`);
      const range = spec.slice("workspace:".length);
      required(range === "*" || range === "^" || range === "~" || /^[~^]?\d/.test(range),
        `Use a workspace version range for ${member.pkg.name} -> ${dependency}`);
      member.local.set(dependency, target);
    }
  }

  const ordered = new Set<Member>();
  const visiting = new Set<Member>();
  function visit(member: Member) {
    if (ordered.has(member)) return;
    required(!visiting.has(member), `Workspace dependency cycle at ${member.pkg.name}`);
    visiting.add(member);
    for (const dependency of member.local.values()) visit(dependency);
    visiting.delete(member);
    ordered.add(member);
  }
  for (const member of members.values()) visit(member);
  return [...ordered];
}

function verifyLocalLinks(members: Member[]) {
  for (const member of members) {
    for (const [name, target] of member.local) {
      const installed = join(member.path, "node_modules", name);
      required(existsSync(installed) && realpathSync(installed) === target.path,
        `Expected local link missing: ${member.pkg.name} -> ${name}`);
    }
  }
}

function verifySourceLinks(source: string, dir = source) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) verifySourceLinks(source, path);
    if (entry.isSymbolicLink()) {
      const target = readlinkSync(path);
      required(!target.startsWith("/") && isWithin(source, resolve(dir, target)),
        "Source contains a symlink outside its export.");
    }
  }
}

function materialize(root: string, source: Manifest["sources"][number], env: NodeJS.ProcessEnv) {
  const checkout = realpathSync(source.checkout);
  const gitRoot = run("git", ["rev-parse", "--show-toplevel"], checkout, env, "Git checkout", "pipe");
  required(realpathSync(gitRoot) === checkout && !isWithin(checkout, root),
    `Source must be a checkout outside this workspace: ${source.id}`);
  const revision = run("git", ["rev-parse", "--verify", "--end-of-options", source.ref + "^{commit}"],
    checkout, env, "Git ref resolution", "pipe");
  required(!source.sha || revision === source.sha, `Pinned revision mismatch for ${source.id}`);
  required(!run("git", ["ls-tree", "-r", "--format=%(objectmode)", revision], checkout, env, "Git tree inspection", "pipe")
    .split("\n").includes("160000"), `Source contains Git submodules: ${source.id}`);

  const destination = join(root, source.path);
  mkdirSync(destination, { recursive: true });
  required(isWithin(root, realpathSync(destination)), `Source path escapes workspace: ${source.id}`);
  const archive = join(root, ".source.tar");
  try {
    const fd = openSync(archive, "wx", 0o600);
    try {
      run("git", ["archive", "--format=tar", revision], checkout, env, "Git source export", fd);
    } finally {
      closeSync(fd);
    }
    run("tar", ["-xf", archive, "-C", destination], root, env, "Git source extraction");
    for (const exclusion of source.exclude ?? []) {
      const path = join(destination, exclusion);
      required(dirname(path) === realpathSync(dirname(path)), "Source exclusion uses a symlink parent.");
      lstatSync(path);
      rmSync(path, { recursive: true });
    }
    verifySourceLinks(destination);
  } finally {
    rmSync(archive, { force: true });
  }
  return revision;
}

class Workspace {
  readonly env: NodeJS.ProcessEnv;

  constructor(readonly root: string, readonly state: State) {
    this.env = commandEnvironment(root);
  }

  save() {
    writeJson(join(this.root, stateFile), this.state);
  }

  step(stage: Stage, id: string, action: () => void) {
    try {
      action();
      this.state.steps.push({ stage, id, status: "passed" });
    } catch (error) {
      const kind = error instanceof IntegrationError ? error.kind : "configuration";
      const detail = error instanceof IntegrationError ? error.message : "Invalid input or filesystem operation";
      this.state.steps.push({ stage, id, status: "failed", kind, detail });
      throw new IntegrationError(`${stage}/${id}: ${detail}`, kind);
    } finally {
      this.save();
    }
  }

  pnpm(args: string[], cwd: string, label: string) {
    run("pnpm", args, cwd, this.env, label);
  }

  lockPath() {
    return join(this.root, lockFile);
  }

  requireLock() {
    required(this.state.lock_sha256 && existsSync(this.lockPath()) &&
      this.state.lock_sha256 === digest(this.lockPath()), "Missing or changed lockfile. Use a fresh prepare or lock.");
  }

  requireBuild() {
    this.requireLock();
    const build = this.state.steps.filter(step => step.stage === "build").at(-1);
    required(build?.id === "complete" && build.status === "passed", "A successful build is required.");
  }

  run(stage: Exclude<Stage, "prepare">) {
    const guard = join(this.root, ".integration-busy");
    try {
      mkdirSync(guard);
    } catch {
      throw new IntegrationError("Workspace is busy or cannot be locked.", "infrastructure");
    }

    try {
      Object.assign(this.state, readJson(join(this.root, stateFile)));
      const { manifest } = this.state;
      this.step(stage, "toolchain", () => {
        const prepared = this.state.steps.find(step => step.stage === "prepare" && step.id === "complete");
        required(prepared?.status === "passed", "Workspace preparation did not complete.");
        verifyToolchain(manifest, this.root, this.env);
      });
      let members: Member[];
      this.step(stage, "packages", () => { members = workspacePackages(this.root, manifest); });

      if (stage === "lock") {
        this.step(stage, "resolve", () => {
          required(!existsSync(this.lockPath()) && !this.state.lock_sha256, "Workspace lock is already pinned.");
          try {
            this.pnpm(["install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile"],
              this.root, "Dependency resolution");
            this.state.lock_sha256 = digest(this.lockPath());
          } catch (error) {
            rmSync(this.lockPath(), { force: true });
            throw error;
          }
        });
      } else if (stage === "build") {
        this.step(stage, "install", () => {
          this.requireLock();
          this.pnpm(["install", "--frozen-lockfile"], this.root, "Frozen install");
          this.requireLock();
        });
        this.step(stage, "local-links", () => verifyLocalLinks(members));
        for (const member of members) {
          if (!member.pkg.build) continue;
          this.step(stage, member.pkg.name, () => this.pnpm(["run", member.pkg.build], member.path, "Build script"));
        }
        this.step(stage, "verify", () => {
          this.requireLock();
          verifyLocalLinks(members);
        });
      } else {
        this.step(stage, "build-evidence", () => {
          this.requireBuild();
          verifyLocalLinks(members);
        });
        if (stage === "test") this.test(members);
        else this.pack(members);
      }
      this.step(stage, "complete", () => {});
    } finally {
      try {
        this.report();
      } finally {
        rmSync(guard, { recursive: true });
      }
    }
  }

  test(members: Member[]) {
    const tests = this.state.manifest.tests ?? [];
    this.step("test", "selection", () => required(tests.length, "Manifest has no test commands."));
    const failures: IntegrationError[] = [];
    for (const test of tests) {
      const member = members.find(item => item.pkg.name === test.package);
      try {
        this.step("test", test.id, () => {
          withinDatabase(this.root, test.database ?? "none", this.state.manifest.postgresql, this.env, env => {
            const [executable, ...args] = test.command;
            run(executable, args, member.path, env, "Test command");
          });
        });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
  }

  pack(members: Member[]) {
    const packed = members.filter(member => member.pkg.pack);
    const base = join(this.root, "artifacts");
    this.step("pack", "prepare", () => {
      required(packed.length, "No packages selected for packing.");
      for (const member of packed) {
        for (const name of member.local.keys()) {
          const runtime = member.metadata.dependencies?.[name] ?? member.metadata.optionalDependencies?.[name] ??
            member.metadata.peerDependencies?.[name];
          required(!runtime || packed.some(item => item.pkg.name === name),
            `Local runtime dependency also needs packing: ${member.pkg.name} -> ${name}`);
        }
      }
      mkdirSync(base, { recursive: true });
    });

    const attempt = mkdtempSync(join(base, "pack-"));
    const consumer = join(attempt, "consumer");
    mkdirSync(consumer);
    const artifacts: NonNullable<State["tarballs"]> = Object.create(null);
    const tarballSpecs: Record<string, string> = Object.create(null);
    const packedManifests = new Map<string, string>();
    this.state.tarballs = undefined;
    this.state.pack_lock_sha256 = undefined;
    for (const [index, member] of packed.entries()) {
      this.step("pack", member.pkg.name, () => {
        const destination = join(attempt, String(index));
        mkdirSync(destination);
        this.pnpm(["pack", "--pack-destination", destination], member.path, "pnpm pack");
        const files = readdirSync(destination);
        required(files.length === 1 && /^[a-zA-Z0-9._-]+\.tgz$/.test(files[0]), "Expected one tarball.");
        const path = join(destination, files[0]);
        const packedManifest = run("tar", ["-xOf", path, "package/package.json"], destination, this.env,
          "Packed package metadata", "pipe");
        artifacts[member.pkg.name] = { file: relative(this.root, path), sha256: digest(path) };
        tarballSpecs[member.pkg.name] = "file:" + relative(consumer, path);
        packedManifests.set(member.pkg.name, packedManifest);
      });
    }
    this.state.tarballs = artifacts;
    this.step("pack", "clean-install", () => {
      config(consumer, this.state.manifest, [], { ...this.state.manifest.overrides, ...tarballSpecs });
      // An empty nested workspace prevents pnpm from using the parent workspace lock or packages.
      writeJson(join(consumer, "package.json"), {
        private: true, engines: { node: this.state.manifest.node, pnpm: this.state.manifest.pnpm },
        dependencies: tarballSpecs,
      });
      this.pnpm(["install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile"],
        consumer, "Tarball dependency resolution");
      const packedLock = join(consumer, lockFile);
      this.state.pack_lock_sha256 = digest(packedLock);
      this.pnpm(["install", "--frozen-lockfile"], consumer, "Clean tarball install");
      required(digest(packedLock) === this.state.pack_lock_sha256, "Tarball install changed its lockfile.");
      for (const member of packed) {
        const path = realpathSync(join(consumer, "node_modules", member.pkg.name));
        required(isWithin(join(consumer, "node_modules"), path), `Tarball resolved outside clean install: ${member.pkg.name}`);
        const packageJson = readFileSync(join(path, "package.json"), "utf8").trim();
        const metadata = JSON.parse(packageJson) as PackageJson;
        required(metadata.name === member.pkg.name && metadata.version === member.metadata.version &&
          packageJson === packedManifests.get(member.pkg.name) &&
          !dependencies(metadata).some(([, spec]) => spec.startsWith("workspace:")),
          `Invalid installed tarball: ${member.pkg.name}`);
        for (const name of member.local.keys()) {
          if (!metadata.dependencies?.[name] && !metadata.optionalDependencies?.[name] && !metadata.peerDependencies?.[name]) continue;
          // Check from the packed consumer's context, including pnpm peer-specific installs.
          const paths = createRequire(join(path, "package.json")).resolve.paths(name) ?? [];
          const resolved = paths.map(dir => join(dir, name, "package.json")).find(existsSync);
          required(resolved && isWithin(join(consumer, "node_modules"), realpathSync(resolved)) &&
            readFileSync(resolved, "utf8").trim() === packedManifests.get(name),
            `Packed local dependency mismatch: ${member.pkg.name} -> ${name}`);
        }
      }
    });
  }

  report(baseline?: State) {
    const { manifest, revisions, lock_sha256, pack_lock_sha256, tarballs } = this.state;
    required(!baseline || baseline.manifest.profile === "baseline", "Comparison requires a baseline workspace.");
    const comparable = baseline?.manifest.node === manifest.node && baseline?.manifest.pnpm === manifest.pnpm;
    const current = new Map(this.state.steps.map(step => [`${step.stage}/${step.id}`, step]));
    const previous = new Map(baseline?.steps.map(step => [`${step.stage}/${step.id}`, step]));
    const steps = Array.from(current.values(), step => {
      const match = previous.get(`${step.stage}/${step.id}`);
      let comparison: string | undefined;
      if (step.status === "failed") {
        if (step.kind === "infrastructure") comparison = "infrastructure blocker";
        else if (step.kind === "configuration") comparison = "configuration blocker";
        else if (baseline) {
          if (!comparable) comparison = "baseline toolchain differs";
          else if (match?.status === "passed") comparison = "candidate failure after baseline pass";
          else if (match?.kind === "command") comparison = "also failed in baseline";
          else comparison = "baseline result unavailable";
        }
      }
      return { ...step, comparison };
    });
    const data = { schema: 1, profile: manifest.profile, node: manifest.node, pnpm: manifest.pnpm,
      platform: process.platform, arch: process.arch, node_abi: process.versions.modules,
      postgresql: manifest.postgresql, revisions, lock_sha256, pack_lock_sha256, tarballs,
      exclusions: Object.fromEntries(manifest.sources.filter(source => source.exclude?.length)
        .map(source => [source.id, source.exclude])),
      compared_to: baseline && { revisions: baseline.revisions, lock_sha256: baseline.lock_sha256 },
      steps, attempts: this.state.steps };
    writeJson(join(this.root, "report.json"), data);
    const text = [
      `# Integration workspace — ${data.profile}`, "",
      `Node ${data.node} (ABI ${data.node_abi}) · pnpm ${data.pnpm} · ${data.platform}/${data.arch}`, "",
      ...Object.entries(revisions).map(([id, sha]) => `- ${id} \`${sha}\``),
      ...Object.entries(data.exclusions).map(([id, exclusions]) => `- ${id} export omits ${exclusions.join(", ")}`),
      "", `Workspace lock SHA-256: ${lock_sha256 ?? "unavailable"}`,
      ...(baseline ? [`Baseline lock SHA-256: ${baseline.lock_sha256 ?? "unavailable"}`] : []),
      `Tarball install lock SHA-256: ${pack_lock_sha256 ?? "unavailable"}`,
      ...Object.entries(tarballs ?? {}).map(([name, entry]) => `- ${name} \`${entry.sha256}\``), "",
      "| Stage / check | Status | Detail |", "| --- | --- | --- |",
      ...steps.map(step => `| ${step.stage}/${step.id} | ${step.status} | ${[step.detail, step.comparison].filter(Boolean).join(" · ")} |`),
      "",
    ];
    writeAtomic(join(this.root, "report.md"), text.join("\n"));
  }
}

export function prepare(path: string) {
  const manifest = readManifest(path);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "xpell-integration-")));
  chmodSync(root, 0o700);
  console.log(root);
  const manifestDir = dirname(resolve(path));
  const workspace = new Workspace(root, { manifest, revisions: Object.create(null), steps: [] });
  try {
    workspace.step("prepare", "toolchain", () => verifyToolchain(manifest, root, workspace.env));
    for (const source of manifest.sources) {
      workspace.step("prepare", source.id, () => {
        workspace.state.revisions[source.id] = materialize(root, {
          ...source, checkout: resolve(manifestDir, source.checkout),
        }, workspace.env);
      });
    }
    workspace.step("prepare", "packages", () => {
      const members = workspacePackages(root, manifest);
      config(root, manifest, members.map(member => relative(root, member.path)));
    });
    if (manifest.lockfile) {
      workspace.step("prepare", "lockfile", () => {
        const supplied = resolve(manifestDir, manifest.lockfile.path);
        required(digest(supplied) === manifest.lockfile.sha256, "Input lockfile SHA-256 mismatch.");
        copyFileSync(supplied, workspace.lockPath());
        workspace.state.lock_sha256 = digest(workspace.lockPath());
        required(workspace.state.lock_sha256 === manifest.lockfile.sha256, "Copied lockfile SHA-256 mismatch.");
      });
    }
    workspace.step("prepare", "complete", () => {});
  } finally {
    workspace.report();
  }
}

export function openWorkspace(path: string) {
  try {
    const root = realpathSync(path);
    const marker = join(root, stateFile);
    required(realpathSync(marker) === marker, "Invalid integration workspace marker.");
    const state = readJson(marker) as State;
    required(state.manifest.schema === 1 && Array.isArray(state.steps), "Invalid integration workspace marker.");
    return new Workspace(root, state);
  } catch {
    throw new IntegrationError("Cannot open integration workspace.");
  }
}
