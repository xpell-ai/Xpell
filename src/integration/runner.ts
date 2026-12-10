import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Database } from "./manifest.js";

export class IntegrationError extends Error {
  constructor(
    message: string,
    readonly kind: "infrastructure" | "configuration" | "command" = "configuration",
    readonly cleanup?: string,
    readonly interrupted = false,
  ) {
    super(message);
  }
}

export function failure(error: unknown): IntegrationError {
  return error instanceof IntegrationError ? error : new IntegrationError("Invalid input or filesystem operation");
}

const inherited = [
  "PATH", "LANG", "LC_ALL", "TERM", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE",
];

export function commandEnvironment(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    CI: "true",
    npm_config_cache: join(root, ".npm-cache"),
    npm_config_userconfig: join(root, ".npm-user-config"),
    npm_config_globalconfig: join(root, ".npm-global-config"),
    npm_config_manage_package_manager_versions: "false",
    npm_config_update_notifier: "false",
    npm_config_store_dir: join(root, ".pnpm-store"),
    XDG_CACHE_HOME: join(root, ".cache"),
    XDG_CONFIG_HOME: join(root, ".config"),
    XDG_DATA_HOME: join(root, ".data"),
    XPELL_INTEGRATION_WORKSPACE: root,
    DOTENV_CONFIG_PATH: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const key of inherited) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

const shutdownGrace = 1_500;
const killGrace = 2_000;
export const defaultTimeout = 600_000;

type Output = "pipe" | "ignore" | number;
type Exit = { code: number | null; signal: NodeJS.Signals | null; error?: string };

function launch(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, output: Output) {
  // Each invocation owns its process group, including package-script descendants.
  const child = spawn(executable, args, { cwd, env, detached: true, stdio: ["ignore", output, "ignore"] });
  let stdout = "";
  let overflow = false;
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (stdout.length + chunk.length <= 8 * 1024 * 1024) stdout += chunk;
    else overflow = true;
  });
  let result: Exit | undefined;
  const done = new Promise<Exit>(resolve => {
    child.once("error", (error: NodeJS.ErrnoException) => {
      result = { code: null, signal: null, error: error.code ?? "spawn error" };
      resolve(result);
    });
    child.once("exit", (code, signal) => { result = { code, signal }; });
    child.once("close", (code, signal) => resolve(result ?? { code, signal }));
  });

  function group(signal: NodeJS.Signals | 0) {
    if (!child.pid) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw new IntegrationError("Could not signal the subprocess group", "infrastructure");
    }
  }

  async function stop(signal: NodeJS.Signals) {
    if (group(signal)) {
      // Wait for the group leader, then reap descendants that outlive it.
      await Promise.race([done, delay(shutdownGrace, undefined, { ref: false })]);
      group("SIGKILL");
    }
    const closed = await Promise.race([done, delay(killGrace, undefined, { ref: false })]);
    if (!closed) {
      child.stdout?.destroy();
      child.unref();
      throw new IntegrationError("Subprocess shutdown did not complete", "infrastructure");
    }
  }

  return { done, result: () => result, output: () => stdout.trim(), overflow: () => overflow, stop };
}

export function checkInterrupted(signal: AbortSignal) {
  if (signal.aborted) throw new IntegrationError("Integration interrupted", "infrastructure", undefined, true);
}

export class Runner {
  readonly env: NodeJS.ProcessEnv;

  constructor(root: string, readonly signal: AbortSignal, readonly timeout = defaultTimeout) {
    this.env = commandEnvironment(root);
  }

  async run(
    executable: string, args: string[], cwd: string, label: string,
    options: { env?: NodeJS.ProcessEnv; stdout?: Output; timeout?: number } = {},
  ): Promise<string> {
    checkInterrupted(this.signal);
    const timeout = options.timeout ?? this.timeout;
    const command = launch(executable, args, cwd, options.env ?? this.env, options.stdout ?? "ignore");
    let interrupt: () => void;
    let timer: NodeJS.Timeout;
    const interrupted = new Promise<"interrupted">(resolve => {
      interrupt = () => resolve("interrupted");
      this.signal.addEventListener("abort", interrupt, { once: true });
    });
    const deadline = new Promise<"deadline">(resolve => { timer = setTimeout(() => resolve("deadline"), timeout); });
    try {
      const result = await Promise.race([command.done, interrupted, deadline]);
      if (typeof result === "string") {
        const cancelled = result === "interrupted";
        const detail = cancelled ? `${label} interrupted` : `${label} timed out after ${timeout} ms`;
        let cleanup: string | undefined;
        try {
          await command.stop("SIGTERM");
        } catch (error) {
          cleanup = failure(error).message;
        }
        throw new IntegrationError(detail, "infrastructure", cleanup, cancelled);
      }
      if (result.error) throw new IntegrationError(`${label} could not start (${result.error})`, "infrastructure");
      if (command.overflow()) throw new IntegrationError(`${label} exceeded the output limit`, "infrastructure");
      if (result.code !== 0) {
        const detail = result.signal ? `signal ${result.signal}` : `exit ${result.code}`;
        throw new IntegrationError(`${label} failed (${detail})`, "command");
      }
      return command.output();
    } finally {
      clearTimeout(timer);
      this.signal.removeEventListener("abort", interrupt);
    }
  }
}

export async function withinDatabase(
  runner: Runner,
  workspace: string,
  database: Database,
  version: string | undefined,
  test: (env: NodeJS.ProcessEnv) => Promise<void>,
) {
  if (database === "none") return test(runner.env);

  // Use a private short path to stay inside the Unix socket path limit.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "xpell-db-")));
  chmodSync(dir, 0o700);
  let server: ReturnType<typeof launch> | undefined;
  let original: IntegrationError | undefined;
  let cleanup: string | undefined;
  let ready = database === "sqlite";
  try {
    const env = { ...runner.env, DB_PROVIDER: database };
    if (database === "sqlite") {
      await test({ ...env, XPELL_INTEGRATION_SQLITE: join(dir, "test.sqlite"),
        ...(version ? { XPELL_INTEGRATION_SQLITE_VERSION: version } : {}) });
    } else {
      const binDir = process.env.XPELL_INTEGRATION_PG_BIN;
      const bin = (name: string) => binDir ? join(realpathSync(binDir), name) : name;
      for (const tool of ["initdb", "postgres", "pg_isready"]) {
        const actual = await runner.run(bin(tool), ["--version"], workspace, tool, { stdout: "pipe" });
        const expected = `${tool} (PostgreSQL) ${version}`;
        if (actual !== expected && !(actual.startsWith(expected + " (") && actual.endsWith(")"))) {
          throw new IntegrationError(`${tool} requires PostgreSQL ${version}`, "infrastructure");
        }
      }
      const data = join(dir, "data");
      const socket = join(dir, "socket");
      mkdirSync(socket, { mode: 0o700 });
      await runner.run(bin("initdb"), [
        "-D", data, "--username=xpell", "--auth=trust", "--locale=C", "--encoding=UTF8",
      ], dir, "PostgreSQL initialization");
      checkInterrupted(runner.signal);
      server = launch(bin("postgres"), ["-D", data, "-h", "", "-k", socket, "-p", "5432"], dir, env, "ignore");
      const dbEnv = { ...env, PGHOST: socket, PGPORT: "5432", PGUSER: "xpell", PGDATABASE: "postgres" };
      const deadline = performance.now() + Math.min(runner.timeout, 30_000);
      while (!server.result() && performance.now() < deadline) {
        const timeout = Math.min(1_500, Math.max(1, deadline - performance.now()));
        try {
          await runner.run(bin("pg_isready"), ["-q", "-t", "1"], dir, "PostgreSQL readiness", { env: dbEnv, timeout });
          ready = true;
          break;
        } catch (error) {
          if (failure(error).kind !== "command") throw error;
        }
        await delay(Math.min(100, Math.max(0, deadline - performance.now())));
      }
      if (!ready) throw new IntegrationError("PostgreSQL did not become ready", "infrastructure");
      await test(dbEnv);
    }
  } catch (error) {
    original = failure(error);
    if (!ready) original = new IntegrationError(original.message, "infrastructure", original.cleanup, original.interrupted);
  } finally {
    try {
      if (server) {
        // SIGINT requests a fast shutdown. The same runner bounds escalation.
        await server.stop("SIGINT");
      }
      rmSync(dir, { recursive: true, force: true });
    } catch {
      cleanup = "Could not clean up the disposable database";
    }
  }
  if (original) {
    throw new IntegrationError(original.message, original.kind, [original.cleanup, cleanup].filter(Boolean).join(" · ") || undefined,
      original.interrupted);
  }
  if (cleanup) throw new IntegrationError("Database command passed but cleanup failed", "infrastructure", cleanup);
}
