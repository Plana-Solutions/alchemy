import { describe, expect, test } from "@alchemy.run/test";
import type { AgentProps } from "@alchemy.run/nanocode/Cloudflare/Agent";
import type { SplitProps } from "@alchemy.run/nanocode/Cloudflare/Split";
import * as Redacted from "effect/Redacted";
import * as fs from "node:fs";
import * as path from "node:path";

describe("Nanocode Plans OAuth wiring", { tags: ["unit", "provider:nanocode"] }, () => {
  test("SessionObjects re-exports AgentSession and PlanVault", () => {
    const objectsSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../../nanocode/src/Cloudflare/SessionObjects.ts"),
      "utf8",
    );
    expect(objectsSrc).toContain("AgentSession");
    expect(objectsSrc).toContain('export { PlanVault } from "nanocode-ts/plans/cloudflare"');
  });

  test("Split and Agent accept plans config and exempt /plans routes from process session gate", () => {
    const splitSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../../nanocode/src/Cloudflare/Split.ts"),
      "utf8",
    );
    const agentSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../../nanocode/src/Cloudflare/Agent.ts"),
      "utf8",
    );
    const runnerSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../../nanocode/src/Cloudflare/AgentRunner.ts"),
      "utf8",
    );

    expect(splitSrc).toContain('PlanVault: DurableObject("PlanVault")');
    expect(splitSrc).toContain('PLANS: DurableObject("PlanVault", { scriptName: objects.workerName })');
    expect(splitSrc).toContain("PLAN_SECRET: plans.secret");

    expect(agentSrc).toContain("plans?:");
    expect(agentSrc).toContain("payers?: readonly Contracts.Payer[]");
    expect(agentSrc).toContain("...(plans?.payers ? { payers: plans.payers } : {})");

    expect(runnerSrc).toContain("plans: (env as Env).PLANS");
    expect(runnerSrc).toContain("payers: settings.payers");
    expect(runnerSrc).toContain("isPlansRoute");
    expect(runnerSrc).toContain("/^\\/plans(?:\\/|$)/.test");
  });

  test("SplitProps and AgentProps type-check with plans configuration", () => {
    const secret = Redacted.make("a".repeat(64));
    const splitPlans: SplitProps["plans"] = { secret };
    const agentPlans: AgentProps["plans"] = { secret, payers: ["deployment", "plan"] };
    expect(Redacted.value(splitPlans.secret).length).toBe(64);
    expect(agentPlans.payers).toEqual(["deployment", "plan"]);
  });
});
