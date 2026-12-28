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

/** The parent waits on a child that waits on its model. */
const waiting = (entries: Entry[]) =>
  entries.some(({ called }) => called === "wait_agent") &&
  entries.some(({ agent }) => agent?.startsWith("child"));

/** Kills a session once `ready` accepts its log, then recovers it. */
async function crash(mode: Mode, ready = waiting) {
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
      if (ready(entries)) break;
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
    const told = second.flatMap(({ text }): Block[] => (text ? JSON.parse(text) : []));
    return {
      agents: agents!.map(({ agent_id, status }) => ({ agent_id, status })),
      children: [
        ...new Set(second.flatMap(({ agent }) => (agent?.startsWith("child") ? agent : []))),
      ],
      called: second.flatMap(({ called }) => called ?? []),
      result: (call: string) =>
        JSON.stringify(told.findLast(({ tool_use_id }) => tool_use_id?.endsWith(call))?.content),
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

// "first cell" gives the parent's saved cell the number a resumed child's first cell would get if
// IDs started over. Without patch 27 the two agents then run each other's code.
for (const mode of ["first cell", "second cell"] as const)
  test(`a child spawned in a host cell resumes once and its parent gets the result: ${mode}`, async () => {
    const { agents, children, result } = await crash(mode);
    assert.deepEqual(children, ["child 1"]);
    assert.deepEqual(agents, [
      { agent_id: 1, status: { state: "completed", output: "CHILD RESULT" } },
    ]);
    assert.match(result("spawn_wait"), /SPAWNED .*WAITED .*CHILD RESULT/);
  });

// A cell that yielded is not recovered once its result is saved. Its ID must then fail and never
// reach a cell opened after the crash.
const held = (entries: Entry[]) => entries.some(({ called }) => called === "wait");
for (const action of ["wait", "terminate"] as const) {
  test(`${action} with the ID of a cell from before a crash fails`, async () => {
    const { result } = await crash(`${action} alone`, held);
    assert.match(result("old_wait"), /exec cell \d+ is not running/);
  });

  test(`${action} with the ID of a cell from before a crash leaves the agent's new cell alone`, async () => {
    const { result } = await crash(`${action} beside its new cell`, held);
    assert.match(result("new_wait"), /Script running with cell ID/);
    assert.match(result("old_wait"), /exec cell \d+ is not running/);
  });

  test(`${action} with the ID of a cell from before a crash leaves a child's cells alone`, async () => {
    const { result } = await crash(`${action} beside a child`, held);
    assert.match(result("old_wait"), /exec cell \d+ is not running/);
    for (const cell of ["child_1", "child_2"])
      assert.match(result(cell + "_wait"), /Script running with cell ID/);
  });
}
