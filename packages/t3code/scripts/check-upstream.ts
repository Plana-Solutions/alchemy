/**
 * Tells whether our changes still fit another version of T3 Code's source, such
 * as its main branch, without building anything:
 *
 *   node packages/t3code/scripts/check-upstream.ts [<branch, tag or full commit hash>]
 *
 * It fetches the source and applies every patch to it the way `buildRuntime`
 * does. Then it resolves what our added files import, and checks that a graft in
 * `.grafts/` watches each file we patch. `build:client` still has to type-check
 * the result. What changed upstream around the patches is for `graft sync`.
 *
 * `T3_TEST_REPOSITORY` names a clone to fetch from instead of GitHub.
 */

import { matchesGlob } from "node:path";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess } from "effect/process";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as esbuild from "esbuild";
import { applyAllPatches, type PatchOptions } from "../src/internal/ApplyPatches.ts";
import {
  adaptContractsImports,
  adaptContractsImportsInDir,
} from "../src/internal/ContractsCompat.ts";
import {
  HYDRATION_FILE,
  OVERLAY_FILE,
  hydrationEdits,
  overlaySource,
} from "../src/internal/ProviderPatches.ts";
import { serverPatchesFor } from "../src/internal/WorkspacePatches.ts";
import { acpLocalAgent } from "../src/Provider.ts";
import { patches } from "../upstream/patches.ts";

class UpstreamError extends Data.TaggedError("UpstreamError")<{ readonly message: string }> {}

interface Edit {
  readonly id: string;
  readonly file: string;
  readonly find: string;
  readonly replace: string;
}

interface Check {
  readonly name: string;
  readonly options: PatchOptions;
  /** The edits these options make that can be read without applying them. */
  readonly edits: ReadonlyArray<Edit>;
}

const providers = [
  acpLocalAgent({ id: "echo", name: "Echo", command: "node", args: ["agent.mjs"] }),
];
const exclude = ["codex", "claudeAgent"] as const;
const isolated = { type: "isolated", baseRef: "main" } as const;
const shared = { type: "shared", path: "/workspace" } as const;

const editsIn = (
  directory: string,
  from: ReadonlyArray<{ readonly id: string; readonly edits: ReadonlyArray<Omit<Edit, "id">> }>,
): ReadonlyArray<Edit> =>
  from.flatMap(({ id, edits }) =>
    edits.map((edit) => ({ ...edit, id, file: `${directory}/${edit.file}` })),
  );

/** Each option alone, so one that breaks doesn't hide another, then all of them. */
const checksFor = (server: string): ReadonlyArray<Check> => [
  { name: "client", options: {}, edits: editsIn("apps/web/src", patches) },
  { name: "exclude", options: { client: false, exclude }, edits: [] },
  {
    name: "providers",
    options: { client: false, providers },
    edits: hydrationEdits.map(({ find, added }) => ({
      id: "providers",
      file: HYDRATION_FILE,
      find,
      replace: find + added,
    })),
  },
  ...[isolated, shared].map((workspaces) => ({
    name: `${workspaces.type} workspaces`,
    options: { client: false, workspaces },
    edits: editsIn("apps/server/src", serverPatchesFor(workspaces)),
  })),
  { name: "server extension", options: { client: false, server }, edits: [] },
  {
    name: "everything",
    options: { providers, exclude, workspaces: isolated, server },
    edits: [],
  },
];

/** Git sets these for hooks and `rebase -x`. They'd point our commands at the caller's repository. */
const outside = {
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_PREFIX: undefined,
};

const gitCommand = (cwd: string, ...args: ReadonlyArray<string>) =>
  ChildProcess.make("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: outside,
    extendEnv: true,
    stderr: "inherit",
  });

const git = Effect.fn(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner;
  const code = yield* spawner.exitCode(gitCommand(cwd, ...args));
  if (code !== 0)
    return yield* new UpstreamError({ message: `git ${args[0]} exited with ${code}` });
});

/** Removes whatever a check wrote. */
const reset = Effect.fn(function* (source: string) {
  yield* git(source, "reset", "--quiet", "--hard");
  yield* git(source, "clean", "--quiet", "-ffdx");
});

/** The edits whose anchor is not there exactly once, or that upstream already made. */
const brokenEdits = Effect.fn(function* (source: string, edits: ReadonlyArray<Edit>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const problems: Array<string> = [];
  for (const { id, file, find, replace } of edits) {
    const target = path.join(source, file);
    if (!(yield* fs.exists(target))) {
      problems.push(`${id}: ${file} is gone`);
      continue;
    }
    const text = yield* fs.readFileString(target);
    const count = text.split(find).length - 1;
    if (text.includes(replace)) problems.push(`${id}: ${file} already has the edit:\n${replace}`);
    else if (count !== 1) problems.push(`${id}: ${file} has the anchor ${count} times:\n${find}`);
  }
  return problems;
});

const TYPE_IMPORT = /^\s*(?:import|export)\s+type\s[^"';]*?from\s*(["'][^"']+["'])/gm;

/** The imports of `files` that nothing in `source` answers. */
const unresolvedImports = Effect.fn(function* (source: string, files: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner;
  const tracked = yield* spawner.string(gitCommand(source, "ls-files"));
  // What `pnpm install` would link.
  const scope = path.join(source, "node_modules", "@t3tools");
  yield* fs.makeDirectory(scope, { recursive: true });
  for (const name of yield* fs.readDirectory(path.join(source, "packages"))) {
    yield* fs.symlink(path.join(source, "packages", name), path.join(scope, name));
  }

  /** Our files, each reduced to its type imports. */
  const typeImports = new Map<string, string>();
  for (const file of files) {
    const text = yield* fs.readFileString(path.join(source, file));
    typeImports.set(
      path.join(source, file),
      Array.from(text.matchAll(TYPE_IMPORT), ([, name]) => `import ${name};`).join("\n"),
    );
  }
  /** The files our imports lead to, spelled the way we import them. */
  const loaded = new Set<string>();
  const problems = (types: boolean) =>
    Effect.tryPromise({
      try: () =>
        esbuild.build({
          absWorkingDir: source,
          entryPoints: [...files],
          alias: { "~": path.join(source, "apps/web/src") },
          bundle: true,
          write: false,
          outdir: "out",
          format: "esm",
          jsx: "automatic",
          logLevel: "silent",
          logLimit: 0,
          // esbuild drops type imports, so a second pass resolves those alone.
          ...(types ? { conditions: ["types"] } : {}),
          plugins: [
            {
              name: "ours",
              setup(build) {
                build.onResolve({ filter: /.*/ }, ({ path: name, importer, kind }) =>
                  kind === "entry-point" ||
                  (typeImports.has(importer) && /^(?:\.|~\/|@t3tools\/)/.test(name))
                    ? undefined
                    : { external: true },
                );
                build.onLoad({ filter: /.*/ }, (file) => {
                  loaded.add(path.relative(source, file.path));
                  if (!types) return undefined;
                  return {
                    contents: typeImports.get(file.path) ?? "",
                    resolveDir: path.dirname(file.path),
                    loader: "ts",
                  };
                });
              },
            },
          ],
        }),
      catch: (cause) => cause as esbuild.BuildFailure,
    }).pipe(
      Effect.as<ReadonlyArray<string>>([]),
      Effect.catch((failure) =>
        // Anything but a list of build errors is a bug in this check.
        Array.isArray(failure.errors)
          ? Effect.succeed(
              failure.errors.map(({ text, location, notes }) =>
                // The notes after the first are esbuild's advice.
                [`imports: ${location?.file ?? "our files"}: ${text}`, notes[0]?.text]
                  .filter((line) => line !== undefined)
                  .join("\n"),
              ),
            )
          : Effect.die(failure),
      ),
    );
  const unresolved = [...(yield* problems(false)), ...(yield* problems(true))];
  // esbuild ignores case when it looks a file up. T3 Code's type check doesn't.
  const known = new Set([...tracked.split("\n"), ...files]);
  const misspelled = [...loaded]
    .filter((file) => !known.has(file))
    .map((file) => `imports: we import ${file}, whose name has other capitals now`);
  return [...unresolved, ...misspelled];
});

/** The files changed in `source` that no graft in `.grafts/` watches. */
const unwatchedFiles = Effect.fn(function* (root: string, source: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner;
  const grafts = path.join(root, ".grafts");
  const watches: Array<(file: string) => boolean> = [];
  for (const id of yield* fs.readDirectory(grafts)) {
    // Graft's own .cache, .report and .gitignore.
    if (id.startsWith(".")) continue;
    const text = yield* fs.readFileString(path.join(grafts, id, "graft.md"));
    const directory = text.match(/^  dir: (.+)$/m)?.[1] ?? "";
    const globs = (key: string) => {
      const list = text.match(new RegExp(`^  ${key}:\\n((?:    - .+\\n)+)`, "m"))?.[1] ?? "";
      return Array.from(list.matchAll(/- "?([^"\n]+)"?/g), ([, glob]) =>
        path.join(directory, glob!),
      );
    };
    const include = globs("include");
    const exclude = globs("exclude");
    watches.push(
      (file) =>
        include.some((glob) => matchesGlob(file, glob)) &&
        !exclude.some((glob) => matchesGlob(file, glob)),
    );
  }
  const changed = yield* spawner.string(gitCommand(source, "diff", "--name-only", "HEAD"));
  return changed
    .split("\n")
    .filter((file) => file !== "" && !watches.some((watch) => watch(file)))
    .map((file) => `grafts: we patch ${file}, but no graft watches it`);
});

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ref = process.argv[2] ?? "main";
  const root = path.resolve(import.meta.dirname, "..");
  const overlay = path.join(root, "upstream", "overlay");
  const repository = yield* Config.String("T3_TEST_REPOSITORY").pipe(
    Config.withDefault("https://github.com/pingdotgg/t3code"),
  );
  // The real path, because esbuild reports importers by theirs.
  const source = yield* fs
    .makeTempDirectoryScoped({ prefix: "t3code-upstream-" })
    .pipe(Effect.flatMap(fs.realPath));

  yield* git(source, "init", "--quiet");
  yield* git(source, "config", "remote.origin.url", repository);
  yield* git(source, "sparse-checkout", "set", "apps/web/src", "apps/server/src", "packages");
  yield* git(source, "fetch", "--quiet", "--depth=1", "--filter=blob:none", "origin", ref);
  yield* git(source, "checkout", "--quiet", "FETCH_HEAD");

  const problems: Array<string> = [];

  const added: Array<string> = [];
  for (const file of yield* fs.readDirectory(overlay, { recursive: true })) {
    if ((yield* fs.stat(path.join(overlay, file))).type === "File") added.push(`apps/web/${file}`);
  }
  added.push("apps/web/src/alchemy/protocol.ts", OVERLAY_FILE);
  for (const file of [...added, "apps/server/src/alchemy-extension.mjs"]) {
    if (yield* fs.exists(path.join(source, file))) {
      problems.push(`files: we add ${file}, but T3 Code has one now`);
    }
  }

  yield* fs.copy(overlay, path.join(source, "apps", "web"), { overwrite: true });
  yield* fs.copyFile(
    path.join(root, "src", "internal", "Protocol.ts"),
    path.join(source, "apps/web/src/alchemy/protocol.ts"),
  );
  yield* adaptContractsImportsInDir(source, path.join(source, "apps/web/src/alchemy"));
  yield* fs.writeFileString(
    path.join(source, OVERLAY_FILE),
    yield* adaptContractsImports(source, overlaySource(providers)),
  );
  problems.push(...(yield* unresolvedImports(source, added)));
  yield* reset(source);

  const checks = checksFor(path.join(root, "scripts", "runtime-probe.ts"));
  for (const { name, options, edits } of checks) {
    const broken = yield* brokenEdits(source, edits);
    problems.push(...broken);
    // Applying stops at the first broken edit, which is in the list already.
    if (broken.length > 0 || (name === "everything" && problems.length > 0)) continue;
    yield* applyAllPatches(source, options).pipe(
      Effect.catch((error) => Effect.sync(() => problems.push(`${name}: ${error.message}`))),
    );
    if (name === "everything") problems.push(...(yield* unwatchedFiles(root, source)));
    yield* reset(source);
  }

  for (const problem of problems) yield* Console.error(`${problem}\n`);
  if (problems.length > 0) {
    return yield* new UpstreamError({
      message: `${problems.length} of our changes don't fit T3 Code's ${ref}`,
    });
  }
  yield* Console.log(`Our changes fit T3 Code's ${ref}`);
}).pipe(Effect.scoped);

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
