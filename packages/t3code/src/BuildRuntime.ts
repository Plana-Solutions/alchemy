import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { applyAllPatches, validatePatchOptions } from "./internal/ApplyPatches.ts";
import type { BuiltIn } from "./internal/BuiltIns.ts";
import { archiveUrl, releases, RUNTIME_TARGET, RUNTIME_VERSION } from "./internal/Releases.ts";
import type { ProviderSpec } from "./Provider.ts";
import { RuntimeError, type Runtime } from "./Runtime.ts";
import type { WorkspacePolicy } from "./Workspace.ts";

export type { BuiltIn } from "./internal/BuiltIns.ts";

export interface BuildOptions {
  /** Directory for the immutable archive and its portable manifest. */
  readonly output: string;
  /** Module default-exporting a ServerExtension. */
  readonly server?: string;
  /** Named ACP instances registered when the server starts. */
  readonly providers?: readonly ProviderSpec[];
  /** Remove these native drivers from the server and matching client. */
  readonly exclude?: readonly BuiltIn[];
  /** Default strategy for root launches. Explicit worktrees take precedence. */
  readonly workspaces?: Exclude<WorkspacePolicy, { type: "remote" }>;
}

const version = RUNTIME_VERSION;
const target = RUNTIME_TARGET;
const release = releases[version];

const UpstreamPackageJson = Schema.fromJsonString(
  Schema.Struct({
    engines: Schema.Struct({ node: Schema.String }),
    packageManager: Schema.String,
  }),
);

const ServerPackageJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

const digest = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const hash = yield* Effect.sync(() => createHash("sha256"));
  yield* fs.stream(file, { chunkSize: 1024 * 1024 }).pipe(
    Stream.tap((chunk) => Effect.sync(() => hash.update(chunk))),
    Stream.runDrain,
  );
  return yield* Effect.sync(() => hash.digest("hex"));
});

/**
 * Compile the pinned T3 server and corresponding SDK client on Linux x64.
 * Reuse the pinned release's native dependencies, monitor and license notices.
 * Run with the upstream Node version and pnpm on PATH, outside app startup.
 */
export const buildRuntime = Effect.fn("T3Code.buildRuntime")(function* (options: BuildOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner;
  const host = yield* Effect.sync(() => ({
    platform: process.platform,
    arch: process.arch,
    execPath: process.execPath,
    nodeVersion: process.versions.node,
    env: process.env,
  }));
  if (host.platform !== "linux" || host.arch !== "x64") {
    return yield* new RuntimeError({ message: "Build the custom runtime on Linux x64" });
  }
  yield* validatePatchOptions(options);

  const work = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-" });
  const root = path.join(work, "source");
  const env: Record<string, string | undefined> = {
    ...host.env,
    PATH: `${path.join(root, "node_modules/.bin")}:${host.env.PATH ?? ""}`,
    CI: "1",
    APP_VERSION: version,
    T3CODE_TELEMETRY_CHANNEL: "dev",
  };
  const run = Effect.fnUntraced(function* (
    cwd: string,
    command: string,
    ...args: ReadonlyArray<string>
  ) {
    const code = yield* spawner.exitCode(
      ChildProcess.make(command, args, {
        cwd,
        env,
        extendEnv: false,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      }),
    );
    if (code !== 0) {
      return yield* new RuntimeError({
        message: `${command} ${args[0] ?? ""} failed (${code})`,
      });
    }
  });

  yield* run(
    work,
    "git",
    "clone",
    "--quiet",
    "--depth",
    "1",
    "--branch",
    `v${version}`,
    "https://github.com/pingdotgg/t3code",
    root,
  );
  const head = (yield* fs.readFileString(path.join(root, ".git/HEAD"))).trim();
  if (head !== release.commit) {
    return yield* new RuntimeError({
      message: "T3 release tag does not match the pinned commit",
    });
  }
  const rootPkgText = yield* fs.readFileString(path.join(root, "package.json"));
  const manifest = yield* Schema.decodeEffect(UpstreamPackageJson)(rootPkgText).pipe(
    Effect.mapError(
      (cause) => new RuntimeError({ message: `Invalid upstream package.json: ${cause.message}` }),
    ),
  );
  if (host.nodeVersion !== manifest.engines.node) {
    return yield* new RuntimeError({ message: `Build T3 with Node ${manifest.engines.node}` });
  }
  const web = path.join(root, "apps/web");
  const server = path.join(root, "apps/server");
  yield* applyAllPatches(root, options);
  yield* run(
    root,
    "pnpm",
    "install",
    "--frozen-lockfile",
    "--filter",
    "t3...",
    "--filter",
    "@t3tools/monorepo",
    "--filter",
    "@t3tools/scripts...",
    "--filter",
    "@t3tools/web...",
  );
  const serverPkgFile = path.join(server, "package.json");
  const serverPkgText = yield* fs.readFileString(serverPkgFile);
  const pkg = yield* Schema.decodeEffect(ServerPackageJson)(serverPkgText).pipe(
    Effect.mapError(
      (cause) =>
        new RuntimeError({ message: `Invalid upstream server package.json: ${cause.message}` }),
    ),
  );
  yield* fs.writeFileString(serverPkgFile, `${JSON.stringify({ ...pkg, version }, null, 2)}\n`);
  yield* run(root, host.execPath, "apps/server/scripts/cli.ts", "build-exe");
  yield* run(web, path.join(root, "node_modules/.bin/vp"), "build");
  yield* run(
    root,
    host.execPath,
    "scripts/apply-web-brand-assets.ts",
    "production",
    "apps/web/dist",
  );

  const stock = path.join(work, "stock.tar.gz");
  yield* run(work, "curl", "-fsSL", "--retry", "3", "-o", stock, archiveUrl(version, target));
  const stockDigest = yield* digest(stock);
  if (stockDigest !== release.archives[target]) {
    return yield* new RuntimeError({ message: "T3 release checksum mismatch" });
  }
  const stem = `t3-${version}-${target}`;
  const stage = path.join(work, stem);
  yield* fs.makeDirectory(stage);
  yield* run(stage, "tar", "-xzf", stock, "--strip-components=1");
  yield* fs.copyFile(path.join(server, "dist-exe/t3"), path.join(stage, "t3"));
  yield* fs.chmod(path.join(stage, "t3"), 0o755);
  yield* run(stage, "patchelf", "--set-rpath", "$ORIGIN/lib", "t3");
  const client = path.join(stage, "client");
  const licenses = "third-party-licenses.json";
  yield* fs.copyFile(path.join(client, licenses), path.join(web, "dist", licenses));
  yield* fs.remove(client, { recursive: true });
  yield* fs.rename(path.join(web, "dist"), client);
  yield* fs.copyFile(path.join(root, "LICENSE"), path.join(stage, "LICENSE"));
  const archive = path.join(work, `${stem}.tar.gz`);
  yield* run(
    work,
    "tar",
    "--sort=name",
    // Build hosts may use umask 077. Containers drop root before serving.
    "--mode=u+rwX,go+rX,go-w",
    "--mtime=@0",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    "-czf",
    archive,
    stem,
  );
  yield* run(
    root,
    host.execPath,
    "scripts/smoke-cli-archive.ts",
    "--archive",
    archive,
    "--expect-version",
    version,
  );
  const sha256 = yield* digest(archive);
  const output = path.resolve(options.output);
  yield* fs.makeDirectory(output, { recursive: true });
  const name = `${stem}-${sha256}.tar.gz`;
  const runtime: Runtime = { version, target, sha256, archive: name };
  yield* fs.copyFile(archive, path.join(output, name));
  yield* fs.writeFileString(
    path.join(output, `${name}.json`),
    `${JSON.stringify(
      {
        ...runtime,
        commit: release.commit,
        node: host.nodeVersion,
        packageManager: manifest.packageManager,
      },
      null,
      2,
    )}\n`,
  );
  return { ...runtime, archive: path.join(output, name) } satisfies Runtime;
}, Effect.scoped);
