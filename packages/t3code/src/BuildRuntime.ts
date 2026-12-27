import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { rolldown } from "rolldown";
import { configureDrivers, type BuiltIn } from "./internal/BuiltIns.ts";
import { patchClient } from "./internal/PatchClient.ts";
import { patchProviders } from "./internal/ProviderPatches.ts";
import { archiveUrl, releases } from "./internal/Releases.ts";
import { patchWorkspaces } from "./internal/WorkspacePatches.ts";
import type { ProviderSpec } from "./Provider.ts";
import type { Runtime } from "./Runtime.ts";
import type { WorkspacePolicy } from "./Workspace.ts";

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

const version = "0.1.17";
const target = "linux-x64";
const release = releases[version];

async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function extendServer(root: string, entry: string) {
  const directory = path.join(root, "apps/server/src");
  const file = path.join(directory, "server.ts");
  const source = await fs.readFile(file, "utf8");
  const anchor =
    "    yield* fixPath({ shellEnvironmentPrepared: config.shellEnvironmentPrepared });";
  if (source.split(anchor).length !== 2) throw new Error("T3 server startup anchor changed");
  const extension = await rolldown({ input: path.resolve(entry), platform: "node" });
  try {
    await extension.write({
      file: path.join(directory, "alchemy-extension.mjs"),
      format: "esm",
      codeSplitting: false,
    });
  } finally {
    await extension.close();
  }
  const startup = `
    yield* Effect.acquireRelease(
      Effect.promise(() => extension.start({ home: config.baseDir, version: packageJson.version })),
      (stop) => typeof stop === "function" ? Effect.promise(stop) : Effect.void,
    );`;
  await fs.writeFile(
    file,
    'import extension from "./alchemy-extension.mjs";\n' +
      source.replace(anchor, () => anchor + startup),
  );
}

/**
 * Compile the pinned T3 server and corresponding SDK client on Linux x64.
 * Reuse the pinned release's native dependencies, monitor and license notices.
 * Run with the upstream Node version and pnpm on PATH, outside app startup.
 */
export async function buildRuntime(options: BuildOptions): Promise<Runtime> {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("Build the custom runtime on Linux x64");
  }
  const work = await fs.mkdtemp(path.join(os.tmpdir(), "t3-runtime-"));
  const root = path.join(work, "source");
  const env = {
    ...process.env,
    PATH: path.join(root, "node_modules/.bin") + path.delimiter + process.env.PATH,
    CI: "1",
    APP_VERSION: version,
    T3CODE_TELEMETRY_CHANNEL: "dev",
  };
  const run = (cwd: string, command: string, ...args: string[]) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(command, args, { cwd, env, stdio: "inherit" });
      child.once("error", reject);
      child.once("exit", (code, signal) =>
        code === 0
          ? resolve()
          : reject(new Error(`${command} ${args[0]} failed (${signal ?? code})`)),
      );
    });

  try {
    await run(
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
    if ((await fs.readFile(path.join(root, ".git/HEAD"), "utf8")).trim() !== release.commit) {
      throw new Error("T3 release tag does not match the pinned commit");
    }
    const manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
    if (process.versions.node !== manifest.engines.node) {
      throw new Error(`Build T3 with Node ${manifest.engines.node}`);
    }
    const web = path.join(root, "apps/web");
    const server = path.join(root, "apps/server");
    await Effect.runPromise(patchClient(web).pipe(Effect.provide(NodeServices.layer)));
    if (options.providers?.length && options.exclude?.includes("acpRegistry")) {
      throw new Error("ACP providers require the acpRegistry driver");
    }
    await configureDrivers(root, options.exclude ?? [], options.providers ?? []);
    await patchProviders(root, options.providers ?? []);
    if (options.workspaces) await patchWorkspaces(root, options.workspaces);
    if (options.server) await extendServer(root, options.server);
    await run(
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
    const file = path.join(server, "package.json");
    const pkg = JSON.parse(await fs.readFile(file, "utf8"));
    await fs.writeFile(file, JSON.stringify({ ...pkg, version }, null, 2) + "\n");
    await run(root, process.execPath, "apps/server/scripts/cli.ts", "build-exe");
    await run(web, path.join(root, "node_modules/.bin/vp"), "build");
    await run(
      root,
      process.execPath,
      "scripts/apply-web-brand-assets.ts",
      "production",
      "apps/web/dist",
    );

    const stock = path.join(work, "stock.tar.gz");
    await run(work, "curl", "-fsSL", "--retry", "3", "-o", stock, archiveUrl(version, target));
    if ((await digest(stock)) !== release.archives[target])
      throw new Error("T3 release checksum mismatch");
    const stem = `t3-${version}-${target}`;
    const stage = path.join(work, stem);
    await fs.mkdir(stage);
    await run(stage, "tar", "-xzf", stock, "--strip-components=1");
    await fs.copyFile(path.join(server, "dist-exe/t3"), path.join(stage, "t3"));
    await fs.chmod(path.join(stage, "t3"), 0o755);
    await run(stage, "patchelf", "--set-rpath", "$ORIGIN/lib", "t3");
    const client = path.join(stage, "client");
    const licenses = "third-party-licenses.json";
    await fs.copyFile(path.join(client, licenses), path.join(web, "dist", licenses));
    await fs.rm(client, { recursive: true });
    await fs.rename(path.join(web, "dist"), client);
    await fs.copyFile(path.join(root, "LICENSE"), path.join(stage, "LICENSE"));
    const archive = path.join(work, stem + ".tar.gz");
    await run(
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
    await run(
      root,
      process.execPath,
      "scripts/smoke-cli-archive.ts",
      "--archive",
      archive,
      "--expect-version",
      version,
    );
    const sha256 = await digest(archive);
    const output = path.resolve(options.output);
    await fs.mkdir(output, { recursive: true });
    const name = `${stem}-${sha256}.tar.gz`;
    const runtime: Runtime = { version, target, sha256, archive: name };
    await fs.copyFile(archive, path.join(output, name));
    await fs.writeFile(
      path.join(output, name + ".json"),
      JSON.stringify(
        {
          ...runtime,
          commit: release.commit,
          node: process.versions.node,
          packageManager: manifest.packageManager,
        },
        null,
        2,
      ) + "\n",
    );
    return { ...runtime, archive: path.join(output, name) };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}
