import assert from "node:assert/strict";
import { test } from "node:test";
import seconds from "./scenario-seconds.json" with { type: "json" };
import { balanceScenarios } from "./scenario-shards.ts";

for (const [version, measurements] of Object.entries(seconds)) {
  test(`sharding T3 ${version} schedules every slow and unmeasured case once`, () => {
    const files = [...Object.keys(measurements), "new-upstream-scenario"].map(
      (name) => `scenarios/${name}.e2e.ts`,
    );
    for (const count of [1, 2, 8, files.length]) {
      const groups = balanceScenarios(files, version, count);
      assert.equal(groups.length, count);
      assert.deepEqual(groups.flatMap((group) => group.files).sort(), files.toSorted());
      assert(groups.every((group) => group.files.length > 0));
      assert.deepEqual(groups, balanceScenarios(files, version, count));
    }
  });
}
test("a shard count cannot create empty jobs", () => {
  for (const count of [0, -1, 1.5, 2, Infinity]) {
    assert.throws(() => balanceScenarios(["scenarios/demo.e2e.ts"], "new", count));
  }
});
