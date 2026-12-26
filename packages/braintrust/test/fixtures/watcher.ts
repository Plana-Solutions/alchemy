import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as local from "../../src/AgentTracing/internal/launchd.ts";

assert.match(homedir(), /^\/tmp\/alchemy-bt-test-\w+$/);
const checkpoint = join(homedir(), ".local/state/alchemy-bt/state.json");
const props = {
  binary: process.env.BT_BIN!,
  projectId: crypto.randomUUID(),
  orgName: "test",
  agents: ["codex"],
  credential: { type: "keychain", service: "test", account: "test" },
} as const;
assert.equal(await local.read(), undefined);
try {
  const job = await local.install(props, "test");
  assert(job.running);
  assert.equal(job.version, await local.version(props));
  await assert.rejects(local.remove("other"), local.InstallError);
  const updated = await local.install({ ...props, agents: ["claude"] }, "test", job);
  assert(updated.running);
  assert(existsSync(checkpoint));
} finally {
  await local.remove("test");
  await local.remove("test");
}
assert.equal(await local.read(), undefined);
assert(!existsSync(checkpoint));
