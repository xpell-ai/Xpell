import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import semver from "semver";
import { parse as parseYaml } from "yaml";
import {
  chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { compare, definition, execution, latestSteps, pnpmScript, sourceDeltas,
  type Check, type Execution, type Stage, type Step } from "./evidence.js";
import { browserAssetFile, isWithin, Manifest, Package, packagePath, pathKey, readJson,
  readManifest, validateManifest } from "./manifest.js";
import { canonical, clearGenerated, digest, fingerprint, generatedPaths, guardRootPaths, installedFingerprint, required,
  verifySourceLinks, type Inventory } from "./provenance.js";
import { checkInterrupted, failure, IntegrationError, Runner, withinDatabase } from "./runner.js";
import { inTestCopy } from "./test-workspace.js";

interface Prepared {
  root: string;
  manifest: string;
  revisions: string;
  configs: Record<string, string>;
  sources: Inventory;
}

interface State {
  manifest: Manifest;
  revisions: Record<string, string>;
  prepared?: Prepared;
  generated?: string[];
  build?: { lock: string; tree: string; installed: string; execution: Execution };
  lock_sha256?: string;
  pack_lock_sha256?: string;
  consumer?: { mode: "fresh" | "replay"; lock: string };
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
const consumerLock = ".consumer-lock.yaml";

function preparedConfigs(manifest: Manifest) {
  return [workspaceFile, "package.json", ...(manifest.consumer_lockfile ? [consumerLock] : []),
    ...(manifest.browser_assets ?? []).map((_, index) => browserAssetFile(index))];
}

const smokeEntrypoint = `
  import { realpathSync } from "node:fs";
  import { sep } from "node:path";
  import { fileURLToPath } from "node:url";
  const [name, installed] = process.argv.slice(1);
  const entry = await import.meta.resolve(name);
  if (!realpathSync(fileURLToPath(entry)).startsWith(installed + sep)) process.exit(1);
  await import(entry);
`;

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

function config(root: string, manifest: Manifest, dirs: string[], overrides = manifest.overrides, members: Member[] = []) {
  const allowBuilds = Object.fromEntries((manifest.allow_builds ?? []).map(pkg => [pkg, true]));
  const peers = members.flatMap(member => Object.entries(member.metadata.peerDependencies ?? {})
    .filter(([name, spec]) => member.local.has(name) && !spec.startsWith("workspace:"))
    .map(([name]) => ({ name, ownLink: [member.metadata.dependencies, member.metadata.devDependencies,
      member.metadata.optionalDependencies].some(section => Object.hasOwn(section ?? {}, name)) })));
  const dependencies = Object.fromEntries(peers.filter(peer => !peer.ownLink).map(peer => [peer.name, "workspace:*"]));
  // A JSON object is also valid YAML.
  writeFileSync(join(root, workspaceFile), JSON.stringify({
    packages: dirs,
    overrides,
    allowBuilds,
    linkWorkspacePackages: peers.length > 0,
    verifyDepsBeforeRun: false,
    disallowWorkspaceCycles: true,
    engineStrict: true,
  }, null, 2) + "\n");
  writeJson(join(root, "package.json"), {
    private: true,
    engines: { node: manifest.node, pnpm: manifest.pnpm },
    ...(Object.keys(dependencies).length ? { dependencies } : {}),
  });
}

async function verifyToolchain(manifest: Manifest, root: string, runner: Runner) {
  const node = await runner.run("node", ["-p",
    "JSON.stringify([process.version,process.versions.modules,process.platform,process.arch])"], root,
    "Node.js version check", { stdout: "pipe" });
  const pnpm = await runner.run("pnpm", ["--version"], root, "pnpm version check", { stdout: "pipe" });
  if (node !== JSON.stringify([process.version, process.versions.modules, process.platform, process.arch]) ||
    process.versions.node !== manifest.node || pnpm !== manifest.pnpm) {
    throw new IntegrationError(
      `Toolchain mismatch (need Node ${manifest.node} and pnpm ${manifest.pnpm})`, "infrastructure",
    );
  }
  return execution(pnpm);
}

function dependencies(metadata: PackageJson) {
  return [metadata.dependencies, metadata.devDependencies, metadata.optionalDependencies, metadata.peerDependencies]
    .flatMap(section => Object.entries(section ?? {}));
}

function workspacePackages(root: string, manifest: Manifest) {
  const members = new Map<string, Member>();
  const directories = new Set<string>();
  for (const pkg of manifest.packages) {
    const path = packagePath(root, manifest, pkg);
    const stat = canonical(root, path, "directory");
    const identity = `${stat.dev}:${stat.ino}`;
    required(!directories.has(identity), `Package directories alias one another: ${pkg.name}`);
    directories.add(identity);
    canonical(root, join(path, "package.json"), "file");
    const metadata = readJson(join(path, "package.json")) as PackageJson;
    required(metadata.name === pkg.name, `Unexpected package name for ${pkg.name}`);
    required(!pkg.build || metadata.scripts?.[pkg.build], `Missing build script for ${pkg.name}`);
    required(!pkg.pack || (!metadata.private && metadata.version), `Package cannot be packed: ${pkg.name}`);
    members.set(pkg.name, { pkg, path, metadata, local: new Map() });
  }

  for (const member of members.values()) {
    for (const [section, entries] of Object.entries({
      dependencies: member.metadata.dependencies, devDependencies: member.metadata.devDependencies,
      optionalDependencies: member.metadata.optionalDependencies, peerDependencies: member.metadata.peerDependencies,
    })) {
      for (const [dependency, spec] of Object.entries(entries ?? {})) {
        const target = members.get(dependency);
        const workspace = spec.startsWith("workspace:");
        if (!target && !workspace) continue;
        required(target && (workspace || section === "peerDependencies") &&
          !Object.hasOwn(manifest.overrides ?? {}, dependency),
          `Explicit workspace dependency required for ${member.pkg.name} -> ${dependency}`);
        const range = workspace ? spec.slice("workspace:".length) : spec;
        const shorthand = workspace && ["*", "^", "~"].includes(range);
        required(shorthand || (semver.validRange(range) && semver.satisfies(target.metadata.version ?? "", range)),
          `Incompatible local ${section === "peerDependencies" ? "peer dependency" : "workspace dependency"}: ${member.pkg.name} -> ${dependency}`);
        member.local.set(dependency, target);
      }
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

function installedPackage(path: string, name: string) {
  return createRequire(join(path, "package.json")).resolve.paths(name)?.map(dir => join(dir, name))
    .find(dir => lstatSync(dir, { throwIfNoEntry: false }));
}

function verifyLocalLinks(members: Member[]) {
  for (const member of members) {
    for (const [name, target] of member.local) {
      const installed = installedPackage(member.path, name);
      required(installed && existsSync(installed) && realpathSync(installed) === target.path,
        `Expected local link missing: ${member.pkg.name} -> ${name}`);
    }
  }
}

function lockedPackages(path: string) {
  const data = parseYaml(readFileSync(path, "utf8"));
  required(data && typeof data.importers === "object", "Invalid workspace lockfile.");
  return Object.entries(data.packages ?? {}) as [string, { resolution?: { tarball?: string; integrity?: string } }][];
}

function verifySourceLock(path: string, manifest: Manifest) {
  for (const [entry] of lockedPackages(path)) {
    required(!manifest.packages.some(pkg => entry.replace(/^\//, "").startsWith(pkg.name + "@")),
      "Source lock includes a registry or archive resolution for a local workspace package.");
  }
}

function verifyConsumerLock(path: string, specs: Record<string, string>, workspaceNames: string[]) {
  const packages = lockedPackages(path);
  for (const [entry] of packages) {
    const name = workspaceNames.find(name => entry.startsWith(name + "@"));
    if (name) required(entry === name + "@" + specs[name], `Consumer lock substituted a local package: ${name}`);
  }
  for (const [name, spec] of Object.entries(specs)) {
    const pinned = packages.find(([entry]) => entry === name + "@" + spec)?.[1].resolution;
    const integrity = "sha512-" + createHash("sha512").update(readFileSync(resolve(dirname(path), spec.slice(5)))).digest("base64");
    required(pinned?.tarball === spec && pinned.integrity === integrity, `Consumer lock does not pin the packed bytes: ${name}`);
  }
}

async function materialize(root: string, source: Manifest["sources"][number], runner: Runner) {
  const checkout = realpathSync(source.checkout);
  const gitRoot = await runner.run("git", ["rev-parse", "--show-toplevel"], checkout, "Git checkout", { stdout: "pipe" });
  required(realpathSync(gitRoot) === checkout && !isWithin(checkout, root) && !isWithin(root, checkout),
    `Source must be a checkout outside this workspace: ${source.id}`);
  const revision = await runner.run("git", ["rev-parse", "--verify", "--end-of-options", source.ref + "^{commit}"],
    checkout, "Git ref resolution", { stdout: "pipe" });
  required(!source.sha || revision === source.sha, `Pinned revision mismatch for ${source.id}`);
  const tree = await runner.run("git", ["ls-tree", "-rz", "--format=%(objectmode) %(path)", revision],
    checkout, "Git tree inspection", { stdout: "pipe" });
  const paths = new Map<string, string>();
  for (const entry of tree.split("\0").filter(Boolean)) {
    required(!entry.startsWith("160000 "), `Source contains Git submodules: ${source.id}`);
    const parts = entry.slice(7).split("/");
    for (let i = 1; i <= parts.length; i++) {
      const path = parts.slice(0, i).join("/");
      const key = pathKey(path);
      required(!paths.has(key) || paths.get(key) === path, `Source contains case-aliased Git paths: ${source.id}`);
      paths.set(key, path);
    }
  }

  const destination = join(root, source.path);
  mkdirSync(destination, { recursive: true });
  canonical(root, destination, "directory");
  const archive = join(root, ".source.tar");
  try {
    const fd = openSync(archive, "wx", 0o600);
    try {
      await runner.run("git", ["archive", "--format=tar", revision], checkout, "Git source export", { stdout: fd });
    } finally {
      closeSync(fd);
    }
    await runner.run("tar", ["-xf", archive, "-C", destination], root, "Git source extraction");
    for (const exclusion of source.exclude ?? []) {
      const path = join(destination, exclusion);
      canonical(root, dirname(path), "directory");
      lstatSync(path);
      rmSync(path, { recursive: true });
    }
  } finally {
    rmSync(archive, { force: true });
  }
  return revision;
}

class Workspace {
  readonly runner: Runner;
  private readonly invocation = randomUUID();
  private execution = execution();

  constructor(readonly root: string, public state: State, signal: AbortSignal) {
    this.runner = new Runner(root, signal, state.manifest.timeout_ms);
  }

  save() {
    writeJson(join(this.root, stateFile), this.state);
  }

  async step(stage: Stage, id: string, action: () => unknown, check?: Check) {
    const attempt = { stage, id, invocation: this.invocation, check };
    try {
      await action();
      this.state.steps.push({ ...attempt, status: "passed", execution: this.execution });
    } catch (error) {
      const { kind, message, cleanup, interrupted } = failure(error);
      this.state.steps.push({ ...attempt, status: "failed", execution: this.execution, kind, detail: message, cleanup });
      throw new IntegrationError(`${stage}/${id}: ${message}`, kind, cleanup, interrupted);
    } finally {
      this.save();
    }
  }

  pnpm(args: string[], cwd: string, label: string) {
    return this.runner.run("pnpm", args, cwd, label);
  }

  lockPath() {
    return join(this.root, lockFile);
  }

  async toolchain() {
    this.execution = await verifyToolchain(this.state.manifest, this.root, this.runner);
  }

  requirePrepared() {
    const { manifest, prepared, revisions } = this.state;
    required(prepared && prepared.root === this.root && prepared.manifest === fingerprint(manifest) &&
      prepared.revisions === fingerprint(revisions), "Prepared manifest or revision identity changed. Prepare a fresh workspace.");
    guardRootPaths(this.root);
    for (const name of preparedConfigs(manifest)) {
      const path = join(this.root, name);
      canonical(this.root, path, "file");
      required(digest(path) === prepared.configs[name], "Prepared configuration changed. Prepare a fresh workspace.");
    }
    const installed = new Set<string>();
    const rootModules = join(this.root, "node_modules");
    if (existsSync(rootModules)) installed.add(rootModules);
    const sources = verifySourceLinks(this.root, manifest, installed);
    generatedPaths(prepared.sources, sources);
    return { sources, installed };
  }

  requireLock() {
    required(this.state.lock_sha256 && existsSync(this.lockPath()), "Missing workspace lock. Run integration lock.");
    canonical(this.root, this.lockPath(), "file");
    required(this.state.lock_sha256 === digest(this.lockPath()) &&
      (!this.state.manifest.lockfile || this.state.manifest.lockfile.sha256 === this.state.lock_sha256),
      "Workspace lock changed. Restore the pinned lock or prepare a fresh workspace.");
  }

  requireBuild() {
    this.requireLock();
    const { build } = this.state;
    const last = this.state.steps.filter(step => step.stage === "build").at(-1);
    required(build && last?.id === "complete" && last.status === "passed",
      "A successful build is required. Run integration build.");
    const current = this.requirePrepared();
    required(build.lock === this.state.lock_sha256 && build.tree === fingerprint(current.sources) &&
      fingerprint(build.execution) === fingerprint(this.execution) &&
      build.installed === installedFingerprint(this.root, current.installed),
      "Build evidence is stale. Run integration build again in the pinned environment.");
  }

  async run(stage: Exclude<Stage, "prepare">) {
    const guard = join(this.root, ".integration-busy");
    try {
      mkdirSync(guard);
    } catch {
      throw new IntegrationError("Workspace is busy or cannot be locked.", "infrastructure");
    }

    try {
      this.state = readWorkspaceState(this.root);
      if (stage === "pack") {
        this.state.tarballs = undefined;
        this.state.pack_lock_sha256 = undefined;
        this.state.consumer = undefined;
        this.save();
      }
      const { manifest } = this.state;
      let members: Member[];
      let current: ReturnType<Workspace["requirePrepared"]>;
      await this.step(stage, "inputs", () => { current = this.requirePrepared(); });
      await this.step(stage, "toolchain", () => this.toolchain());
      await this.step(stage, "packages", () => { members = workspacePackages(this.root, manifest); });
      if (stage === "lock") {
        await this.step(stage, "resolve", async () => {
          required(!generatedPaths(this.state.prepared.sources, current.sources).length && !current.installed.size,
            "Unexpected source additions. Prepare a fresh workspace before locking.");
          required(!lstatSync(this.lockPath(), { throwIfNoEntry: false }) && !this.state.lock_sha256, "Workspace lock is already pinned.");
          try {
            await this.pnpm(["install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile"],
              this.root, "Dependency resolution");
            canonical(this.root, this.lockPath(), "file");
            verifySourceLock(this.lockPath(), manifest);
            this.state.lock_sha256 = digest(this.lockPath());
          } catch (error) {
            rmSync(this.lockPath(), { force: true });
            throw error;
          }
        });
      } else if (stage === "build") {
        await this.build(members, current);
      } else {
        await this.step(stage, "build-evidence", () => {
          this.requireBuild();
          verifyLocalLinks(members);
        });
        if (stage === "test") await this.test(members);
        else await this.pack(members);
      }
      await this.step(stage, "complete", () => checkInterrupted(this.runner.signal));
    } finally {
      try {
        this.report();
      } finally {
        rmSync(guard, { recursive: true });
      }
    }
  }

  async build(members: Member[], current: ReturnType<Workspace["requirePrepared"]>) {
    await this.step("build", "reset", () => {
      this.state.build = undefined;
      this.requireLock();
      const previous = new Set(this.state.generated ?? []);
      const paths = generatedPaths(this.state.prepared.sources, current.sources);
      required(paths.every(path => previous.has(path)), "Unexpected source additions. Prepare a fresh workspace before building.");
      for (const directory of current.installed) {
        canonical(this.root, directory, "directory");
        rmSync(directory, { recursive: true });
      }
      clearGenerated(this.root, paths);
    });

    try {
      await this.step("build", "install", async () => {
        verifySourceLock(this.lockPath(), this.state.manifest);
        await this.pnpm(["install", "--frozen-lockfile"], this.root, "Frozen install");
        this.requireLock();
      });
      await this.step("build", "local-links", () => verifyLocalLinks(members));
      for (const member of members) {
        const { build, name } = member.pkg;
        if (!build) continue;
        const command = ["pnpm", "run", build];
        await this.step("build", name, () => this.pnpm(command.slice(1), member.path, "Build script"),
          definition(command, this.runner.timeout, name, "none", undefined, member.metadata.scripts[build]));
      }
      await this.step("build", "verify", () => {
        this.requireLock();
        verifyLocalLinks(members);
        const tree = this.requirePrepared();
        checkInterrupted(this.runner.signal);
        this.state.build = { lock: this.state.lock_sha256, tree: fingerprint(tree.sources),
          installed: installedFingerprint(this.root, tree.installed), execution: this.execution };
      });
    } finally {
      // Retain the generated inventory after a failed build so a retry can start clean.
      try {
        this.state.generated = generatedPaths(this.state.prepared.sources, this.requirePrepared().sources);
      } catch {
        this.state.build = undefined;
      }
      this.save();
    }
  }

  async test(members: Member[]) {
    const tests = this.state.manifest.tests ?? [];
    await this.step("test", "selection", () => required(tests.length, "Manifest has no test commands."));
    let failed: IntegrationError | undefined;
    for (const test of tests) {
      const member = members.find(item => item.pkg.name === test.package);
      const [executable, ...args] = test.command;
      const script = executable === "pnpm" ? pnpmScript(args, member.metadata.scripts ?? {}) : undefined;
      const backend = test.database ?? "none";
      const version = backend === "postgresql" ? this.state.manifest.postgresql : test.database_version;
      try {
        await this.step("test", test.id, async () => {
          this.requireBuild();
          verifyLocalLinks(members);
          const run = (runner: Runner, cwd: string) =>
            withinDatabase(runner, runner.env.XPELL_INTEGRATION_WORKSPACE, backend, version, async env => {
              await runner.run(executable, args, cwd, "Test command", { env });
            });
          if (test.output_dirs) {
            try {
              await inTestCopy(this.root, this.state.manifest, member.pkg, member.path,
                test.output_dirs, this.state.build, this.runner, run);
            } finally {
              this.requireBuild();
            }
          } else await run(this.runner, member.path);
        }, definition(test.command, this.runner.timeout, test.package, backend, version, script, test.output_dirs));
      } catch (error) {
        if (failure(error).interrupted) throw error;
        failed ??= failure(error);
      }
    }
    if (failed) throw failed;
  }

  async pack(members: Member[]) {
    const packed = members.filter(member => member.pkg.pack);
    const base = join(this.root, "artifacts");
    await this.step("pack", "prepare", () => {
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
    canonical(this.root, consumer, "directory");
    const replay = this.state.manifest.consumer_lockfile;
    const artifacts: NonNullable<State["tarballs"]> = Object.create(null);
    const tarballSpecs: Record<string, string> = Object.create(null);
    const packedManifests = new Map<string, string>();
    for (const [index, member] of packed.entries()) {
      await this.step("pack", member.pkg.name, async () => {
        this.requireBuild();
        const destination = join(attempt, String(index));
        mkdirSync(destination);
        await this.pnpm(["pack", "--pack-destination", destination], member.path, "pnpm pack");
        this.requireBuild();
        const files = readdirSync(destination);
        required(files.length === 1 && /^[a-zA-Z0-9._-]+\.tgz$/.test(files[0]), "Expected one tarball.");
        const path = join(destination, files[0]);
        canonical(this.root, path, "file");
        const sha = digest(path);
        required(!replay || replay.tarballs[member.pkg.name] === sha, `Tarball SHA-256 mismatch: ${member.pkg.name}`);
        const packedManifest = await this.runner.run("tar", ["-xOf", path, "package/package.json"], destination,
          "Packed package metadata", { stdout: "pipe" });
        artifacts[member.pkg.name] = { file: relative(this.root, path), sha256: sha };
        tarballSpecs[member.pkg.name] = "file:" + relative(consumer, path);
        packedManifests.set(member.pkg.name, packedManifest);
      });
    }
    this.state.tarballs = artifacts;
    await this.step("pack", "clean-install", async () => {
      config(consumer, this.state.manifest, [], { ...this.state.manifest.overrides, ...tarballSpecs });
      // An empty nested workspace prevents pnpm from using the parent workspace lock or packages.
      writeJson(join(consumer, "package.json"), {
        private: true, engines: { node: this.state.manifest.node, pnpm: this.state.manifest.pnpm },
        dependencies: tarballSpecs,
      });
      const packedLock = join(consumer, lockFile);
      if (replay) copyFileSync(join(this.root, consumerLock), packedLock);
      else {
        await this.pnpm(["install", "--lockfile-only", "--ignore-scripts", "--no-frozen-lockfile"],
          consumer, "Tarball dependency resolution");
      }
      canonical(this.root, packedLock, "file");
      this.state.pack_lock_sha256 = digest(packedLock);
      required(!replay || replay.sha256 === this.state.pack_lock_sha256, "Consumer replay lock SHA-256 mismatch.");
      verifyConsumerLock(packedLock, tarballSpecs, members.map(member => member.pkg.name));
      this.state.consumer = { mode: replay ? "replay" : "fresh", lock: relative(this.root, packedLock) };
      await this.pnpm(["install", "--frozen-lockfile"], consumer, "Clean tarball install");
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
    for (const member of packed) {
      const browser = member.pkg.browser_smoke;
      const command = [browser ? "chromium" : "node", "import", member.pkg.name, ...(browser ?? [])];
      await this.step("pack", "smoke/" + member.pkg.name, async () => {
        if (browser) {
          const assets = (this.state.manifest.browser_assets ?? [])
            .map((asset, index) => ({ url: asset.url, file: join(this.root, browserAssetFile(index)) }));
          const probe = JSON.stringify({ name: member.pkg.name, entries: browser, assets });
          await this.runner.run("node", [fileURLToPath(new URL("./browser-smoke.js", import.meta.url)), probe],
            consumer, "Packed browser entrypoint", {
              env: { ...this.runner.env, XPELL_INTEGRATION_CHROMIUM: process.env.XPELL_INTEGRATION_CHROMIUM },
            });
          return;
        }
        const installed = realpathSync(join(consumer, "node_modules", member.pkg.name));
        await this.runner.run("node", ["--input-type=module", "--eval", smokeEntrypoint, member.pkg.name, installed],
          consumer, "Packed package entrypoint");
      }, definition(command, this.runner.timeout, member.pkg.name, "none", undefined,
        browser ? this.state.manifest.browser_assets?.map(asset => asset.url + " " + asset.sha256) : undefined));
    }
  }

  report(baseline?: State) {
    const { manifest, revisions, lock_sha256 } = this.state;
    required(!baseline || baseline.manifest.profile === "baseline", "Comparison requires a baseline workspace.");
    const current = latestSteps(this.state.steps);
    const previous = latestSteps(baseline?.steps ?? []);
    const { pack_lock_sha256, tarballs, consumer } = current.get("pack/complete")?.status === "passed" ? this.state : {};
    const baselinePackLock = previous.get("pack/complete")?.status === "passed" ? baseline?.pack_lock_sha256 : undefined;
    const steps = Array.from(current.entries(), ([id, step]) => ({
      ...step, comparison: compare(step, previous.get(id), Boolean(baseline)),
    }));
    const compared_to = baseline && {
      revisions: baseline.revisions,
      lock_sha256: baseline.lock_sha256,
      source_deltas: sourceDeltas(manifest, revisions, baseline.manifest, baseline.revisions),
      source_lock_changed: lock_sha256 !== baseline.lock_sha256,
      consumer_lock_changed: pack_lock_sha256 !== baselinePackLock,
    };
    const data = { schema: 2, profile: manifest.profile, node: manifest.node, pnpm: manifest.pnpm,
      postgresql: manifest.postgresql, revisions, lock_sha256, pack_lock_sha256, tarballs, consumer,
      build: this.state.build,
      exclusions: Object.fromEntries(manifest.sources.filter(source => source.exclude?.length)
        .map(source => [source.id, source.exclude])),
      compared_to, steps, attempts: this.state.steps };
    writeJson(join(this.root, "report.json"), data);
    const text = [
      `# Integration workspace — ${data.profile}`, "",
      `Pinned toolchain: Node ${data.node} · pnpm ${data.pnpm}`, "",
      ...Object.entries(revisions).map(([id, sha]) => `- ${id} \`${sha}\``),
      ...Object.entries(data.exclusions).map(([id, exclusions]) => `- ${id} export omits ${exclusions.join(", ")}`),
      "", `Workspace lock SHA-256: ${lock_sha256 ?? "unavailable"}`,
      ...(compared_to ? [
        `Baseline workspace lock SHA-256: ${compared_to.lock_sha256 ?? "unavailable"}`,
        `Baseline consumer lock SHA-256: ${baselinePackLock ?? "unavailable"}`,
        ...compared_to.source_deltas.map(source => `- Source delta ${source.id}: ${source.from ?? "absent"} → ${source.to ?? "absent"}`),
      ] : []),
      `Tarball install lock SHA-256: ${pack_lock_sha256 ?? "unavailable"}`,
      ...(consumer ? [`Consumer lock mode: ${consumer.mode === "fresh" ? "fresh resolution" : "pinned replay"}`] : []),
      ...Object.entries(tarballs ?? {}).map(([name, entry]) => `- ${name} \`${entry.sha256}\``), "",
      "| Stage / check | Status | Execution | Detail |", "| --- | --- | --- | --- |",
      ...steps.map(step => {
        const host = step.execution;
        const environment = host ? `${host.platform}/${host.arch} ${host.os_release} · Node ${host.node} ABI ${host.node_abi} · pnpm ${host.pnpm ?? "unchecked"}` : "";
        const database = step.check?.database;
        const check = database && `DB ${database.backend}${database.version ? " " + database.version : ""}`;
        const detail = [check, step.detail, step.cleanup && `Cleanup: ${step.cleanup}`, step.comparison].filter(Boolean).join(" · ");
        return `| ${step.stage}/${step.id} | ${step.status} | ${environment} | ${detail} |`;
      }),
      "",
    ];
    writeAtomic(join(this.root, "report.md"), text.join("\n"));
  }
}

export async function prepare(path: string, signal: AbortSignal) {
  const manifest = readManifest(path);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "xpell-integration-")));
  chmodSync(root, 0o700);
  console.log(root);
  const manifestDir = dirname(resolve(path));
  const workspace = new Workspace(root, { manifest, revisions: Object.create(null), steps: [] }, signal);
  try {
    await workspace.step("prepare", "toolchain", () => workspace.toolchain());
    for (const source of manifest.sources) {
      await workspace.step("prepare", source.id, async () => {
        workspace.state.revisions[source.id] = await materialize(root, {
          ...source, checkout: resolve(manifestDir, source.checkout),
        }, workspace.runner);
      });
    }
    await workspace.step("prepare", "packages", () => {
      const members = workspacePackages(root, manifest);
      config(root, manifest, members.map(member => relative(root, member.path)), manifest.overrides, members);
    });
    if (manifest.lockfile || manifest.consumer_lockfile) {
      await workspace.step("prepare", "lockfile", () => {
        for (const [pin, filename] of [[manifest.lockfile, lockFile], [manifest.consumer_lockfile, consumerLock]] as const) {
          if (!pin) continue;
          const supplied = resolve(manifestDir, pin.path);
          required(digest(supplied) === pin.sha256, "Input lockfile SHA-256 mismatch.");
          const destination = join(root, filename);
          copyFileSync(supplied, destination);
          required(digest(destination) === pin.sha256, "Copied lockfile SHA-256 mismatch.");
        }
        workspace.state.lock_sha256 = manifest.lockfile?.sha256;
      });
    }
    await workspace.step("prepare", "complete", () => {
      checkInterrupted(signal);
      for (const [index, asset] of (manifest.browser_assets ?? []).entries()) {
        const supplied = resolve(manifestDir, asset.path);
        const destination = join(root, browserAssetFile(index));
        required(digest(supplied) === asset.sha256, "Browser asset SHA-256 mismatch.");
        copyFileSync(supplied, destination);
        required(digest(destination) === asset.sha256, "Copied browser asset SHA-256 mismatch.");
      }
      workspace.state.prepared = {
        root, manifest: fingerprint(manifest), revisions: fingerprint(workspace.state.revisions),
        configs: Object.fromEntries(preparedConfigs(manifest).map(name => [name, digest(join(root, name))])),
        sources: verifySourceLinks(root, manifest),
      };
    });
  } finally {
    workspace.report();
  }
}

function readWorkspaceState(root: string): State {
  const marker = join(root, stateFile);
  canonical(root, marker, "file");
  const state = readJson(marker) as State;
  validateManifest(state.manifest);
  required(Array.isArray(state.steps) && state.revisions && typeof state.revisions === "object",
    "Invalid integration workspace marker.");
  return state;
}

export function openWorkspace(path: string, signal: AbortSignal) {
  try {
    const root = realpathSync(path);
    required(realpathSync(resolve(path)) === root && resolve(path) === root, "Workspace root must be canonical.");
    return new Workspace(root, readWorkspaceState(root), signal);
  } catch {
    throw new IntegrationError("Cannot open integration workspace. Use its canonical path and a valid marker.");
  }
}
