import { describe, expect, it } from "vitest";
import { resolveTarget, type TargetDeps } from "./target.js";
import { NoLocalServerError } from "./local-provider.js";
import { applyTarget, buildRunPlan, workerCommand } from "../cli/commands/worker.js";
import { explicitCloudRequest } from "./run/execute.js";
import type { RunContext } from "../cli/define.js";
import { parseArgs } from "../cli/parse.js";

const prov = (baseUrl: string) => ({ enabled: true, protocol: "anthropic", baseUrl, keyFile: null, models: { default: "m" }, env: {} });
const deps = (up: boolean): TargetDeps =>
  ({
    workers: { providers: { "gyro-l": prov("http://127.0.0.1:9101") }, nativeModels: {}, active: null },
    logDir: "/nonexistent-pai-test-logdir",
    env: {},
    check: async () => up,
    localFailures: () => 0,
  }) as unknown as TargetDeps;

describe("--where local", () => {
  it("never reroutes to the cloud, even for a task the classifier calls cloud", async () => {
    const t = await resolveTarget({ where: "local", label: "Install devices (#1)", task: "migrate the device installer" }, deps(true));
    expect(t.provider).toBe("gyro-l");
    expect(t.description).toMatch(/^local: gyro-l/);
  });
  it("refuses when no local runtime is running", async () => {
    await expect(resolveTarget({ where: "local", label: "x" }, deps(false))).rejects.toBeInstanceOf(NoLocalServerError);
  });
  it("applyTarget pins the run through --local: localFlag, no providerFlag, no escalation", async () => {
    const plan: any = { kind: "run", run: { claudeArgs: [], label: "l" } };
    const ctx = { args: {}, opts: { where: "local" }, dryRun: false, rest: [] } as RunContext;
    await applyTarget(ctx, plan, async () => ({ provider: "gyro-l", description: "local: gyro-l" }));
    expect(plan.run.localFlag).toBe(true);
    expect(plan.run.providerFlag).toBeUndefined();
    expect(plan.run.noEscalate).toBe(true);
  });
});

describe("explicit cloud request is inherited by an L2", () => {
  const run = async (opts: Record<string, unknown>, intent: "cloud" | undefined, parentNow = false) => {
    const seen: any[] = [];
    const plan: any = { kind: "run", run: { claudeArgs: [], label: "l" } };
    const ctx = { args: {}, opts, dryRun: false, rest: [] } as RunContext;
    process.env.PAI_WORKER_ID = "parent-1";
    try {
      await applyTarget(ctx, plan, async (i: any) => (seen.push(i), { provider: i.where === "cloud" ? "cl" : undefined, description: "d" }) as any, () => intent, () => parentNow);
    } finally {
      delete process.env.PAI_WORKER_ID;
    }
    return seen;
  };
  it("parent --cloud --now: child inherits cloud and now", async () => {
    expect((await run({}, "cloud", true))[0]).toMatchObject({ where: "cloud", now: true });
  });
  it("parent --cloud without --now: child gets no now", async () => {
    expect((await run({}, "cloud", false))[0]?.now).toBeFalsy();
  });
  it("parent routeIntent cloud, child without route flags: where cloud", async () => {
    expect((await run({}, "cloud"))[0]?.where).toBe("cloud");
  });
  it("parent routeIntent cloud, child --local: stays local", async () => {
    expect((await run({ local: true }, "cloud")).length).toBe(0);
  });
  it("parent without routeIntent: no change", async () => {
    expect((await run({}, undefined)).length).toBe(0);
  });
  it("real CLI argv: --cloud / --where cloud / --urgent / --now / none reach explicitCloudRequest", () => {
    const runCmd = workerCommand.subcommands!.find((c) => c.name === "run")!;
    const planOf = (argv: string[]) => buildRunPlan(parseArgs(runCmd, ["--class", "orchestrate", ...argv, "-p", "x"]));
    const runOf = (argv: string[]) => {
      const p = planOf(argv);
      if (p.kind !== "run") throw new Error("expected run plan");
      return p.run;
    };
    expect(explicitCloudRequest(runOf(["--cloud", "--label", "l"]))).toBe(true);
    expect(explicitCloudRequest(runOf(["--where", "cloud"]))).toBe(true);
    expect(explicitCloudRequest(runOf(["--urgent"]))).toBe(true);
    expect(explicitCloudRequest(runOf(["--cloud", "--now"]))).toBe(true);
    expect(explicitCloudRequest(runOf(["--label", "l"]))).toBe(false);
  });
  it("explicitCloudRequest: --urgent yes, no flags no", async () => {
    expect(explicitCloudRequest({ urgent: true })).toBe(true);
    expect(explicitCloudRequest({ whereFlag: "cloud" })).toBe(true);
    expect(explicitCloudRequest({})).toBe(false);
  });
});
