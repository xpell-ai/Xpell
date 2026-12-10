import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "./manifest.js";

export class IntegrationError extends Error {
  constructor(message: string, readonly kind: "infrastructure" | "configuration" | "command" = "configuration") {
    super(message);
  }
}

function postgresCheck(action: () => string) {
  try {
    return action();
  } catch (error) {
    if (!(error instanceof IntegrationError)) throw error;
    throw new IntegrationError(error.message, "infrastructure");
  }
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

export function run(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  label: string,
  stdout: "pipe" | "ignore" | number = "ignore",
): string {
  const result = spawnSync(executable, args, {
    cwd, env, encoding: "utf8", stdio: ["ignore", stdout, "ignore"],
  });
  if (result.error) {
    throw new IntegrationError(`${label} could not start (${(result.error as NodeJS.ErrnoException).code ?? "spawn error"})`, "infrastructure");
  }
  if (result.status !== 0) {
    const failure = result.signal ? `signal ${result.signal}` : `exit ${result.status}`;
    throw new IntegrationError(`${label} failed (${failure})`, "command");
  }
  return typeof result.stdout === "string" ? result.stdout.trim() : "";
}

export function withinDatabase(
  workspace: string,
  database: Database,
  version: string | undefined,
  env: NodeJS.ProcessEnv,
  test: (env: NodeJS.ProcessEnv) => void,
) {
  if (database === "none") return test(env);

  // A short path also keeps the PostgreSQL socket below Unix path-length limits.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "xpell-db-")));
  chmodSync(dir, 0o700);
  let data: string | undefined;
  let control: string | undefined;
  let starting = false;

  try {
    const dbEnv = { ...env, DB_PROVIDER: database };
    if (database === "sqlite") {
      test({ ...dbEnv, XPELL_INTEGRATION_SQLITE: join(dir, "test.sqlite") });
      return;
    }
    const binDir = process.env.XPELL_INTEGRATION_PG_BIN;
    const bin = (name: string) => binDir ? join(binDir, name) : name;
    for (const tool of ["initdb", "pg_ctl", "postgres"]) {
      const actual = postgresCheck(() => run(bin(tool), ["--version"], workspace, env, tool, "pipe"));
      const expected = `${tool} (PostgreSQL) ${version}`;
      if (actual !== expected && !(actual.startsWith(expected + " (") && actual.endsWith(")"))) {
        throw new IntegrationError(`${tool} requires PostgreSQL ${version}`, "infrastructure");
      }
    }
    data = join(dir, "data");
    control = bin("pg_ctl");
    const socket = join(dir, "socket");
    mkdirSync(socket, { mode: 0o700 });
    postgresCheck(() => run(bin("initdb"), ["-D", data, "--username=xpell", "--auth=trust", "--locale=C", "--encoding=UTF8"],
      dir, env, "PostgreSQL initialization"));
    const quotedSocket = "'" + socket.replace(/'/g, "'\\''") + "'";
    starting = true;
    postgresCheck(() => run(control, ["-D", data, "-o", "-h '' -k " + quotedSocket, "-w", "start"],
      dir, env, "PostgreSQL startup"));
    test({ ...dbEnv, PGHOST: socket, PGPORT: "5432", PGUSER: "xpell", PGDATABASE: "postgres" });
  } finally {
    if (starting) {
      try {
        run(control, ["-D", data, "status"], dir, env, "PostgreSQL status");
        postgresCheck(() => run(control, ["-D", data, "-m", "fast", "-w", "stop"], dir, env, "PostgreSQL cleanup"));
      } catch (error) {
        // pg_ctl status exits 3 when the server is no longer running.
        if (!(error instanceof IntegrationError) || error.message !== "PostgreSQL status failed (exit 3)") throw error;
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}
