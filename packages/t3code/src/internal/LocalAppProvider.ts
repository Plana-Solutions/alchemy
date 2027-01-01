import * as crypto from "node:crypto";
import { rootDir } from "alchemy/Auth/Paths";
import * as Bundle from "alchemy/Bundle/Bundle";
import * as LocalProvider from "alchemy/Local/LocalProvider";
import { RPC_SERVER_ENVIRONMENT_KEY } from "alchemy/Local/RpcServerEnvironment";
import { envStrings } from "alchemy/RuntimeContext";
import { LOG_FORMAT_ENV } from "alchemy/Util/LogRecord";
import { moduleExtension } from "alchemy/Util/Node";
import { logResourceLine } from "alchemy/Util/ResourceOutput";
import { sha256 } from "alchemy/Util/sha256";
import { TRACE_PARENT_ENV } from "alchemy/Util/TraceParent";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import type * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { App, type AppProps } from "../App.ts";
import {
  LAUNCHER,
  LIFELINE_ENV,
  PROGRAM_DIR,
  READY,
  RELEASES_ENV,
  RELOAD,
  UI_DIR,
  UI_PATH,
  type Ready,
} from "./AppDirectory.ts";
import { programBundle, uiBundle, type BundleOptions } from "./Bundles.ts";
import {
  AppError,
  appRoot,
  baseFiles,
  environmentOf,
  inDirectory,
  outputTo,
  resolveProduct,
  writeFiles,
  type Product,
} from "./Product.ts";

/**
 * The developer's environment, which T3 Code and its agents run in as they
 * would from a terminal. `alchemy dev` may itself run inside a T3 Code
 * terminal, whose own settings must not reach this one. Only an opt-out of its
 * telemetry carries over. What `alchemy dev` tells its own processes is left out
 * too, because an agent may run `alchemy` itself.
 */
const DEV_ENV = [
  LOG_FORMAT_ENV,
  RPC_SERVER_ENVIRONMENT_KEY,
  TRACE_PARENT_ENV,
  "VITE_DEV_SERVER_URL",
  // The app's own port comes from `dev.port`.
  "PORT",
];
const developerEnv = Effect.sync(() =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        name === "T3CODE_TELEMETRY_ENABLED" ||
        !(name.startsWith("T3CODE_") || DEV_ENV.includes(name)),
    ),
  ),
);

/**
 * T3 Code turns off chats without a project when its data is inside a Git
 * repository, so the data can't go under `.alchemy`. The hash keeps two
 * checkouts of one stack apart.
 */
const homeName = Effect.fn(function* (fqn: string) {
  const path = yield* Path.Path;
  const root = yield* appRoot(fqn);
  return `${path.basename(root)}-${(yield* sha256(root)).slice(0, 8)}`;
});

/** What restarts the app when it changes. */
interface LocalConfig {
  readonly root: string;
  readonly product: Product;
  readonly iconHash: string | undefined;
  readonly env: Record<string, string | Redacted.Redacted<string>>;
  readonly home: string;
  readonly dev: AppProps["dev"];
}

/** Runs the app on this machine and rebuilds the product's code as it changes. */
export const LocalAppProvider = () =>
  LocalProvider.make(
    App,
    import.meta.resolve(`./LocalApp${moduleExtension(import.meta.url)}`),
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner;

      return {
        resolveConfig: Effect.fn(function* ({ fqn, news }: LocalProvider.LocalProviderInput<App>) {
          const product = yield* resolveProduct(news);
          const root = yield* appRoot(fqn);
          let iconHash: string | undefined;
          if (product.icon) {
            const iconBytes = yield* fs.readFile(product.icon);
            iconHash = yield* sha256(iconBytes);
          }
          const env = yield* environmentOf(news);
          const home =
            news.home === undefined
              ? path.join(rootDir(), "t3code", yield* homeName(fqn))
              : path.resolve(news.home);
          return {
            root,
            product,
            iconHash,
            env,
            home,
            dev: news.dev,
          };
        }),
        start: Effect.fn(function* ({
          fqn,
          config,
          invalidate,
        }: LocalProvider.StartContext<App, LocalConfig>) {
          const { root, product, env, home, dev } = config;
          const app = path.join(root, "app");
          // Not `runtime`: the launcher reuses it while its inputs are the same.
          for (const directory of [UI_DIR, PROGRAM_DIR]) {
            yield* fs.remove(path.join(app, directory), { recursive: true, force: true });
          }
          const files = yield* baseFiles(root, product);
          yield* writeFiles(app, files);

          const reload = yield* Queue.unbounded<string>();
          /**
           * Returns after the first build, then keeps the directory up to date. A
           * failure is only logged, because the next edit may be what fixes it.
           */
          const watch = Effect.fnUntraced(function* (
            directory: string,
            bundle: BundleOptions,
            onChange: (
              output: Bundle.BundleOutput,
            ) => Effect.Effect<unknown, PlatformError, FileSystem.FileSystem | Path.Path>,
          ) {
            const first = yield* Deferred.make<void>();
            yield* Bundle.watch(...outputTo(root, directory, bundle)).pipe(
              Stream.runForEach((event) =>
                Effect.gen(function* () {
                  if (event._tag === "Start") return;
                  if (event._tag === "Error") return yield* event.error;
                  if (yield* Deferred.isDone(first)) return yield* onChange(event.output);
                  yield* writeFiles(app, inDirectory(directory, event.output));
                  yield* Deferred.succeed(first, undefined);
                }).pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Deferred.succeed(first, undefined)
                      : Effect.andThen(
                          Effect.logError(`Could not build the ${directory}`, Cause.squash(cause)),
                          Deferred.succeed(first, undefined),
                        ),
                  ),
                ),
              ),
              Effect.ensuring(Deferred.succeed(first, undefined)),
              Effect.forkScoped,
            );
            yield* Deferred.await(first);
          });
          if (product.ui) {
            const published = new Map<string, FileSystem.File.Info>();
            const inactive = new Map<string, FileSystem.File.Info>();
            const inspect = (directory: string) =>
              fs.lstat(directory).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "NotFound",
                  () => Effect.succeed(undefined),
                ),
              );
            const uiOptions = yield* uiBundle(product.ui);
            yield* watch(
              UI_DIR,
              uiOptions,
              Effect.fnUntraced(function* (output: Bundle.BundleOutput) {
                const client = path.join(app, "runtime", "client");
                const from = path.join(app, UI_DIR);
                const to = path.join(client, UI_PATH);
                const current = yield* inspect(to);
                // After a failed first build, placeUi links to app/ui. Those writes are live too.
                const linked = current && current.type === "SymbolicLink";
                const directory = linked ? app : path.dirname(to);
                if (!current) yield* fs.makeDirectory(directory, { recursive: true });
                const work = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".ui-" });
                const next = path.join(work, "next");
                const active = new Map<string, FileSystem.File.Info | undefined>();
                const targets = new Set<string>();
                if (!linked) {
                  for (const file of output.files) {
                    const target = path.join(to, file.path);
                    targets.add(target);
                    const parent = path.dirname(target);
                    if (active.has(parent)) continue;
                    const info = !current || parent === to ? current : yield* inspect(parent);
                    active.set(parent, info);
                    if (!current || info) continue;
                    // Restore deleted subtrees before writing new files.
                    let missing = parent;
                    while (path.dirname(missing) !== to) {
                      const ancestor = path.dirname(missing);
                      if (ancestor === missing || (yield* fs.exists(ancestor))) break;
                      missing = ancestor;
                    }
                    const source = path.join(from, path.relative(to, missing));
                    if (yield* fs.exists(source)) {
                      yield* fs.copy(source, next);
                      yield* fs.rename(next, missing);
                    }
                    yield* fs.makeDirectory(parent, { recursive: true });
                  }
                }
                // A failed rewrite must not truncate the only backup of a missing chunk.
                // Keep staging on the app's filesystem even if the runtime is mounted elsewhere.
                const stageId = yield* Effect.sync(() => crypto.randomUUID());
                const staged = linked ? next : path.join(app, `.ui-${stageId}.next`);
                const prepared = new Set<string>();
                // BundleOutput puts the entry first. Publish it last, once its imports exist.
                const files = output.files.toReversed();
                for (const file of files) {
                  const target = path.join(from, file.path);
                  const parent = path.dirname(target);
                  if (!prepared.has(parent)) {
                    yield* fs.makeDirectory(parent, { recursive: true });
                    prepared.add(parent);
                  }
                  const write =
                    typeof file.content === "string"
                      ? fs.writeFileString(staged, file.content)
                      : fs.writeFile(staged, file.content);
                  yield* write.pipe(
                    Effect.andThen(fs.rename(staged, target)),
                    Effect.onError(() => fs.remove(staged, { force: true }).pipe(Effect.ignore)),
                  );
                }
                let repairInactive: Effect.Effect<void> = Effect.void;
                if (!current) {
                  // A failed restore must leave the tree missing so the next edit retries it.
                  yield* fs.copy(from, next, { overwrite: true });
                  yield* fs.rename(next, to);
                } else if (!linked) {
                  const repair = Effect.fnUntraced(function* (
                    parent: string,
                    info: FileSystem.File.Info | undefined,
                    previous: FileSystem.File.Info | undefined,
                  ) {
                    if (info?.type !== "Directory") return false;
                    if (
                      previous &&
                      info.dev === previous.dev &&
                      Equal.equals(info.ino, previous.ino) &&
                      Equal.equals(info.nlink, previous.nlink) &&
                      Equal.equals(info.mtime, previous.mtime)
                    )
                      return false;
                    published.delete(parent);
                    const backup = path.join(from, path.relative(to, parent));
                    const present = new Set(yield* fs.readDirectory(parent));
                    for (const { name, type } of yield* fs.readDirectoryEntries(backup)) {
                      if (present.has(name)) continue;
                      const target = path.join(parent, name);
                      if (targets.has(target)) continue;
                      const source = path.join(backup, name);
                      if (type === "File") yield* fs.copyFile(source, next);
                      else if (type === "Directory" && active.has(parent))
                        yield* fs.copy(source, next);
                      else continue;
                      yield* fs.rename(next, target);
                    }
                    return true;
                  });
                  for (const [parent, info] of active) {
                    yield* repair(parent, info, published.get(parent));
                  }
                  for (const file of files) {
                    yield* fs.copyFile(path.join(from, file.path), next);
                    yield* fs.rename(next, path.join(to, file.path));
                  }
                  // Check one retired directory for old tabs after signaling the current reload.
                  for (const parent of active.keys()) inactive.delete(parent);
                  for (const [parent, info] of published) {
                    if (active.has(parent)) continue;
                    // Bound retained metadata even if every build emits a new directory.
                    if (inactive.size >= 32) inactive.delete(inactive.keys().next().value!);
                    inactive.set(parent, info);
                  }
                  const oldest = inactive.entries().next().value;
                  if (oldest) {
                    const [parent, previous] = oldest;
                    inactive.delete(parent);
                    inactive.set(parent, previous);
                    repairInactive = Effect.gen(function* () {
                      const inspected = yield* inspect(parent);
                      const repaired = yield* repair(parent, inspected, previous);
                      if (repaired) {
                        const stat = yield* fs.lstat(parent);
                        inactive.set(parent, stat);
                      }
                    }).pipe(Effect.ignore);
                  }
                }
                if (!current || linked) inactive.clear();
                published.clear();
                for (const parent of active.keys()) {
                  const stat = yield* fs.lstat(parent);
                  published.set(parent, stat);
                }
                // T3 Code's desktop app reloads a custom frontend when this file is written.
                const index = path.join(client, "index.html");
                // Keep the rename on the client's filesystem and clean up only this edit's file.
                const markerId = yield* Effect.sync(() => crypto.randomUUID());
                const marker = `${index}.${markerId}.next`;
                const indexBytes = yield* fs.readFile(index);
                yield* fs.writeFile(marker, indexBytes).pipe(
                  Effect.andThen(fs.rename(marker, index)),
                  Effect.onError(() => fs.remove(marker, { force: true }).pipe(Effect.ignore)),
                );
                yield* Effect.logInfo("Rebuilt the UI. Reload the page to see it.");
                yield* repairInactive;
              }, Effect.scoped),
            );
          }
          if (product.main) {
            const programOptions = yield* programBundle(product.main);
            yield* watch(
              PROGRAM_DIR,
              programOptions,
              Effect.fnUntraced(function* (output: Bundle.BundleOutput) {
                yield* writeFiles(app, inDirectory(PROGRAM_DIR, output));
                yield* Queue.offer(reload, `${RELOAD}\n`);
                yield* Effect.logInfo("Rebuilt the server program, which starts again.");
              }),
            );
          }

          const child = yield* spawner.spawn(
            ChildProcess.make("node", [path.join(app, LAUNCHER), "serve"], {
              env: {
                ...(yield* developerEnv),
                ...envStrings(env),
                T3CODE_HOME: home,
                HOST: dev?.host ?? "127.0.0.1",
                ...(dev?.port === undefined ? {} : { PORT: String(dev.port) }),
                [RELEASES_ENV]: path.join(rootDir(), "t3code", "releases"),
                [LIFELINE_ENV]: "true",
              },
              extendEnv: false,
              stdin: Stream.fromQueue(reload).pipe(Stream.encodeText),
              stdout: "pipe",
              stderr: "pipe",
              // Longer than the launcher gives T3 Code to stop its agents.
              forceKillAfter: "15 seconds",
            }),
          );
          const ready = yield* Deferred.make<Ready>();
          yield* child.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach((line) =>
              line.startsWith(READY)
                ? Deferred.succeed(ready, JSON.parse(line.slice(READY.length)) as Ready)
                : logResourceLine(fqn, "stdout", line),
            ),
            Effect.forkScoped,
          );
          let reason = "";
          const errors = yield* child.stderr.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach((line) => {
              reason = line;
              return logResourceLine(fqn, "stderr", line);
            }),
            Effect.forkScoped,
          );
          const { url, version } = yield* Effect.raceFirst(
            Deferred.await(ready),
            child.exitCode.pipe(
              Effect.tap(Fiber.await(errors).pipe(Effect.timeoutOption("1 second"))),
              Effect.flatMap(
                (code) =>
                  new AppError({
                    message: `The app stopped with exit code ${code} before it was ready. ${reason}`,
                  }),
              ),
            ),
          );
          yield* child.exitCode.pipe(Effect.exit, Effect.andThen(invalidate), Effect.forkScoped);
          return {
            url,
            version,
            context: undefined,
            dockerfile: undefined,
            port: Number(new URL(url).port),
            environment: env,
            hash: "dev",
          };
        }),
      } satisfies LocalProvider.LocalProviderSpec<
        App,
        LocalConfig,
        FileSystem.FileSystem | Path.Path
      >;
    }),
  );
