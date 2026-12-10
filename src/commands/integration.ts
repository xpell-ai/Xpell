import { IntegrationError } from "../integration/runner.js";
import { openWorkspace, prepare } from "../integration/workspace.js";

const usage = `Usage:
  xpell integration prepare <manifest.json>
  xpell integration lock <workspace>
  xpell integration build <workspace>
  xpell integration test <workspace>
  xpell integration pack <workspace>
  xpell integration report <workspace> [baseline-workspace]`;

export async function runIntegration(args: string[]): Promise<number> {
  const [stage, path, baseline, ...extra] = args;
  if (!stage || stage === "--help" || stage === "help") {
    console.log(usage);
    return 0;
  }
  if (!path || extra.length || (baseline && stage !== "report")) {
    console.error(usage);
    return 1;
  }
  const lifecycle = new AbortController();
  const interrupt = () => lifecycle.abort();
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    switch (stage) {
      case "prepare":
        await prepare(path, lifecycle.signal);
        return 0;
      case "lock":
      case "build":
      case "test":
      case "pack":
        await openWorkspace(path, lifecycle.signal).run(stage);
        return 0;
      case "report":
        openWorkspace(path, lifecycle.signal).report(baseline ? openWorkspace(baseline, lifecycle.signal).state : undefined);
        return 0;
      default:
        console.error(usage);
        return 1;
    }
  } catch (error) {
    console.error(error instanceof IntegrationError ? error.message : "Could not process integration input.");
    if (error instanceof IntegrationError && error.cleanup) console.error("Cleanup failed: " + error.cleanup);
    return 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}
