import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as HostCells from "../dist/HostCells.js";
import { AgentRuntime, type JournaledCall, type ToolJournal } from "../dist/index.js";
import { open } from "../dist/node/Sql.js";
import * as Claude from "./support/claude.ts";

// A host keys its journal, receipts and idempotency on `call_id`, so two calls that share one
// would settle each other.
for (const effect of [undefined, "external"] as const)
  test(`${effect ? "journaled " : ""}host tool calls in one host cell have their own call IDs`, async () => {
    const module = await WebAssembly.compile(
      readFileSync(new URL("../dist/nanocode_wasm_front.wasm", import.meta.url)),
    );
    const sql = open(":memory:");
    const runtime = await AgentRuntime.instantiate(module, sql, { published() {} });
    const calls: { id: string; input: unknown }[] = [];
    // The runtime never dispatches a call ID the journal already holds.
    const begun: JournaledCall[] = [];
    const journal: ToolJournal = {
      async begin(name, context) {
        if (begun.some((call) => call.context.call_id === context.call_id)) return false;
        begun.push({ name, context });
        return true;
      },
      async failed() {},
      async receipt() {},
      list: async () => [],
    };
    const scripts = [
      // Two calls at once, then one more, in the first cell.
      "const both = await Promise.all([tools.charge({ n: 1 }), tools.charge({ n: 2 })]); const last = await tools.charge({ n: 3 }); text(JSON.stringify([...both, last]));",
      "text(await tools.charge({ n: 4 }));",
    ];
    let step = 0;
    let final: Claude.Request | undefined;
    try {
      await runtime.open(
        {
          scope: "s",
          session_id: "01a22500-0000-7000-8000-000000000002",
          provider: "claude",
          model: Claude.model,
          endpoint: Claude.endpoint,
          subscription: false,
          claude_orchestration: "code_mode",
          host_cells: true,
          hands: false,
          tools: [
            {
              name: "charge",
              description: "Charge once.",
              ...(effect && { effect }),
              parameters: { type: "object", properties: { n: { type: "integer" } } },
            },
          ],
        },
        {
          cells: HostCells.create(),
          tools: {
            async call(_name, input, _signal, context) {
              calls.push({ id: context.call_id, input });
              return "charged " + (input as { n: number }).n;
            },
            ...(effect && { journal, recover: async () => "a receipt" }),
          },
          async dispatch({ body }) {
            const request: Claude.Request = await new Response(body).json();
            const code = scripts[step++];
            if (code !== undefined)
              return Claude.reply("m" + step, [Claude.use("cell_" + step, "exec", { code })]);
            final = request;
            return Claude.reply("m" + step, [Claude.say("done")]);
          },
        },
      );
      await runtime.submit("s", { request_id: "turn", prompt: "charge", metadata: {} });
      while ((await runtime.pending("s")).length) await runtime.drive("turn");
      assert.equal((await runtime.turn("s", "turn"))?.report.status, "completed");

      assert.deepEqual(calls.map(({ input }) => (input as { n: number }).n).sort(), [1, 2, 3, 4]);
      assert.equal(new Set(calls.map(({ id }) => id)).size, 4, JSON.stringify(calls));
      // Each result reached the call that asked for it.
      const seen = Claude.results(final!);
      assert.match(seen.get("cell_1")!, /charged 1.*charged 2.*charged 3/);
      assert.match(seen.get("cell_2")!, /charged 4/);
    } finally {
      await runtime.dispose();
      sql.close();
    }
  });
