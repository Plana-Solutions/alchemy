// What a Stop ends: the stopped turn's cells, commands and children, and nothing of another turn's.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import * as HostCells from "../dist/HostCells.js";
import { AgentRuntime } from "../dist/index.js";
import { open } from "../dist/node/Sql.js";
import * as Claude from "./support/claude.ts";

const module = await WebAssembly.compile(
  readFileSync(new URL("../dist/nanocode_wasm_front.wasm", import.meta.url)),
);
const timeout = 30_000;
let replies = 0;
type Runtime = Awaited<ReturnType<typeof AgentRuntime.instantiate>>;
type Reply = Claude.Block | Promise<Claude.Block>;

const spawning = (task: string) => ({
  role: "worker",
  task,
  harness: null,
  model: null,
  thinking: null,
  reasoning_mode: null,
  output_contract: null,
});

/** Opens the session kept at `path`. `run NAME` commands run until aborted, `tick NAME` ones count. */
async function session(
  path: string,
  cells: boolean,
  script: (results: Map<string, string>, asked: string, signal: AbortSignal) => Reply,
) {
  const sql = open(path);
  const runtime: Runtime = await AgentRuntime.instantiate(module, sql, { published() {} });
  const commands = new Map<string, AbortSignal>();
  const ticks = new Map<string, number>();
  await runtime.open(
    {
      scope: "s",
      session_id: "01a22500-0000-7000-8000-000000000005",
      provider: "claude",
      model: Claude.model,
      endpoint: Claude.endpoint,
      subscription: false,
      workspace: "/workspace",
      claude_orchestration: cells ? "code_mode" : "direct",
      host_cells: cells,
      subagents: true,
      subagent_facts: "resume",
      hands: false,
      tools: [],
    },
    {
      ...(cells ? { cells: HostCells.create() } : {}),
      workspace: {
        read: async () => null,
        write: async () => {},
        remove: async () => {},
        run: ({ command }, signal) => {
          const [, kind, name] = /(run|tick) (\w+)/.exec(command)!;
          if (kind === "tick") {
            ticks.set(name!, (ticks.get(name!) ?? 0) + 1);
            return Promise.resolve({ exit_code: 0, stdout: "", stderr: "", truncated: false });
          }
          commands.set(name!, signal);
          return new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason)),
          );
        },
      },
      async dispatch({ body }, signal) {
        const request: Claude.Request = await new Response(body).json();
        const asked = JSON.stringify(request.messages);
        // A child sees its task only, and the root its newest turn last.
        const who = asked.match(/TURN \w+/g)?.at(-1) ?? /CHILD \w+/.exec(asked)![0];
        return Claude.reply("m" + ++replies, [
          await script(Claude.results(request), who, signal),
        ]);
      },
    },
  );
  const drive = async (id: string) => {
    while ((await runtime.pending("s")).some(({ report }) => report.request_id === id)) {
      const driven = await runtime.drive(id);
      if (driven.waiting) await sleep(10);
    }
  };
  return {
    runtime,
    ticks,
    /** The commands still running. */
    running: () => [...commands].flatMap(([name, { aborted }]) => (aborted ? [] : [name])).sort(),
    reasons: () =>
      new Map([...commands].map(([name, { reason }]) => [name, (reason as Error | undefined)?.name])),
    drive,
    start: async (turn: string) => {
      await runtime.submit("s", { request_id: turn, prompt: "TURN " + turn, metadata: {} });
      return drive(turn).catch(() => {});
    },
    close: async () => {
      await runtime.dispose();
      sql.close();
    },
  };
}

/** Copies a session's file as a crash at this moment leaves it. */
function crash(path: string, copy: string) {
  for (const suffix of ["", "-wal", "-shm"])
    try {
      copyFileSync(path + suffix, copy + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
}

async function until(what: string, check: () => boolean) {
  for (let tries = 0; tries < 400; tries++) {
    if (check()) return;
    await sleep(20);
  }
  assert.fail("never: " + what);
}

const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

const call = (cells: boolean, id: string, name: string, input: object) =>
  cells
    ? Claude.use(id, "exec", {
        code: `text(JSON.stringify(await tools.${name}(${JSON.stringify(input)})))`,
      })
    : Claude.use(id, name, input);
const ticking = (name: string, yields: boolean) =>
  `${yields ? "yield_control();" : '// @exec: {"yield_time_ms": 60000}\n'} for (;;) { await tools.Bash({ command: "tick ${name}" }); await new Promise((next) => setTimeout(next, 30)); }`;

/**
 * Turn `first` finishes and leaves a background command of its own and one of its child's. Turn
 * `second` is stopped while it has both, a working child and, with `cells`, a cell that yielded.
 */
const script =
  (cells: boolean, finish: Promise<void>) =>
  (results: Map<string, string>, who: string, signal: AbortSignal): Reply => {
    const [kind, turn] = who.split(" ") as [string, string];
    const name = kind === "CHILD" ? turn + "_child" : turn;
    if (!results.has(name + "_bash"))
      return call(cells, name + "_bash", "Bash", {
        command: "run " + name,
        run_in_background: true,
      });
    if (kind === "CHILD") {
      if (turn === "second") return untilAborted(signal);
      return results.has(name + "_submit")
        ? Claude.say("FINISHED")
        : call(cells, name + "_submit", "submit_result", { output: "RESULT " + turn });
    }
    if (!results.has(turn + "_spawn"))
      return call(cells, turn + "_spawn", "spawn_agent", spawning("CHILD " + turn));
    if (cells && !results.has(turn + "_cell"))
      return Claude.use(turn + "_cell", "exec", { code: ticking(turn, true) });
    if (turn === "second") return untilAborted(signal);
    return finish.then(() => Claude.say("FINISHED"));
  };

type Script = Parameters<typeof session>[2];
const recording =
  (asked: string[], run: Script): Script =>
  (results, who, signal) => {
    asked.push(who);
    return run(results, who, signal);
  };

async function twoTurns(
  path: string,
  cells: boolean,
  asked: string[] = [],
  /** Runs while the second turn works. */
  meanwhile?: (runtime: Runtime, running: () => string[]) => unknown,
) {
  const finish = Promise.withResolvers<void>();
  const host = await session(path, cells, recording(asked, script(cells, finish.promise)));
  const ticked = (turn: string) => !cells || (host.ticks.get(turn) ?? 0) > 2;
  const first = host.start("first");
  await until("the first turn works", () => host.running().length === 2 && ticked("first"));
  finish.resolve();
  await first;
  const second = host.start("second");
  await until("the second turn works", () => host.running().length === 4 && ticked("second"));
  await meanwhile?.(host.runtime, host.running);
  asked.length = 0;
  await host.runtime.cancel("s", "second", {});
  await second;
  return host;
}

for (const cells of [false, true]) {
  const mode = cells ? "code_mode" : "direct";

  test(`a Stop ends its own turn's work and no other turn's: ${mode}`, { timeout }, async () => {
    const host = await twoTurns(":memory:", cells);
    try {
      assert.equal((await host.runtime.turn("s", "first"))?.report.status, "completed");
      assert.equal((await host.runtime.turn("s", "second"))?.report.status, "cancelled");
      assert.deepEqual(host.running(), ["first", "first_child"]);
      assert.equal(host.reasons().get("second"), "AbortError");
      assert.equal(host.reasons().get("second_child"), "AbortError");
      const ticks = host.ticks.get("second");
      const agents = await host.runtime.subagents.agents();
      assert.ok(agents.every(({ status }) => status.state !== "running"));
      await sleep(300);
      assert.equal(host.ticks.get("second"), ticks);
      assert.deepEqual(host.running(), ["first", "first_child"]);
    } finally {
      await host.close();
    }
    assert.equal(host.reasons().get("first"), "SessionClosed");
    assert.equal(host.reasons().get("first_child"), "SessionClosed");
  });

  test(`a Stop of a queued turn leaves the running one alone: ${mode}`, { timeout }, async () => {
    let checked = false;
    const host = await twoTurns(":memory:", cells, [], async (runtime, running) => {
      await runtime.submit("s", { request_id: "queued", prompt: "TURN queued", metadata: {} });
      await runtime.cancel("s", "queued", {});
      await sleep(300);
      assert.equal((await runtime.turn("s", "queued"))?.report.status, "cancelled");
      assert.deepEqual(running(), ["first", "first_child", "second", "second_child"]);
      const agents = await runtime.subagents.agents();
      assert.deepEqual(agents.map(({ status }) => status.state), ["completed", "running"]);
      checked = true;
    });
    await host.close();
    assert.ok(checked);
  });

  // KNOWN UPSTREAM DEFECT: the engine ends a stopped turn's children the way it closes a session,
  // which takes no new children until it is opened again.
  test(`the next turn after a Stop starts a child: ${mode}`, { timeout, todo: true }, async () => {
    const host = await twoTurns(":memory:", cells);
    try {
      await host.start("third");
      assert.equal((await host.runtime.turn("s", "third"))?.report.status, "completed");
      assert.ok(host.running().includes("third"));
      assert.ok(host.running().includes("third_child"), "the child never ran");
    } finally {
      await host.close();
    }
  });

  for (const crashed of [false, true])
    test(`a stopped child stays stopped in a reopened session${crashed ? ", after a crash" : ""}: ${mode}`, { timeout }, async () => {
      const directory = mkdtempSync(join(tmpdir(), "stopped-turn-"));
      const [path, copy] = ["session.db", "crashed.db"].map((name) => join(directory, name));
      const asked: string[] = [];
      const reopen = (at: string) =>
        session(at, cells, recording(asked, script(cells, Promise.resolve())));
      try {
        const before = await twoTurns(path!, cells, asked, () => crashed && crash(path!, copy!));
        await before.close();
        assert.deepEqual(asked, [], "the Stop asked a model for more");
        if (crashed) {
          // The Stop reaches the process that recovers the session.
          const recovered = await reopen(copy!);
          await recovered.runtime.cancel("s", "second", {});
          await recovered.drive("second").catch(() => {});
          assert.equal((await recovered.runtime.turn("s", "second"))?.report.status, "cancelled");
          await recovered.close();
          asked.length = 0;
        }
        const host = await reopen(crashed ? copy! : path!);
        try {
          await sleep(500);
          assert.deepEqual(asked, []);
          await host.start("third");
          assert.equal((await host.runtime.turn("s", "third"))?.report.status, "completed");
          assert.deepEqual(host.running(), ["third", "third_child"]);
          assert.ok(!asked.includes("CHILD second"));
        } finally {
          await host.close();
        }
      } finally {
        rmSync(directory, { recursive: true });
      }
    });
}

test("a Stop ends a cell recovered after a crash, and not the next turn's", { timeout }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "stopped-turn-"));
  const cellThenDone = (results: Map<string, string>, who: string): Reply => {
    const turn = who.split(" ")[1]!;
    if (!results.has(turn + "_cell"))
      return Claude.use(turn + "_cell", "exec", { code: ticking(turn, turn === "second") });
    if (!results.has(turn + "_wait"))
      return Claude.use(turn + "_wait", "wait", {
        cell_id: /cell ID (\d+)/.exec(results.get(turn + "_cell")!)![1],
        yield_time_ms: 300,
      });
    return Claude.say("FINISHED");
  };
  const life = await session(join(directory, "first.db"), true, cellThenDone);
  void life.start("first");
  await until("the cell runs", () => (life.ticks.get("first") ?? 0) > 2);
  crash(join(directory, "first.db"), join(directory, "second.db"));
  await life.close();
  const host = await session(join(directory, "second.db"), true, cellThenDone);
  try {
    const first = host.drive("first").catch(() => {});
    await until("the cell runs again", () => (host.ticks.get("first") ?? 0) > 2);
    await host.runtime.cancel("s", "first", {});
    await first;
    const ticks = host.ticks.get("first");
    await host.start("second");
    assert.equal((await host.runtime.turn("s", "first"))?.report.status, "cancelled");
    assert.equal((await host.runtime.turn("s", "second"))?.report.status, "completed");
    assert.equal(host.ticks.get("first"), ticks);
    // It ticked through the yield and the wait.
    assert.ok(host.ticks.get("second")! > 5, String(host.ticks.get("second")));
  } finally {
    await host.close();
    rmSync(directory, { recursive: true });
  }
});
