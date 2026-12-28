// One life of a process that hosts a session on a SQLite file. The test kills the first life while
// an agent waits on its model, then starts a second one on the same file.
import { appendFileSync, readFileSync } from "node:fs";
import * as HostCells from "../../dist/HostCells.js";
import { AgentRuntime } from "../../dist/index.js";
import * as Sql from "../../dist/node/Sql.js";
import * as Claude from "./claude.ts";

export type Mode =
  | "direct"
  | "first cell"
  | "second cell"
  /** The parent waits on, or terminates, a cell that yielded before the crash. */
  | `${"wait" | "terminate"} ${"alone" | "beside its new cell" | "beside a child"}`;

const [path, log, mode, life] = process.argv.slice(2) as [string, string, Mode, string];
const cells = mode !== "direct";
const write = (entry: unknown) => appendFileSync(log, JSON.stringify(entry) + "\n");

const spawn = {
  role: "worker",
  task: "CHILD TASK",
  harness: null,
  model: null,
  thinking: null,
  reasoning_mode: null,
  output_contract: null,
};
// Each step has its own call ID, as the provider would give it.
let step = 0;
const call = (name: string, input: object) => {
  const id = "life" + life + "_" + ++step + "_" + name;
  return cells
    ? Claude.use(id, "exec", {
        code: `text(JSON.stringify(await tools.${name}(${JSON.stringify(input)})))`,
      })
    : Claude.use(id, name, input);
};
const spawnThenWait = Claude.use("life1_spawn_wait", "exec", {
  code: `const agent = await tools.spawn_agent(${JSON.stringify(spawn)}); text("SPAWNED " + JSON.stringify(agent)); text("WAITED " + JSON.stringify(await tools.wait_agent({ agent_ids: [agent.agent_id], timeout_ms: 20000 })));`,
});

function parent(request: Claude.Request): Claude.Block {
  const results = Claude.results(request);
  if (cells) {
    if (mode === "second cell" && results.size === 0)
      return Claude.use("life1_first", "exec", { code: 'text("ready")' });
    return results.has("life1_spawn_wait") ? Claude.say("PARENT DONE") : spawnThenWait;
  }
  const spawned = [...results].find(([id]) => id.endsWith("spawn_agent"));
  if (!spawned) return call("spawn_agent", spawn);
  const waited = [...results].some(([id]) => id.endsWith("wait_agent"));
  return waited
    ? Claude.say("PARENT DONE")
    : call("wait_agent", { agent_ids: [1], timeout_ms: 20_000 });
}

const child = (request: Claude.Request): Claude.Block =>
  Claude.results(request).size === 0
    ? call("submit_result", { output: "CHILD RESULT" })
    : Claude.say("CHILD DONE");

const never = () => new Promise<never>(() => setInterval(() => {}, 1000));

const signal = () => {
  let fire!: () => void;
  const fired = new Promise<void>((resolve) => (fire = resolve));
  return { fire, fired };
};
const childOpened = signal();
const parentWaited = signal();

const exec = (id: string, code: string) => Claude.use(id, "exec", { code });
const yielding = (id: string) =>
  exec(id, `text("${id} STARTED"); yield_control(); await new Promise(() => {});`);
const wait = (id: string, cell: string, options: object = {}) =>
  Claude.use(id, "wait", {
    cell_id: /cell ID (\d+)/.exec(cell)![1],
    yield_time_ms: 200,
    ...options,
  });

/** Yields a cell, then uses its ID in the second life while other cells run. */
async function waitingParent(request: Claude.Request): Promise<Claude.Block> {
  const results = Claude.results(request);
  if (mode.endsWith("child") && !results.has("spawn"))
    return exec("spawn", `text(JSON.stringify(await tools.spawn_agent(${JSON.stringify(spawn)})))`);
  if (!results.has("old")) return yielding("old");
  // Asking for another call makes the yielded cell's result durable. The crash interrupts this one.
  if (!results.has("held_wait"))
    return wait("held_wait", results.get("old")!, { yield_time_ms: 30_000 });
  if (mode.endsWith("child")) await childOpened.fired;
  if (mode.endsWith("cell") && !results.has("new")) return yielding("new");
  if (!results.has("old_wait"))
    return wait("old_wait", results.get("old")!, { terminate: mode.startsWith("terminate") });
  if (mode.endsWith("cell") && !results.has("new_wait"))
    return wait("new_wait", results.get("new")!);
  parentWaited.fire();
  return Claude.say("PARENT DONE");
}

/** Holds two cells open while the parent uses its old ID, then looks at them. */
async function waitingChild(request: Claude.Request): Promise<Claude.Block> {
  const results = Claude.results(request);
  for (const id of ["child_1", "child_2"]) if (!results.has(id)) return yielding(id);
  childOpened.fire();
  await parentWaited.fired;
  for (const id of ["child_1", "child_2"])
    if (!results.has(id + "_wait")) return wait(id + "_wait", results.get(id)!);
  return Claude.say("CHILD DONE");
}

const waits = mode.startsWith("wait") || mode.startsWith("terminate");

const module = await WebAssembly.compile(
  readFileSync(new URL("../../dist/nanocode_wasm_front.wasm", import.meta.url)),
);
const sql = Sql.open(path);
const runtime = await AgentRuntime.instantiate(module, sql, {
  published(events) {
    for (const { event } of events)
      if (event.source === "agent" && event.event.type === "tool.call")
        write({ life, called: (event.event.payload as { tool: string }).tool });
  },
});
await runtime.open(
  {
    scope: "s",
    session_id: "01a22500-0000-7000-8000-000000000003",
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
    async dispatch({ body, subagent }) {
      const request: Claude.Request = await new Response(body).json();
      const agent = subagent ? "child " + subagent.id : "parent";
      write({ life, agent, text: Claude.transcript(request) });
      if (subagent && life === "1") return never();
      // Nothing awaits here in the other modes: the resumed child must open its cell before the
      // parent's is recovered.
      const block = waits
        ? await (subagent ? waitingChild(request) : waitingParent(request))
        : subagent
          ? child(request)
          : parent(request);
      return Claude.reply("m" + life + "_" + agent + "_" + ++step, [block]);
    },
  },
);
if (life === "1") await runtime.submit("s", { request_id: "turn", prompt: "go", metadata: {} });
while ((await runtime.pending("s")).length) await runtime.drive("turn");
write({
  life,
  agents: await runtime.subagents.agents(),
  report: (await runtime.turn("s", "turn"))?.report,
});
await runtime.dispose();
sql.close();
