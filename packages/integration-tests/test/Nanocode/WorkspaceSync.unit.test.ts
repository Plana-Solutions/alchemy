import { PythonCommand } from "@alchemy.run/nanocode/Cloudflare/PythonCommand";
import { describe, expect, test } from "@alchemy.run/test";
import * as BunServices from "@effect/platform-bun/BunServices";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Request from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

const services = Layer.merge(BunServices.layer, RuntimeContext.phantom);
const next = "5b1c7a54-0f0b-4b8e-8f0a-3f6f3f3a2c22";
const id = "0b0f1d0e-6d0c-4a53-9a55-0d8f7d1f3c11";

/** The runner's handler over a directory on this machine, which holds the sandbox's paths. */
const runner = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner;
  const root = yield* fs.makeTempDirectoryScoped();
  for (const path of ["/mnt/workspace", "/workspace", "/var/tmp"])
    yield* fs.makeDirectory(root + path, { recursive: true });
  const local = (path: string) => path.replace(/^\/(?=mnt\/|workspace|var\/)/, root + "/");
  const handler = PythonCommand(() =>
    Effect.succeed({
      files: {
        write: (path: string, content: string | Uint8Array) =>
          fs.writeFileString(local(path), String(content)),
      },
      exec: (argv: string | readonly string[]) =>
        Effect.scoped(
          Effect.gen(function* () {
            const [program = "", ...args] = argv as readonly string[];
            const child = yield* spawner.spawn(ChildProcess.make(program, args.map(local)));
            const [stdout, stderr, exitCode] = yield* Effect.all(
              [
                Stream.mkString(Stream.decodeText(child.stdout)),
                Stream.mkString(Stream.decodeText(child.stderr)),
                child.exitCode,
              ],
              { concurrency: 3 },
            );
            return { stdout, stderr, exitCode: Number(exitCode) };
          }),
        ),
    }),
  );
  const post = (path: string, body: object) =>
    handler.pipe(
      Effect.provideService(
        Request.HttpServerRequest,
        Request.fromWeb(
          new globalThis.Request("https://runner" + path, {
            method: "POST",
            body: JSON.stringify({ session: "one", network: true, ...body }),
          }),
        ),
      ),
      Effect.map(Response.toWeb),
    );
  const run = (command: string, runId = id) =>
    post("/run", { id: runId, shell: true, cwd: root + "/workspace", args: [command] });
  const saved = (path: string) =>
    fs
      .readFileString(root + "/mnt/workspace/" + path)
      .pipe(Effect.catch(() => Effect.succeed(undefined)));
  return { fs, root, post, run, saved };
});

describe("Runner shell", { tags: ["unit", "provider:nanocode"] }, () => {
  test.live(
    "a stopped command ends with its children and keeps the files it wrote",
    () =>
      Effect.gen(function* () {
        const { fs, root, post, run, saved } = yield* runner;
        yield* fs.writeFileString(root + "/mnt/workspace/plan.txt", "old");
        const command = yield* run(
          "echo early > early.txt; touch started; timeout 60 bash -c 'sleep 3; echo stale > plan.txt'",
        ).pipe(Effect.forkChild);
        yield* fs
          .access(root + "/workspace/started")
          .pipe(Effect.retry(Schedule.spaced("50 millis")), Effect.timeout("5 seconds"));
        expect((yield* post("/stop", { id })).status).toBe(204);
        yield* Fiber.join(command).pipe(Effect.timeout("5 seconds"));
        yield* Effect.sleep("3 seconds");
        yield* run("true", next);
        expect(yield* saved("early.txt")).toBe("early\n");
        expect(yield* saved("plan.txt")).toBe("old");
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 20_000 },
  );

  test.live(
    "a command never saves over a file that changed after it wrote its own",
    () =>
      Effect.gen(function* () {
        const { fs, root, post, run, saved } = yield* runner;
        const names = ["edited.txt", "removed.txt", "new.txt"];
        for (const name of names.slice(0, 2))
          yield* fs.writeFileString(root + "/mnt/workspace/" + name, "first");
        const command = yield* run(
          "echo stale > edited.txt; rm removed.txt; echo mine > new.txt; touch started; sleep 20",
        ).pipe(Effect.forkChild);
        yield* fs
          .access(root + "/workspace/started")
          .pipe(Effect.retry(Schedule.spaced("50 millis")), Effect.timeout("5 seconds"));
        for (const name of names)
          yield* fs.writeFileString(root + "/mnt/workspace/" + name, "newer");
        yield* post("/stop", { id });
        yield* Fiber.join(command).pipe(Effect.timeout("5 seconds"));
        for (const name of names) expect(yield* saved(name)).toBe("newer");
        // The next command works on the newer files, and its own changes are saved.
        yield* run("cat edited.txt removed.txt new.txt > all.txt; echo later > edited.txt", next);
        expect(yield* saved("all.txt")).toBe("newernewernewer");
        expect(yield* saved("edited.txt")).toBe("later\n");
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 20_000 },
  );

  test.live(
    "a deleted or renamed file stays gone when the mount rounds file times",
    () =>
      Effect.gen(function* () {
        const { fs, root, run, saved } = yield* runner;
        const remote = root + "/mnt/workspace/";
        for (const name of ["deleted.txt", "renamed.txt"])
          yield* fs.writeFileString(remote + name, name);
        yield* run("true");
        // The bucket's mount drops the milliseconds once its listing has expired.
        const round = ["deleted.txt", "renamed.txt"]
          .map((name) => `touch -d @$(stat -c %Y ${remote}${name}) ${remote}${name}`)
          .join("; ");
        yield* run(`${round}; rm deleted.txt; mv renamed.txt new.txt`, next);
        expect(yield* saved("deleted.txt")).toBe(undefined);
        expect(yield* saved("renamed.txt")).toBe(undefined);
        expect(yield* saved("new.txt")).toBe("renamed.txt");
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 20_000 },
  );

  test.live(
    "a Stop that arrives first keeps the command from starting",
    () =>
      Effect.gen(function* () {
        const { post, run, saved } = yield* runner;
        yield* post("/stop", { id });
        yield* run("echo ran > ran.txt");
        expect(yield* saved("ran.txt")).toBe(undefined);
        // The next command has its own id.
        yield* run("echo ran > ran.txt", next);
        expect(yield* saved("ran.txt")).toBe("ran\n");
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 20_000 },
  );
});
