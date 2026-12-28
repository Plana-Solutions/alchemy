import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Mode } from "./support/recovery-host.ts";

const host = fileURLToPath(new URL("./support/recovery-host.ts", import.meta.url));

type Entry = {
  life: "1" | "2";
  /** A model request: who sent it and what it told the model. */
  agent?: string;
  text?: string;
  called?: string;
  agents?: { agent_id: number; status: unknown }[];
  report?: { status: string };
};
type Block = { tool_use_id?: string; content?: unknown; text?: string };

/** Kills a session while its parent waits on a child that waits on its model, then recovers it. */
async function crash(mode: Mode) {
  const directory = mkdtempSync(join(tmpdir(), "nanocode-recovery-"));
  const log = join(directory, "log");
  const read = (): Entry[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .slice(0, -1)
          .map((line) => JSON.parse(line))
      : [];
  const start = (life: string): { process: ChildProcess; exit: Promise<number | null> } => {
    const child = spawn(process.execPath, [host, join(directory, "s.db"), log, mode, life], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    return { process: child, exit: new Promise((resolve) => child.once("exit", resolve)) };
  };
  const first = start("1");
  try {
    for (const end = Date.now() + 20_000; ; await sleep(50)) {
      const entries = read();
      const waiting = entries.some(({ called }) => called === "wait_agent");
      if (waiting && entries.some(({ agent }) => agent?.startsWith("child"))) break;
      assert.ok(Date.now() < end, "the first life never waited: " + JSON.stringify(entries));
    }
    // Leave time for anything the runtime saves on its own while it waits.
    await sleep(1000);
  } finally {
    first.process.kill("SIGKILL");
    await first.exit;
  }
  const recovery = start("2");
  const timeout = setTimeout(() => recovery.process.kill("SIGKILL"), 60_000);
  try {
    assert.equal(await recovery.exit, 0, JSON.stringify(read()));
    const second = read().filter((entry) => entry.life === "2");
    const { agents, report } = second.at(-1)!;
    assert.equal(report?.status, "completed", JSON.stringify(report));
    const told: Block[] = JSON.parse(second.findLast(({ agent }) => agent === "parent")!.text!);
    return {
      agents: agents!.map(({ agent_id, status }) => ({ agent_id, status })),
      children: [...new Set(second.flatMap(({ agent }) => (agent?.startsWith("child") ? agent : [])))],
      called: second.flatMap(({ called }) => called ?? []),
      result: (call: string) =>
        JSON.stringify(told.find(({ tool_use_id }) => tool_use_id?.endsWith(call))?.content),
    };
  } finally {
    clearTimeout(timeout);
    rmSync(directory, { recursive: true, force: true });
  }
}

// The spawn's result is not saved before `wait_agent` settles, so a crash loses the child. The
// model is told so and may spawn again. A host must not promise that a direct child survives.
test("a crash during wait_agent loses a child spawned by a direct call", async () => {
  const { agents, children, result } = await crash("direct");
  assert.deepEqual({ agents, children }, { agents: [], children: [] });
  assert.match(result("spawn_agent"), /interrupted by a host crash; outcome unknown/);
  assert.match(result("wait_agent"), /unknown agent_id 1/);
});

test("a child spawned in a host cell resumes once and its parent gets the result", async () => {
  const { agents, children, result } = await crash("second cell");
  assert.deepEqual(children, ["child 1"]);
  assert.deepEqual(agents, [
    { agent_id: 1, status: { state: "completed", output: "CHILD RESULT" } },
  ]);
  assert.match(result("spawn_wait"), /SPAWNED .*WAITED .*CHILD RESULT/);
});

// KNOWN DEFECT, in upstream's `host_cells.rs`. A recovered cell takes its saved ID back, and new
// cells count from 1 in each process. Here the parent's saved cell is 1, and the resumed child
// opens a cell first and gets 1 too. Each agent then runs the other's code: the parent calls
// `submit_result`, the child spawns a second child. This pins it so that a fix is noticed: when
// this test fails, expect what the test above expects.
test("KNOWN DEFECT: a recovered cell and a resumed child's cell swap code", async () => {
  const { agents, called, children, result } = await crash("first cell");
  assert.match(result("spawn_wait"), /submit_result is only available to subagents/);
  assert.deepEqual(children, ["child 1", "child 2"]);
  assert.equal(agents.length, 2);
  assert.equal(called.filter((tool) => tool === "spawn_agent").length, 1);
});
