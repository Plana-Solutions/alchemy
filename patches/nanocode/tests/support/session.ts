// The scripted session behind `fixtures/sessions`: a plain turn, a turn with two tool calls, a
// compaction and one more turn, with `message_threads` on.
//
// To write the fixtures again, unpack the SDK whose sessions they stand for, copy this directory
// to its `tests/`, and run `node tests/support/session.ts <directory>` there.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Contracts from "../../dist/Contracts.js";
import * as HostCells from "../../dist/HostCells.js";
import { AgentRuntime } from "../../dist/index.js";
import * as Sql from "../../dist/node/Sql.js";
import * as Claude from "./claude.ts";

export type Mode = "direct" | "cells";
export const modes: Mode[] = ["direct", "cells"];
export const scope = "s";
export const summary = "SUMMARY OF THE OLD TURNS";

export type Saved = {
  /** Every event in the log, as `page` returned it once the session was opened again. */
  events: Contracts.LoggedEvent[];
  /** The `seq` that the runtime which ran the last turn gave each of those events. */
  warm: number[];
  turns: { request_id: string; prompt: string; status: string }[];
};

export type Opened = {
  runtime: AgentRuntime;
  requests: Claude.Request[];
  published: Contracts.LoggedEvent[];
  close(): Promise<void>;
};

/** Opens the session on `path` with a model that answers from `script`, in order. */
export async function openSession(
  path: string,
  mode: Mode,
  script: (request: Claude.Request, index: number) => Response,
): Promise<Opened> {
  const module = await WebAssembly.compile(
    readFileSync(new URL("../../dist/nanocode_wasm_front.wasm", import.meta.url)),
  );
  const sql = Sql.open(path);
  const published: Contracts.LoggedEvent[] = [];
  const requests: Claude.Request[] = [];
  const runtime = await AgentRuntime.instantiate(module, sql, {
    published: (events) => void published.push(...(events as Contracts.LoggedEvent[])),
  });
  const cells = mode === "cells";
  await runtime.open(
    {
      scope,
      session_id: "01a22500-0000-7000-8000-00000000000" + (cells ? 5 : 4),
      provider: "claude",
      model: Claude.model,
      endpoint: Claude.endpoint,
      subscription: false,
      workspace: "/workspace",
      claude_orchestration: cells ? "code_mode" : "direct",
      host_cells: cells,
      message_threads: true,
      subagents: false,
      hands: false,
      tools: [
        {
          name: "lookup",
          description: "Look a word up.",
          parameters: { type: "object", properties: { word: { type: "string" } } },
        },
      ],
    },
    {
      ...(cells ? { cells: HostCells.create() } : {}),
      tools: { call: async (_name, input) => "MEANING OF " + (input as { word: string }).word },
      async dispatch({ body, endpoint }) {
        const request: Claude.Request = await new Response(body).json();
        if (endpoint.endsWith("/count_tokens")) return Response.json({ input_tokens: 100 });
        if (Claude.transcript(request).includes("CRITICAL: Respond with TEXT ONLY"))
          return Claude.reply("msg_summary", [Claude.say("<summary>" + summary + "</summary>")]);
        requests.push(request);
        return script(request, requests.length - 1);
      },
    },
  );
  return {
    runtime,
    requests,
    published,
    async close() {
      await runtime.dispose();
      sql.close();
    },
  };
}

export async function runTurn(runtime: AgentRuntime, request_id: string, prompt: string) {
  await runtime.submit(scope, { request_id, prompt, metadata: {} });
  while ((await runtime.pending(scope)).length) await runtime.drive(request_id);
  return (await runtime.turn(scope, request_id))!.report;
}

export async function log(runtime: AgentRuntime, after = 0): Promise<Contracts.LoggedEvent[]> {
  const events: Contracts.LoggedEvent[] = [];
  for (;;) {
    const page = await runtime.page(scope, after, 500);
    events.push(...page.events);
    if (!page.has_more) return events;
    after = page.next_cursor;
  }
}

export const lookup = (mode: Mode, id: string, word: string): Claude.Block =>
  mode === "cells"
    ? Claude.use(id, "exec", {
        code: `text((await Promise.all([tools.lookup({ word: ${JSON.stringify(word)} }), tools.lookup({ word: ${JSON.stringify(word + "2")} })])).join());`,
      })
    : Claude.use(id, "lookup", { word });

export const typeOf = (event: Contracts.LoggedEvent["event"]): string =>
  event.source === "agent" ? event.event.type : event.source;

async function write(directory: string, mode: Mode) {
  const path = join(directory, mode + ".db");
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
  // The reply to each prompt or tool result. A thread request carries only the newest message.
  const replies: Record<string, Claude.Block> = {
    "FIRST PROMPT": Claude.say("FIRST ANSWER"),
    "SECOND PROMPT": lookup(mode, "toolu_old_1", "alpha"),
    toolu_old_1: Claude.say("SECOND ANSWER"),
    "THIRD PROMPT": lookup(mode, "toolu_old_2", "beta"),
    toolu_old_2: Claude.say("THIRD ANSWER"),
  };
  let sent = 0;
  const script = (request: Claude.Request) =>
    Claude.reply("msg_old_" + ++sent, [replies[Claude.asked(request)] ?? Claude.say("ok")]);
  const turns: Saved["turns"] = [];
  const life = async (use: (runtime: AgentRuntime) => Promise<unknown>) => {
    const session = await openSession(path, mode, script);
    await use(session.runtime);
    await session.close();
  };
  const turn = async (runtime: AgentRuntime, request_id: string, prompt: string) =>
    turns.push({ request_id, prompt, status: (await runTurn(runtime, request_id, prompt)).status });
  await life(async (runtime) => {
    await turn(runtime, "old-1", "FIRST PROMPT");
    await turn(runtime, "old-2", "SECOND PROMPT");
    // A runtime that compacted may close itself, so the next turn opens the session again.
    if (!("compacted" in (await runtime.compact()))) throw new Error("the session did not compact");
  });
  let warm: Contracts.LoggedEvent[] = [];
  await life(async (runtime) => {
    await turn(runtime, "old-3", "THIRD PROMPT");
    warm = await log(runtime);
  });
  let events: Contracts.LoggedEvent[] = [];
  await life(async (runtime) => {
    events = await log(runtime);
  });
  const saved: Saved = { events, warm: warm.map(({ seq }) => seq), turns };
  writeFileSync(join(directory, mode + ".json"), JSON.stringify(saved, null, 1) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  mkdirSync(process.argv[2]!, { recursive: true });
  for (const mode of modes) await write(process.argv[2]!, mode);
}
