// One life of a process that hosts a session on a SQLite file. The test kills the first life while
// a child agent waits on its model, then starts a second one on the same file.
import { appendFileSync, readFileSync } from "node:fs";
import * as HostCells from "../../dist/HostCells.js";
import { AgentRuntime } from "../../dist/index.js";
import * as Sql from "../../dist/node/Sql.js";
import * as Claude from "./claude.ts";

export type Mode = "direct" | "first cell" | "second cell";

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
    ? Claude.use(id, "exec", { code: `text(JSON.stringify(await tools.${name}(${JSON.stringify(input)})))` })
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
  return waited ? Claude.say("PARENT DONE") : call("wait_agent", { agent_ids: [1], timeout_ms: 20_000 });
}

const child = (request: Claude.Request): Claude.Block =>
  Claude.results(request).size === 0
    ? call("submit_result", { output: "CHILD RESULT" })
    : Claude.say("CHILD DONE");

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
      if (subagent && life === "1") return new Promise<never>(() => setInterval(() => {}, 1000));
      const block = subagent ? child(request) : parent(request);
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
