import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestOptions } from "node:test";
import { fileURLToPath } from "node:url";
import type * as Contracts from "../dist/Contracts.js";
import type { AgentRuntime } from "../dist/index.js";
import * as Claude from "./support/claude.ts";
import {
  log,
  lookup,
  modes,
  openSession,
  runTurn,
  type Saved,
  scope,
  summary,
  typeOf,
} from "./support/session.ts";

// `fixtures/sessions` holds sessions that nanocode-sdk-425b9ee3290c wrote (support/session.ts).
// A build that can't open them would strand every session saved before an upgrade.
const fixtures = fileURLToPath(new URL("./fixtures/sessions/", import.meta.url));

for (const mode of modes) {
  const saved: Saved = JSON.parse(readFileSync(join(fixtures, mode + ".json"), "utf8"));
  const session = (name: string, run: (path: string) => Promise<void>, options: TestOptions = {}) =>
    test(`a saved ${mode} session ${name}`, options, async () => {
      const directory = mkdtempSync(join(tmpdir(), "nanocode-saved-"));
      try {
        copyFileSync(join(fixtures, mode + ".db"), join(directory, "s.db"));
        await run(join(directory, "s.db"));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

  session("continues with its history", async (path) => {
    // The server no longer has the old message thread, so the runtime must send the history again.
    let refused = 0;
    const current = await openSession(path, mode, (request, index) => {
      if (request.thread?.type === "continue" && request.thread.previous_message_id?.startsWith("msg_old")) {
        refused++;
        return Response.json(
          {
            type: "error",
            error: {
              type: "not_found_error",
              message: "message thread not found",
              details: { error_code: "thread_not_found" },
            },
          },
          { status: 404 },
        );
      }
      return Claude.asked(request) === "toolu_new"
        ? Claude.reply("msg_new_" + index, [Claude.say("FOURTH ANSWER")])
        : Claude.reply("msg_new_" + index, [lookup(mode, "toolu_new", "gamma")]);
    });
    try {
      for (const turn of saved.turns) {
        const stored = await current.runtime.turn(scope, turn.request_id);
        assert.equal(stored?.report.status, turn.status, turn.request_id);
      }
      assert.equal((await current.runtime.pending(scope)).length, 0);

      const report = await runTurn(current.runtime, "new-1", "FOURTH PROMPT");
      assert.equal(report.status, "completed", JSON.stringify(report));
      assert.equal(refused, 1, "the runtime did not continue the saved message thread");
      const full = current.requests.find((request) => request.thread?.type !== "continue");
      assert.ok(full, "the history was never sent");
      const history = Claude.transcript(full);
      const order = [summary, "THIRD PROMPT", "MEANING OF beta", "THIRD ANSWER", "FOURTH PROMPT"];
      const at = order.map((text) => history.indexOf(text));
      assert.ok(!at.includes(-1), JSON.stringify(at) + history);
      assert.deepEqual(at, at.toSorted((a, b) => a - b), history);
      assert.match(Claude.results(current.requests.at(-1)!).get("toolu_new")!, /MEANING OF gamma/);
    } finally {
      await current.close();
    }
  });

  const opened = async <T>(path: string, use: (runtime: AgentRuntime) => Promise<T>) => {
    const session = await openSession(path, mode, (_request, index) =>
      Claude.reply("msg_new_" + index, [Claude.say("FOURTH ANSWER")]),
    );
    try {
      return await use(session.runtime);
    } finally {
      await session.close();
    }
  };
  // `created_at` is not stored: each open stamps the log anew.
  const events = (logged: Contracts.LoggedEvent[]) =>
    logged.map(({ seq, request_id, event }) => ({ seq, request_id, event }));

  session("resumes at every saved event cursor", async (path) => {
    const cursors = [0, ...saved.events.map(({ seq }) => seq)];
    const last = cursors.at(-1)!;
    await opened(path, async (runtime) => {
      for (const cursor of cursors)
        assert.deepEqual(
          events(await log(runtime, cursor)),
          events(saved.events.filter(({ seq }) => seq > cursor)),
          "from " + cursor,
        );
      await runTurn(runtime, "new-1", "FOURTH PROMPT");
    });
    await opened(path, async (runtime) => {
      const added = events(await log(runtime, last));
      const text = JSON.stringify(added);
      assert.match(text, /FOURTH ANSWER/);
      assert.doesNotMatch(text, /THIRD (PROMPT|ANSWER)/);
      assert.equal(added.filter(({ event }) => typeOf(event) === "run.completed").length, 1, text);
      const seqs = added.map(({ seq }) => seq);
      assert.deepEqual(seqs, [...new Set(seqs)].toSorted((a, b) => a - b));
      // The new events follow the old ones, which keep their cursors.
      assert.deepEqual(events(await log(runtime)), [...events(saved.events), ...added]);
    });
  });

  // Two cursors that this build and the one before it lose. The runtime that ran a turn numbers the
  // log differently from the one that opens it next, and a compaction numbers it from the start
  // again (nanocodexyz/nanocode#1589, fixed by nanocode 31ed725, which these pins do not have).
  const lost = async (path: string, cursor: number) => {
    await opened(path, async (runtime) => {
      await runTurn(runtime, "new-1", "FOURTH PROMPT");
    });
    await opened(path, async (runtime) => {
      const added = JSON.stringify(await log(runtime, cursor));
      assert.match(added, /FOURTH ANSWER/);
      assert.doesNotMatch(added, /THIRD (PROMPT|ANSWER)/);
    });
  };
  const todo = { todo: "nanocodexyz/nanocode#1589" };
  session(
    "resumes at a cursor from the runtime that ran the turn",
    (path) => lost(path, saved.warm.at(-1)!),
    todo,
  );
  session(
    "resumes after a compaction at a cursor from before it",
    async (path) => {
      await opened(path, async (runtime) => {
        assert.ok("compacted" in (await runtime.compact()));
      });
      await lost(path, saved.events.at(-1)!.seq);
    },
    todo,
  );
}
