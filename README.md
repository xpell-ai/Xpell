# Xpell.ai CLI

**Xpell** is a real-time UI and AI application framework for JavaScript/TypeScript.  
It seamlessly combines:

- ⚡ XUI — Real-time UI engine with high-FPS rendering  
- 🎮 X3D — Integrated 3D engine built on WebGL  
- 🧠 Native AI & LLM agent integration  
- 🔌 Wormholes — Real-time server sync and multi-user collaboration  
- 🛠️ CLI tools for creating and managing Xpell applications  

With Xpell, you can build interactive dashboards, AI-driven interfaces, 3D scenes,  
Flash-style animated banners, games, and high-performance applications —  
all using one unified framework.

## 🚀 Why Xpell?

Modern applications need:

- Real-time updates  
- High FPS rendering  
- Fluid animations  
- Combined 2D + 3D elements  
- AI agents that interact with users  
- Predictable, low-latency performance  

Traditional DOM frameworks like React or Vue were not designed for this.  
Game engines like Three.js don’t handle UI well.

**Xpell fills the gap** by merging UI, 3D, animation, and AI into one engine.

---

## Xpell CLI

The Xpell CLI is the official command-line interface for creating and managing Xpell projects.  
It allows you to quickly scaffold a client-side Xpell application so you can experiment with the real-time Xpell UI engine, interactive components, and 3D capabilities.

This CLI is part of the broader Xpell ecosystem described above.

---

## Quickstart

Requires Node.js 18+.

Create a new Xpell project:

    npx xpell create my-app

Or install globally:

    npm install -g xpell
    xpell create my-app

This command will:

- Generate a working Xpell client project (Vite + TypeScript + xpell-ui)  
- Install dependencies  
- Print next steps to start the development server  

---

## Commands

### Create a Project

    xpell create <project-name> [--client]

Scaffolds a new Xpell UI application using the default client template.

### Help

    xpell help

Displays CLI usage and available commands.

### Reserved for Xpell II expansion

- --server — Node backend + Wormholes  
- --full — UI + 3D + AI boilerplate  
- --agent — AIME-powered agent starter  

---

## Template Details

The default client template includes:

- Vite + TypeScript setup  
- Preconfigured xpell-ui dependency  
- Example real-time UI components  
- npm scripts: dev, build, preview  

---

## Local Development (CLI Repository)

To contribute to or modify the CLI itself:

### Install dependencies

    npm install

### Watch mode

    npm run dev

### Build CLI

    npm run build

### Clean outputs

    npm run clean

---

## License

MIT — see LICENSE.

---

## Credits

Author: Tamir Fridman  
Email: fridman.tamir@gmail.com  
First Release: 11/10/2025  
© Aime Technologies, 2022–Present

## Integration workspace

Use `xpell integration` to build and test several Git checkouts together before merging.
The runner supports Linux and macOS. Select the exact Node and pnpm versions in
the manifest on `PATH` before invoking the CLI. Git 2.36+ and `tar` are required.
Native dependencies may also require a platform compiler, Python and package
headers. The CLI's existing `create` command keeps its own runtime requirements.

The [public baseline](examples/integration-baseline.json) expects sibling Git
checkouts named `xpell-core` and `xnode-core` beside the Xpell CLI checkout. Make
the manifest's pinned objects available in those checkouts. From the Xpell CLI
checkout, after installing the CLI dependencies and running its build:

```sh
workspace=$(node dist/bin.js integration prepare examples/integration-baseline.json)
node dist/bin.js integration build "$workspace"
node dist/bin.js integration test "$workspace"
node dist/bin.js integration pack "$workspace"
node dist/bin.js integration report "$workspace"
```

`prepare` prints the new workspace path. It exports the committed Git trees
into a fresh private directory under the system temporary directory. It
resolves refs to commits, checks any supplied SHA, ignores uncommitted files,
and writes a pnpm workspace with only the specified packages. Use
`sources[].exclude` for tracked paths that should be omitted from the export,
such as a machine-specific documentation symlink. The original checkouts
stay available for normal development. Fetch refs or commits into your source
checkouts before preparing a workspace.

### Write a manifest

| Field | Meaning |
| --- | --- |
| `schema`, `profile` | Schema `1` and either `baseline` or `candidate`. |
| `node`, `pnpm` | Exact toolchain versions. |
| `sources` | Each entry has an `id`, local `checkout` resolved relative to the manifest, Git `ref`, and destination `path` in the workspace. Add expected `sha` to pin a moving ref. An optional `exclude` array omits specific tracked paths. |
| `packages` | Each entry names its `source` ID, package `path` inside that source (`.` for the root), and npm `name`. Set `build` to an existing script name and `pack` to `true` for packages to pack. For browser packages, set `browser_smoke` to the entrypoints Chromium should load, such as `[".", "./theme.css"]`. |
| `lockfile` | Path relative to the manifest plus exact `sha256`. Use the same workspace package paths and settings as the lock. |
| `consumer_lockfile` | Optional pinned replay with a manifest-relative `path`, the lock's `sha256`, and `tarballs` mapping each packed package name to its archive SHA-256. |
| `browser_assets` | Optional offline fixtures for Chromium smoke checks. Each entry pairs an exact HTTPS `url` with a manifest-relative file `path` and `sha256`. |
| `overrides`, `allow_builds` | Optional exact registry dependency overrides and a list of dependencies allowed to run install builds. |
| `tests` | Entries have an `id`, npm `package` name, and an argument array beginning with `node` or `pnpm`. Set `output_dirs` to run a rebuilding suite in a disposable copy and declare its package-relative output directories. Optional `database` accepts `none`, `sqlite`, or `postgresql`. Set `database_version` for a SQLite test that verifies its own driver version. |
| `postgresql` | Exact native server version for PostgreSQL tests. |
| `timeout_ms` | Optional per-command deadline from 100 to 86,400,000 ms. The default is 600,000 ms. |

Use `workspace:*` or an explicit `workspace:` version range for dependencies
that must resolve locally. The runner checks that the target package is present,
orders dependency builds before consumers, and verifies installed links.
Semver peer dependencies on a selected package are checked against the
local package version, including when the same dependency is declared with
`workspace:*` for development. The source lock must resolve selected
packages from the workspace. The clean consumer lock must pin their tarballs.
Use package names consistently across a baseline and candidate so report
comparison can match the same checks.

For a new dependency graph, omit `lockfile`, prepare a new workspace, then run
`xpell integration lock "$workspace"` once. Keep the generated
`pnpm-lock.yaml` and its SHA-256 with the manifest. `build` requires the pinned
lock and uses a frozen install. A newly resolved lock represents a new
dependency graph and should be recorded as such when comparing
with historical results.

Use the workspace path printed by `prepare`. The runner verifies canonical
paths and the prepared manifest, source files, configuration, and lock before
reuse. `test` and `pack` also verify the generated build tree and installed
dependencies. Run `build` again to regenerate changed outputs and reinstall
dependencies. If source, path, or configuration checks fail, prepare a fresh
workspace from the pinned inputs. Use manifests and repository scripts you
trust. This workspace is an isolation boundary for build inputs and artifacts.
Executable scripts still run with the permissions of the invoking user.

`test` runs each command from its package. SQLite tests receive
`XPELL_INTEGRATION_SQLITE` pointing to a fresh disposable database path. If
declared, `XPELL_INTEGRATION_SQLITE_VERSION` gives the suite its expected
SQLite version. PostgreSQL tests need `initdb`, `postgres`, and `pg_isready`
on `PATH` or in
the directory specified by `XPELL_INTEGRATION_PG_BIN`. The runner starts a
fresh cluster with a private Unix socket and supplies `PGHOST`, `PGPORT`,
`PGUSER`, and `PGDATABASE`. Run as a non-root user so `initdb` can start.
For a suite with its own isolated database launcher, use `database: "none"`
and run the owning suite. Use trusted repository scripts with synthetic data.
For a suite that rebuilds, declare its generated paths in `output_dirs`,
for example `["dist", "dist-tests"]`. The runner verifies the copy
against the build, allows changes within those output directories, and
checks the source, lock, configuration, and installed dependencies before
discarding the copy. Later tests and pack continue to use the verified build.
On timeout, SIGINT, or SIGTERM, the runner stops the active subprocess group
and cleans up its database. Reports retain command and cleanup errors
independently.

`pack` hashes the tarballs, installs them with a frozen consumer lock, verifies
local dependency resolution, and imports each package's resolved entrypoint
from the clean consumer. It uses Node by default. For `browser_smoke`,
install Chromium on `PATH` or set `XPELL_INTEGRATION_CHROMIUM` to its
executable. The browser check bundles the selected installed entrypoints and
loads the JavaScript and CSS in Chromium. Chromium receives only the bundle
and declared, digest-verified fixtures. Undeclared requests and failed
imports fail the check. Select transitive workspace runtime dependencies
for packing too. The default mode resolves a fresh consumer lock. To replay it,
take the lock path and archive hashes from `report.json`, keep the lock under
`artifacts/` with your manifest, and set `consumer_lockfile` in a new workspace.
Replay requires the same tarball bytes and uses the supplied lock as-is.

`report` writes `report.json` and `report.md` in the workspace. Run
`xpell integration report "$candidate" "$baseline"` to compare check outcomes.
Each attempt records its execution environment, check definition digest,
and database selection. Comparisons require matching check and environment
evidence, including a database version for SQLite or PostgreSQL. For pnpm
tests, the report can compare `pnpm test`, `pnpm run <script>`, and
`pnpm run-script <script>` when they identify a script in the selected
package. Put flag arguments for the script after `--`. Other pnpm forms
still run and are marked incomparable. Source and lock changes are shown
separately so planned changes can be compared. Current tarball and consumer
lock evidence appears only when the latest pack attempt passes.
Reports record steps and sanitized failures and omit child process output and
raw test arguments. Treat private workspace
manifests, sources, artifacts, and reports as private. Remove the disposable
workspace after retaining the required evidence.

Run the CLI regression suite with Node 22.23.1 and pnpm 11.25.0 on `PATH`.
Set `XPELL_INTEGRATION_PG_BIN` to a directory containing the PostgreSQL
17.12 native tools, including `psql`, to include the real PostgreSQL test.

```sh
npm run build
node --test test/integration.test.mjs
```

### Future CI integration

A GitHub Actions job can fetch the declared source revisions, install the
pinned tools, and run the same stages on Linux and macOS. Use only a frozen
reviewed lock for qualification. Collect the reports and package hashes in
access-appropriate storage even if a stage fails. Use the selected suite's
isolated database prerequisites and keep protected inputs in a private runner.
