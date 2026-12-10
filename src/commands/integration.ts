import { IntegrationError } from "../integration/runner.js";
import { openWorkspace, prepare } from "../integration/workspace.js";

const usage = `Usage:
  xpell integration prepare <manifest.json>
  xpell integration lock <workspace>
  xpell integration build <workspace>
  xpell integration test <workspace>
  xpell integration pack <workspace>
  xpell integration report <workspace> [baseline-workspace]`;

export function runIntegration(args: string[]): number {
  const [stage, path, baseline, ...extra] = args;
  if (!stage || stage === "--help" || stage === "help") {
    console.log(usage);
    return 0;
  }
  if (!path || extra.length || (baseline && stage !== "report")) {
    console.error(usage);
    return 1;
  }
  try {
    switch (stage) {
      case "prepare":
        prepare(path);
        return 0;
      case "lock":
      case "build":
      case "test":
      case "pack":
        openWorkspace(path).run(stage);
        return 0;
      case "report":
        openWorkspace(path).report(baseline ? openWorkspace(baseline).state : undefined);
        return 0;
      default:
        console.error(usage);
        return 1;
    }
  } catch (error) {
    console.error(error instanceof IntegrationError ? error.message : "Could not process integration input.");
    return 1;
  }
}
