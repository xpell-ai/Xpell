import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { compare, definition, execution, pnpmScript } from "../dist/integration/evidence.js";
import { Runner, withinDatabase } from "../dist/integration/runner.js";

const cli = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const toolchain = { node: process.versions.node, pnpm: execFileSync("pnpm", ["--version"], { encoding: "utf8" }).trim() };
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const sha = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function fixture(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "xpell-review-")));
  const checkout = path.join(temp, "repo");
  fs.mkdirSync(checkout);
  const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { stdio: "ignore" });
  git("init", "--quiet");
  fs.writeFileSync(path.join(checkout, "build.mjs"), `
    import { copyFileSync, mkdirSync } from "node:fs";
    mkdirSync("dist", {recursive:true});
    copyFileSync("entry.mjs", "dist/entry.mjs");
  `);
  fs.writeFileSync(path.join(checkout, "entry.mjs"), "export const verified = true;\n");
  writeJson(path.join(checkout, "package.json"), {
    name: "integration-fixture", version: "1.0.0", type: "module",
    exports: "./dist/entry.mjs", files: ["dist"], scripts: { build: "node build.mjs" },
  });
  function commit() {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", "Fixture");
    return execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  }
  const ref = commit();
  const manifest = {
    schema: 1, profile: "baseline", ...toolchain,
    sources: [{ id: "source", checkout, ref, sha: ref, path: "packages/fixture" }],
    packages: [{ name: "integration-fixture", source: "source", path: ".", build: "build", pack: true }],
    tests: [{ id: "example", package: "integration-fixture", command: ["node", "-e", "process.exit(0)"] }],
  };
  const workspaces = [];
  t.after(() => {
    for (const workspace of workspaces) fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(temp, { recursive: true, force: true });
  });

  function run(args, status = 0, match) {
    const result = spawnSync(process.execPath, [cli, "integration", ...args], {
      encoding: "utf8", cwd: temp, timeout: 90_000,
    });
    if (args[0] === "prepare" && result.stdout.trim()) workspaces.push(result.stdout.trim());
    assert.equal(result.status, status, result.stderr || String(result.error));
    if (match) assert.match(result.stderr, match);
    return result.stdout.trim();
  }

  function prepare(value = manifest, status = 0, match) {
    const file = path.join(temp, "manifest.json");
    writeJson(file, value);
    return run(["prepare", file], status, match);
  }

  function build(root) {
    run(["lock", root]);
    run(["build", root]);
  }

  return { temp, checkout, ref, commit, manifest, prepare, build, run };
}

const report = root => json(path.join(root, "report.json"));
const check = (root, stage, id) => report(root).steps.find(step => step.stage === stage && step.id === id);

test("only matching execution-time definitions and environments can be compared", () => {
  const env = execution(toolchain.pnpm);
  const pass = {
    stage: "test", id: "example", status: "passed", execution: env,
    check: definition(["node", "smoke.mjs"], 1_000, "fixture", "postgresql", "17.12"),
  };
  const fail = { ...pass, status: "failed", kind: "command" };
  assert.equal(compare(fail, pass, true), "candidate failure after baseline pass");
  assert.match(compare({ ...fail, check: definition(["node", "other.mjs"], 1_000, "fixture", "postgresql", "17.12") },
    pass, true), /check definition differs/);
  assert.match(compare({ ...fail, check: definition(["node", "smoke.mjs"], 1_000, "fixture", "sqlite", "3.51.3") },
    pass, true), /check definition differs/);
  for (const delta of [{ arch: "other" }, { node_abi: "0" }, { pnpm: "0.0.0" }, { os_release: "other" }]) {
    assert.match(compare({ ...fail, execution: { ...env, ...delta } }, pass, true), /execution environment differs/);
  }
  const unknownSQLite = definition(["node", "smoke.mjs"], 1_000, "fixture", "sqlite");
  assert.match(compare({ ...fail, check: unknownSQLite }, { ...pass, check: unknownSQLite }, true), /version unavailable/);
  const scripts = { test: "node smoke.mjs", pretest: "node setup.mjs" };
  assert.deepEqual(pnpmScript(["run-script", "test", "--", "--option"], scripts),
    ["node smoke.mjs", "node setup.mjs", undefined]);
  assert.equal(pnpmScript(["run", "test", "--filter", "other"], scripts), undefined);
  const pnpm = definition(["pnpm", "test"], 1_000, "fixture");
  const { pnpm_script_resolved, ...legacyPnpm } = pnpm;
  assert.match(compare({ ...fail, check: legacyPnpm }, { ...pass, check: legacyPnpm }, true), /script definition unavailable/);
});

test("pnpm test compares matching package scripts and separates changed or unresolved scripts", t => {
  const f = fixture(t);
  const packageJson = path.join(f.checkout, "package.json");
  const scenario = path.join(f.checkout, "scenario.mjs");
  const metadata = json(packageJson);
  const stableScript = "node scenario.mjs";
  const tests = [
    { ...f.manifest.tests[0], command: ["pnpm", "test"] },
    { ...f.manifest.tests[0], id: "with-options", command: ["pnpm", "--silent", "test"] },
  ];
  function prepareRevision(profile, script, status) {
    writeJson(packageJson, { ...metadata, scripts: { ...metadata.scripts, test: script } });
    fs.writeFileSync(scenario, `process.exit(${status})\n`);
    const ref = f.commit();
    const root = f.prepare({ ...f.manifest, profile, tests, sources: [{ ...f.manifest.sources[0], ref, sha: ref }] });
    f.build(root);
    return root;
  }
  const baseline = prepareRevision("baseline", stableScript, 0);
  f.run(["test", baseline]);

  const changed = prepareRevision("candidate", 'node -e "process.exit(7)"', 0);
  f.run(["test", changed], 1, /Test command failed/);
  f.run(["report", changed, baseline]);
  assert.equal(check(changed, "test", "example").comparison, "incomparable: check definition differs");
  assert.notEqual(check(changed, "test", "example").check.definition_sha256,
    check(baseline, "test", "example").check.definition_sha256);
  assert.equal(check(changed, "test", "with-options").comparison, "incomparable: pnpm script definition unavailable");

  const matching = prepareRevision("candidate", stableScript, 7);
  f.run(["test", matching], 1, /Test command failed/);
  f.run(["report", matching, baseline]);
  assert.equal(check(matching, "test", "example").comparison, "candidate failure after baseline pass");
  assert.equal(check(matching, "test", "example").check.definition_sha256,
    check(baseline, "test", "example").check.definition_sha256);
});

test("CLI records checks, keeps the rendering host out of attempts, and shows intended source and lock deltas", t => {
  const f = fixture(t);
  const baseline = f.prepare();
  f.build(baseline);
  f.run(["test", baseline]);
  fs.writeFileSync(path.join(f.checkout, "note.txt"), "intentional source delta");
  writeJson(path.join(f.checkout, "package.json"), { ...json(path.join(f.checkout, "package.json")), version: "1.0.1" });
  const ref = f.commit();
  const candidate = f.prepare({
    ...f.manifest, profile: "candidate",
    sources: [{ ...f.manifest.sources[0], ref, sha: ref }],
    tests: [{ ...f.manifest.tests[0], command: ["node", "-e", "process.exit(7)"], database: "sqlite", database_version: "3.51.3" }],
    overrides: { "unused-dependency": "1.0.0" },
  });
  f.build(candidate);
  f.run(["test", candidate], 1, /exit 7/);
  const attempted = check(candidate, "test", "example");
  assert.equal(attempted.execution.pnpm, toolchain.pnpm);
  assert.equal(attempted.execution.node_abi, process.versions.modules);
  assert.equal(attempted.check.database.backend, "sqlite");
  assert.equal(attempted.check.database.version, "3.51.3");
  assert.match(attempted.check.definition_sha256, /^[a-f0-9]{64}$/);
  assert.ok(!fs.readFileSync(path.join(candidate, "report.json"), "utf8").includes("process.exit"));
  f.run(["report", candidate, baseline]);
  assert.deepEqual(check(candidate, "test", "example").execution, attempted.execution);
  assert.match(check(candidate, "test", "example").comparison, /check definition differs/);
  assert.equal(report(candidate).compared_to.source_deltas[0].to, ref);
  assert.equal(report(candidate).compared_to.source_lock_changed, true);
});

test("stale inputs, replaced symlinks, and case aliases are rejected before reuse", t => {
  const f = fixture(t);
  const root = f.prepare();
  f.build(root);

  const member = path.join(root, "packages", "fixture");
  const artifact = path.join(member, "dist", "entry.mjs");
  fs.writeFileSync(artifact, "throw new Error('drift')");
  f.run(["test", root], 1, /Build evidence is stale/);
  f.run(["pack", root], 1, /Build evidence is stale/);
  f.run(["build", root]);
  f.run(["test", root]);
  assert.match(fs.readFileSync(artifact, "utf8"), /verified = true/);
  fs.writeFileSync(artifact, "throw new Error('second drift')");
  f.run(["test", root], 1, /Build evidence is stale/);
  assert.equal(check(root, "test", "example"), undefined);
  assert.ok(report(root).attempts.some(step => step.stage === "test" && step.id === "example" && step.status === "passed"));
  f.run(["build", root]);

  const stateFile = path.join(root, "integration.json");
  const before = json(stateFile);
  const changed = structuredClone(before);
  changed.manifest.tests[0].command = ["node", "-e", "process.exit(9)"];
  writeJson(stateFile, changed);
  f.run(["test", root], 1, /manifest or revision identity changed/);
  writeJson(stateFile, before);

  for (const [file, message] of [
    ["pnpm-workspace.yaml", /configuration changed/],
    ["pnpm-lock.yaml", /lock changed/],
    ["packages/fixture/entry.mjs", /Prepared source changed/],
  ]) {
    const target = path.join(root, file);
    const original = fs.readFileSync(target);
    fs.appendFileSync(target, "\n");
    f.run(["test", root], 1, message);
    fs.writeFileSync(target, original);
  }

  const outside = path.join(f.temp, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "probe"), "preserved");
  fs.symlinkSync(outside, path.join(member, "dist", "redirect"), "dir");
  f.run(["pack", root], 1, /escaping or unresolved symlink/);
  assert.equal(fs.readFileSync(path.join(outside, "probe"), "utf8"), "preserved");

  f.prepare({ ...f.manifest, sources: [
    f.manifest.sources[0], { ...f.manifest.sources[0], id: "another", path: "Packages/other" },
  ] }, 1, /case-aliased workspace paths/);
  const alias = path.join(f.temp, "workspace-alias");
  fs.symlinkSync(root, alias, "dir");
  f.run(["test", alias], 1, /canonical path/);
});

test("consumer lock replays exact archives and imports the installed entrypoint", t => {
  const f = fixture(t);
  const first = f.prepare();
  f.build(first);
  f.run(["pack", first]);
  const fresh = report(first);
  assert.equal(fresh.consumer.mode, "fresh");
  assert.equal(check(first, "pack", "smoke/integration-fixture").status, "passed");
  const consumer_lockfile = {
    path: path.join(first, fresh.consumer.lock), sha256: fresh.pack_lock_sha256,
    tarballs: { "integration-fixture": fresh.tarballs["integration-fixture"].sha256 },
  };

  const second = f.prepare({ ...f.manifest, consumer_lockfile });
  f.build(second);
  f.run(["pack", second]);
  assert.equal(report(second).consumer.mode, "replay");
  assert.equal(report(second).pack_lock_sha256, consumer_lockfile.sha256);
  const replayed = report(second);
  const priorArchive = replayed.tarballs["integration-fixture"];
  assert.match(fs.readFileSync(path.join(second, "report.md"), "utf8"), /Consumer lock mode: pinned replay/);
  fs.appendFileSync(path.join(second, "pnpm-workspace.yaml"), "\n");
  f.run(["pack", second], 1, /configuration changed/);
  for (const render of [false, true]) {
    if (render) f.run(["report", second]);
    const blocked = report(second);
    assert.deepEqual(blocked.steps.filter(step => step.stage === "pack").map(step => [step.id, step.status]),
      [["inputs", "failed"]]);
    assert.ok(blocked.attempts.some(step => step.stage === "pack" && step.id === "complete" && step.status === "passed"));
    for (const field of ["pack_lock_sha256", "consumer", "tarballs"]) assert.ok(!Object.hasOwn(blocked, field), field);
    const markdown = fs.readFileSync(path.join(second, "report.md"), "utf8");
    assert.match(markdown, /Tarball install lock SHA-256: unavailable/);
    assert.doesNotMatch(markdown, /Consumer lock mode:|integration-fixture.*sha256/);
    assert.ok(!markdown.includes(priorArchive.sha256));
    assert.ok(!markdown.includes(replayed.pack_lock_sha256));
  }
  assert.ok(fs.existsSync(path.join(second, priorArchive.file)));

  const incorrect = "0".repeat(64);
  f.prepare({ ...f.manifest, consumer_lockfile: { ...consumer_lockfile, sha256: incorrect } }, 1, /SHA-256 mismatch/);
  const mismatch = f.prepare({ ...f.manifest, consumer_lockfile: {
    ...consumer_lockfile, tarballs: { "integration-fixture": incorrect },
  } });
  f.build(mismatch);
  f.run(["pack", mismatch], 1, /Tarball SHA-256 mismatch/);

  const wrongLock = path.join(f.temp, "wrong-lock.yaml");
  fs.copyFileSync(path.join(first, "pnpm-lock.yaml"), wrongLock);
  const wrong = f.prepare({ ...f.manifest, consumer_lockfile: {
    ...consumer_lockfile, path: wrongLock, sha256: sha(wrongLock),
  } });
  f.build(wrong);
  f.run(["pack", wrong], 1, /Consumer lock does not pin the packed bytes/);

  fs.writeFileSync(path.join(f.checkout, "entry.mjs"), "throw new Error('test payload must stay private');");
  const ref = f.commit();
  const broken = f.prepare({ ...f.manifest, sources: [{ ...f.manifest.sources[0], ref, sha: ref }] });
  f.build(broken);
  f.run(["pack", broken], 1, /Packed package entrypoint failed/);
  assert.ok(!fs.readFileSync(path.join(broken, "report.json"), "utf8").includes("test payload"));
});

test("command deadline is bounded and cleanup failure preserves the primary failure", async t => {
  const start = performance.now();
  const runner = new Runner(tmpdir(), new AbortController().signal, 250);
  await assert.rejects(
    runner.run(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 60_000)"],
      tmpdir(), "Synthetic deadline probe"),
    error => error.kind === "infrastructure" && /timed out after 250 ms/.test(error.message),
  );
  assert.ok(performance.now() - start < 6_000);
  let database;
  const original = fs.rmSync;
  const stub = t.mock.method(fs, "rmSync", (file, options) => {
    if (file === database) throw new Error("private cleanup diagnostic");
    return original(file, options);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(withinDatabase(runner, tmpdir(), "sqlite", undefined, async env => {
      database = path.dirname(env.XPELL_INTEGRATION_SQLITE);
      await runner.run(process.execPath, ["-e", "process.exit(7)"], tmpdir(), "Synthetic test");
    }), error => error.message === "Synthetic test failed (exit 7)" &&
      error.cleanup === "Could not clean up the disposable database");
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
    if (database) original(database, { recursive: true, force: true });
  }
});

test("SIGTERM interrupts a running CLI test, saves the failure, and removes its SQLite fixture", async t => {
  const f = fixture(t);
  const ready = path.join(f.temp, "active-database");
  const root = f.prepare({
    ...f.manifest, tests: [{ ...f.manifest.tests[0], database: "sqlite", command: ["node", "-e",
      "require('node:fs').writeFileSync(process.argv[1], process.env.XPELL_INTEGRATION_SQLITE); setInterval(() => {}, 60_000)", ready] }],
  });
  f.build(root);
  const child = spawn(process.execPath, [cli, "integration", "test", root], { stdio: "ignore" });
  const exit = once(child, "exit");
  try {
    const deadline = performance.now() + 15_000;
    while (!fs.existsSync(ready) && child.exitCode === null && performance.now() < deadline) await delay(40);
    assert.ok(fs.existsSync(ready), "test reached disposable database");
    const database = path.dirname(fs.readFileSync(ready, "utf8"));
    assert.ok(fs.existsSync(database));
    child.kill("SIGTERM");
    const [code, signal] = await Promise.race([exit, delay(8_000, [], { ref: false })]);
    assert.equal(code, 1);
    assert.equal(signal, null);
    assert.equal(fs.existsSync(database), false);
    assert.equal(fs.existsSync(path.join(root, ".integration-busy")), false);
    assert.match(check(root, "test", "example").detail, /interrupted/);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await exit;
  }
});

test("real SQLite writes and reads the disposable fixture", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const runner = new Runner(tmpdir(), new AbortController().signal);
  let database;
  await withinDatabase(runner, tmpdir(), "sqlite", undefined, async env => {
    database = env.XPELL_INTEGRATION_SQLITE;
    const store = new DatabaseSync(database);
    store.exec("CREATE TABLE sample(value INTEGER); INSERT INTO sample VALUES (42)");
    store.close();
    const reopened = new DatabaseSync(database);
    try {
      assert.equal(reopened.prepare("SELECT value FROM sample").get().value, 42);
    } finally {
      reopened.close();
    }
  });
  assert.ok(database);
  assert.equal(fs.existsSync(path.dirname(database)), false);
});

test("real PostgreSQL 17.12 is socket-only and shuts down after interruption",
  { skip: !process.env.XPELL_INTEGRATION_PG_BIN && "Set XPELL_INTEGRATION_PG_BIN to PostgreSQL 17.12 binaries" },
  async () => {
    const lifecycle = new AbortController();
    const runner = new Runner(tmpdir(), lifecycle.signal, 30_000);
    const psql = path.join(process.env.XPELL_INTEGRATION_PG_BIN, "psql");
    let socket;
    await assert.rejects(withinDatabase(runner, tmpdir(), "postgresql", "17.12", async env => {
      socket = env.PGHOST;
      const query = sql => runner.run(psql, ["-XAtq", "--set", "ON_ERROR_STOP=1", "-c", sql],
        tmpdir(), "PostgreSQL smoke", { env, stdout: "pipe" });
      assert.equal(await query("SHOW server_version"), "17.12");
      assert.equal(await query("SHOW listen_addresses"), "");
      await query("CREATE TABLE integration_smoke(value INTEGER); INSERT INTO integration_smoke VALUES (42)");
      assert.equal(await query("SELECT value FROM integration_smoke"), "42");
      const blocked = query("SELECT pg_sleep(30)");
      setImmediate(() => lifecycle.abort());
      await blocked;
    }), error => error.interrupted && !error.cleanup);
    assert.ok(socket);
    assert.equal(fs.existsSync(path.dirname(socket)), false);
  });

test("semver peers link to compatible local packages and reject an incompatible release or registry lock", t => {
  const f = fixture(t);
  for (const name of ["mixed-peer", "peer-only"]) {
    const dir = path.join(f.checkout, name);
    fs.mkdirSync(dir);
    writeJson(path.join(dir, "package.json"), {
      name, version: "1.0.0", type: "module", exports: "./entry.mjs",
      peerDependencies: { "integration-fixture": "^1.0.0" },
      ...(name === "mixed-peer" ? { devDependencies: { "integration-fixture": "workspace:*" } } : {}),
    });
    fs.writeFileSync(path.join(dir, "entry.mjs"),
      "import {verified} from 'integration-fixture'; if (!verified) throw Error('expected local fixture');");
  }
  const manifest = structuredClone(f.manifest);
  const useCommit = () => {
    const ref = f.commit();
    Object.assign(manifest.sources[0], { ref, sha: ref });
  };
  useCommit();
  for (const name of ["mixed-peer", "peer-only"]) manifest.packages.push({ name, path: name, source: "source", pack: true });
  const root = f.prepare(manifest);
  f.build(root);
  f.run(["pack", root]);
  for (const name of ["mixed-peer", "peer-only"]) assert.equal(check(root, "pack", "smoke/" + name).status, "passed");

  const lock = path.join(root, "pnpm-lock.yaml");
  const invalid = parse(fs.readFileSync(lock, "utf8"));
  invalid.packages = { ...invalid.packages, "integration-fixture@1.0.0": { resolution: { integrity: "sha512-placeholder" } } };
  const foreign = path.join(f.temp, "foreign-lock.yaml");
  fs.writeFileSync(foreign, stringify(invalid));
  const withForeign = f.prepare({ ...manifest, lockfile: { path: foreign, sha256: sha(foreign) } });
  f.run(["build", withForeign], 1, /registry or archive resolution/);

  const file = path.join(f.checkout, "mixed-peer", "package.json");
  writeJson(file, { ...json(file), peerDependencies: { "integration-fixture": "^2.0.0" } });
  useCommit();
  f.prepare(manifest, 1, /Incompatible local peer dependency.*mixed-peer.*integration-fixture/);
});

test("isolated rebuilds preserve the build for later tests and reject unexpected source or lock changes", t => {
  const f = fixture(t);
  const inline = (id, command, isolated = true) => ({
    ...f.manifest.tests[0], id, command: ["node", "-e", command], ...(isolated ? { output_dirs: ["dist"] } : {}),
  });
  const manifest = {
    ...f.manifest, tests: [
      inline("rebuild", 'require("fs").writeFileSync("dist/entry.mjs", "export const rebuilt = true")'),
      inline("source-change", 'require("fs").writeFileSync("entry.mjs", "source changed")'),
      inline("lock-change", 'require("fs").appendFileSync(process.env.XPELL_INTEGRATION_WORKSPACE + "/pnpm-lock.yaml", "\\n")'),
      inline("next-check", 'import("./dist/entry.mjs").then(({verified})=>process.exit(verified?0:1))', false),
    ],
  };
  const root = f.prepare(manifest);
  f.build(root);
  f.run(["test", root], 1, /outside output_dirs/);
  assert.equal(check(root, "test", "rebuild").status, "passed");
  assert.match(check(root, "test", "source-change").detail, /outside output_dirs/);
  assert.match(check(root, "test", "lock-change").detail, /configuration or lock/);
  assert.equal(check(root, "test", "next-check").status, "passed");
  f.run(["pack", root]);
});

const browserAvailable = process.env.XPELL_INTEGRATION_CHROMIUM ||
  ["chromium", "chromium-browser", "google-chrome"].some(name => spawnSync(name, ["--version"]).status === 0);

test("Chromium loads installed JS and CSS with frozen replay and fails unresolved or unapproved imports",
  { skip: !browserAvailable && "Set XPELL_INTEGRATION_CHROMIUM for browser tests" }, t => {
    const f = fixture(t);
    const file = path.join(f.checkout, "package.json");
    writeJson(file, { ...json(file), exports: { ".": "./dist/entry.mjs", "./style.css": "./style.css" },
      files: ["dist", "style.css"] });
    fs.writeFileSync(path.join(f.checkout, "style.css"), "body { color: rgb(0, 128, 0) }");
    fs.writeFileSync(path.join(f.checkout, "entry.mjs"),
      'import "../style.css"; if (!document.body) throw Error("browser required");');
    const ref = f.commit();
    const manifest = {
      ...f.manifest,
      sources: [{ ...f.manifest.sources[0], ref, sha: ref }],
      packages: [{ ...f.manifest.packages[0], browser_smoke: [".", "./style.css"] }],
    };
    const root = f.prepare(manifest);
    f.build(root);
    f.run(["pack", root]);
    const fresh = report(root);
    const consumer_lockfile = {
      path: path.join(root, fresh.consumer.lock), sha256: fresh.pack_lock_sha256,
      tarballs: { "integration-fixture": fresh.tarballs["integration-fixture"].sha256 },
    };
    const replay = f.prepare({ ...manifest, consumer_lockfile });
    f.build(replay);
    f.run(["pack", replay]);
    assert.equal(report(replay).consumer.mode, "replay");

    const missing = f.prepare({ ...manifest, consumer_lockfile,
      packages: [{ ...manifest.packages[0], browser_smoke: ["./missing"] }] });
    f.build(missing);
    f.run(["pack", missing], 1, /Packed browser entrypoint failed/);

    fs.writeFileSync(path.join(f.checkout, "entry.mjs"), 'fetch("https://unexpected.invalid/check").catch(()=>{});');
    const later = f.commit();
    const unexpected = f.prepare({ ...manifest, sources: [{ ...manifest.sources[0], ref: later, sha: later }] });
    f.build(unexpected);
    f.run(["pack", unexpected], 1, /Packed browser entrypoint failed/);
  });
