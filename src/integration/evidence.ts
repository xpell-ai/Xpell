import { release } from "node:os";
import type { Database, Manifest } from "./manifest.js";
import { fingerprint } from "./provenance.js";
import type { IntegrationError } from "./runner.js";

export type Stage = "prepare" | "lock" | "build" | "test" | "pack";

export interface Execution {
  platform: string;
  arch: string;
  os_release: string;
  node: string;
  node_abi: string;
  pnpm?: string;
}

export function execution(pnpm?: string): Execution {
  return {
    platform: process.platform, arch: process.arch, os_release: release(),
    node: process.versions.node, node_abi: process.versions.modules, pnpm,
  };
}

export interface Check {
  package?: string;
  executable: string;
  definition_sha256: string;
  pnpm_script_resolved?: boolean;
  timeout_ms: number;
  database: { backend: Database; version?: string };
}

export interface Step {
  stage: Stage;
  id: string;
  invocation?: string;
  status: "passed" | "failed";
  execution?: Execution;
  check?: Check;
  kind?: IntegrationError["kind"];
  detail?: string;
  cleanup?: string;
}

export function latestSteps(steps: Step[]) {
  const invocations = new Map(steps.map(step => [step.stage, step.invocation]));
  return new Map(steps.filter(step => step.invocation === invocations.get(step.stage))
    .map(step => [`${step.stage}/${step.id}`, step]));
}

export function definition(
  command: string[], timeout: number, pkg?: string, backend: Database = "none", version?: string,
  script?: string | (string | undefined)[], output_dirs?: string[],
): Check {
  return { package: pkg, executable: command[0], definition_sha256: fingerprint({ command, script, output_dirs }),
    pnpm_script_resolved: command[0] === "pnpm" ? script !== undefined : undefined,
    timeout_ms: timeout, database: { backend, version } };
}

export function pnpmScript(args: string[], scripts: Record<string, string> = {}) {
  const [verb, ...params] = args;
  const [name, ...scriptArgs] = verb === "test" ? ["test", ...params] : params;
  if (!["test", "run", "run-script"].includes(verb) || !/^[a-zA-Z0-9][a-zA-Z0-9:._-]*$/.test(name ?? "")) {
    return undefined;
  }
  // Options before "--" can change pnpm's target directory or package selection.
  const separator = scriptArgs.indexOf("--");
  const options = separator < 0 ? scriptArgs : scriptArgs.slice(0, separator);
  if (options.some(arg => arg.startsWith("-")) || !Object.hasOwn(scripts, name) || typeof scripts[name] !== "string") {
    return undefined;
  }
  return [scripts[name], scripts["pre" + name], scripts["post" + name]];
}

export function compare(step: Step, baseline: Step | undefined, comparisonRequested: boolean) {
  if (step.status === "failed" && step.kind !== "command") return `${step.kind} blocker`;
  if (!comparisonRequested || !step.check) return undefined;
  if (!baseline) return "baseline result unavailable";
  if (step.stage === "test" && step.check.executable === "pnpm" &&
    baseline.check?.executable === "pnpm" && (!step.check.pnpm_script_resolved || !baseline.check.pnpm_script_resolved)) {
    return "incomparable: pnpm script definition unavailable";
  }
  if (!baseline.check || fingerprint(step.check) !== fingerprint(baseline.check)) {
    return "incomparable: check definition differs";
  }
  if (!step.execution?.pnpm || !baseline.execution?.pnpm ||
    fingerprint(step.execution) !== fingerprint(baseline.execution)) {
    return "incomparable: execution environment differs";
  }
  if (step.check.database.backend !== "none" && !step.check.database.version) {
    return "incomparable: database version unavailable";
  }
  if (baseline.status === "failed" && baseline.kind !== "command") return "baseline check blocked";
  if (step.status === "passed") return "comparable";
  return baseline.status === "passed" ? "candidate failure after baseline pass" : "also failed in baseline";
}

export function sourceDeltas(
  manifest: Manifest, current: Record<string, string>,
  baseline: Manifest, previous: Record<string, string>,
) {
  const ids = new Set([...Object.keys(previous), ...Object.keys(current)]);
  return [...ids].sort().flatMap(id => {
    const from = Object.hasOwn(previous, id) ? previous[id] : undefined;
    const to = Object.hasOwn(current, id) ? current[id] : undefined;
    const oldSource = baseline.sources.find(source => source.id === id);
    const newSource = manifest.sources.find(source => source.id === id);
    const oldExport = oldSource && { path: oldSource.path, exclude: oldSource.exclude ?? [] };
    const newExport = newSource && { path: newSource.path, exclude: newSource.exclude ?? [] };
    if (from === to && JSON.stringify(oldExport) === JSON.stringify(newExport)) return [];
    return [{ id, from, to, old_export: oldExport, new_export: newExport }];
  });
}
