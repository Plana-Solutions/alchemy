import {
  constants,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AgentRuntime, layer, type BraintrustSession } from "../Runtime.ts";
import { type AgentTracingProps, traceCredentials } from "./config.ts";
import { discover, importPath, opaque, snapshot, threadIds } from "./sessions.ts";

process.umask(0o077);
const home = homedir();
const base = import.meta.dir;
const config: AgentTracingProps = JSON.parse(readFileSync(join(base, "config.json"), "utf8"));
const root = join(home, ".local/state/alchemy-bt");
const db = join(home, ".t3/userdata/statev2.sqlite");
const checkpoint = join(root, "state.json");
mkdirSync(root, { recursive: true, mode: 0o700 });
const target = opaque(
  JSON.stringify([config.projectId, config.apiBaseUrl, config.orgName, config.agents]),
);
type Checkpoint = { target: string; since: number; sent: Record<string, number> };
const previous: Checkpoint | undefined = existsSync(checkpoint)
  ? JSON.parse(readFileSync(checkpoint, "utf8"))
  : undefined;
const state: Checkpoint =
  previous?.target === target ? previous : { target, since: Date.now(), sent: {} };
function save() {
  writeFileSync(checkpoint + ".tmp", JSON.stringify(state));
  renameSync(checkpoint + ".tmp", checkpoint);
}
save();
writeFileSync(join(base, "ready"), String(process.pid));
const runtime = layer({
  binary: join(base, "bt"),
  home: root,
  projectId: config.projectId,
  orgName: config.orgName,
  plugin: join(base, "redact.mjs"),
}).pipe(Layer.provide(traceCredentials(config)));
type Source = BraintrustSession & { path: string };
function read(session: Source) {
  const fd = openSync(session.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return snapshot(session, readFileSync(fd, "utf8"), state.since);
  } finally {
    closeSync(fd);
  }
}

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    stopping = true;
  });
const active = new Map<string, Promise<void>>();
const discovered = new Set<string>();
async function attach(session: Source, key: string, mtime: number) {
  const file = importPath(root, session);
  mkdirSync(dirname(file), { recursive: true });
  try {
    const initial = read(session);
    if (initial) {
      writeFileSync(file, initial);
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* AgentRuntime;
          const child = yield* service.attach(session);
          let idle = yield* Clock.currentTimeMillis;
          while (
            !stopping &&
            (yield* Clock.currentTimeMillis) - idle < 15000 &&
            (yield* child.running)
          ) {
            yield* Effect.sleep("2 seconds");
            const next = statSync(session.path).mtimeMs;
            if (next === mtime) continue;
            const data = read(session);
            if (!data) break;
            writeFileSync(file + ".tmp", data);
            renameSync(file + ".tmp", file);
            mtime = next;
            idle = yield* Clock.currentTimeMillis;
          }
          return yield* child.finish;
        }).pipe(Effect.scoped, Effect.provide(runtime)),
      );
      console.log(
        new Date().toISOString(),
        session.agent,
        session.thread ? "t3" : "standalone",
        result.root_span_id,
        result.span_count,
      );
    }
    state.sent[key] = mtime;
    save();
  } finally {
    rmSync(file, { force: true });
    rmSync(file + ".tmp", { force: true });
  }
}

while (!stopping) {
  try {
    const threads = existsSync(db) ? threadIds(db) : new Map<string, string>();
    for (const session of discover(home)) {
      if (!config.agents.includes(session.agent)) continue;
      const key = opaque(session.agent + ":" + session.id);
      if (active.has(key)) continue;
      const mtime = statSync(session.path, { throwIfNoEntry: false })?.mtimeMs;
      if (mtime === undefined) continue;
      if (mtime < state.since || mtime === state.sent[key]) continue;
      // T3 may persist the native ID just after creating the transcript.
      if (!threads.has(session.id) && !discovered.has(key)) {
        discovered.add(key);
        continue;
      }
      const job = attach({ ...session, thread: threads.get(session.id) }, key, mtime)
        .catch(() =>
          console.error(new Date().toISOString(), session.agent, "import failed, will retry"),
        )
        .finally(() => active.delete(key));
      active.set(key, job);
    }
  } catch {
    console.error(new Date().toISOString(), "session scan failed, will retry");
  }
  await Bun.sleep(5000);
}
await Promise.all(active.values());
