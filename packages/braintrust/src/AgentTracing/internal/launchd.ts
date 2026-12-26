import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { moduleExtension } from "alchemy/Util/Node";
import * as Data from "effect/Data";
import type { AgentTracingProps } from "./config.ts";

export interface Installation {
  readonly label: string;
  readonly owner: string;
  readonly version: string;
  readonly running: boolean;
}
export class InstallError extends Data.TaggedError("BraintrustInstallError")<{
  readonly message: string;
}> {
  constructor(message: string) {
    super({ message });
  }
}
const run = promisify(execFile);
const home = homedir();
const label =
  "run.alchemy.braintrust." + createHash("sha256").update(home).digest("hex").slice(0, 12);
const domain = () => "gui/" + process.getuid!();
const agents = join(home, "Library/LaunchAgents");
const plist = join(agents, label + ".plist");
const base = join(home, ".local/share", label);
const state = join(home, ".local/state/alchemy-bt");
const ext = moduleExtension(import.meta.url);
const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const plugin = source("../../internal/redact.mjs");
const files = ["bt", "watch.js", "redact.mjs", "config.json"];

async function digest(paths: string[]) {
  const hash = createHash("sha256");
  for (const path of paths) hash.update(await readFile(path));
  return hash.digest("hex");
}
export function version(config: AgentTracingProps) {
  return digest([
    config.binary,
    plugin,
    ...["./watch", "./config", "./args", "./sessions", "../Runtime"].map((p) => source(p + ext)),
  ]);
}

async function status() {
  try {
    return (await run("/bin/launchctl", ["print", domain() + "/" + label])).stdout;
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ESRCH" ||
      (error as { code?: number }).code === 113
    )
      return "";
    throw error;
  }
}
async function stop() {
  if (!(await status())) return;
  await run("/bin/launchctl", ["bootout", domain() + "/" + label]);
  for (let i = 0; i < 60; i++) {
    if (!(await status())) return;
    await delay(500);
  }
  throw new InstallError("The previous watcher did not stop");
}

export async function read(): Promise<Installation | undefined> {
  const job = await status();
  if (!existsSync(plist)) {
    if (job)
      throw new InstallError("A launch agent with this label already exists without its manifest");
    return undefined;
  }
  const { stdout } = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist]);
  const manifest = JSON.parse(stdout);
  const vars = manifest.EnvironmentVariables;
  if (
    manifest.Label !== label ||
    manifest.ProgramArguments?.[1] !== join(base, "watch.js") ||
    !vars?.ALCHEMY_OWNER
  )
    throw new InstallError("Refusing to manage an unrelated launch agent");
  const paths = files.map((name) => join(base, name));
  const intact = paths.every((p) => existsSync(p)) && (await digest(paths)) === vars.ALCHEMY_FILES;
  return {
    label,
    owner: vars.ALCHEMY_OWNER,
    version: intact ? vars.ALCHEMY_VERSION : "",
    running:
      /\n\s*state = running/.test(job) &&
      existsSync(join(base, "ready")) &&
      (await readFile(join(base, "ready"), "utf8")) === job.match(/\bpid = (\d+)/)?.[1],
  };
}
async function start() {
  await run("/bin/launchctl", ["bootstrap", domain(), plist]);
  for (let i = 0; i < 30; i++) {
    const job = await status();
    const pid = job.match(/\bpid = (\d+)/)?.[1];
    if (
      pid &&
      existsSync(join(base, "ready")) &&
      (await readFile(join(base, "ready"), "utf8")) === pid
    )
      return;
    await delay(300);
  }
  throw new InstallError("Watcher failed to signal readiness");
}

export async function install(config: AgentTracingProps, owner: string, previous?: Installation) {
  if (process.platform !== "darwin")
    throw new InstallError("Watcher requires macOS and a logged-in user");
  if (
    !isAbsolute(config.binary) ||
    !config.agents.length ||
    !config.projectId.trim() ||
    !config.orgName.trim()
  )
    throw new InstallError(
      "Specify a project, organization, absolute bt path and at least one agent",
    );
  const current = await read();
  if (current && current.owner !== owner && current.owner !== previous?.owner)
    throw new InstallError("Watcher ownership changed");
  if (!current && existsSync(base)) throw new InstallError("Watcher directory already exists");
  const bun = process.versions.bun
    ? process.execPath
    : (await run("/usr/bin/which", ["bun"])).stdout.trim();
  const help = await run(config.binary, ["trace", "import", "--help"], { timeout: 10000 });
  if (!help.stdout.includes("--attach") || !help.stdout.includes("--plugin"))
    throw new InstallError("bt must support trace import --attach and --plugin");
  for (const dir of [agents, state, join(home, ".local/share")])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(base + ".stage-");
  try {
    await run(
      bun,
      ["build", source("./watch" + ext), "--target=bun", "--outfile=" + join(stage, "watch.js")],
      { timeout: 30000 },
    );
    await copyFile(config.binary, join(stage, "bt"));
    await chmod(join(stage, "bt"), 0o700);
    await copyFile(plugin, join(stage, "redact.mjs"));
    await writeFile(join(stage, "config.json"), JSON.stringify(config), { mode: 0o600 });
    const manifest = {
      Label: label,
      ProgramArguments: [bun, join(base, "watch.js")],
      KeepAlive: true,
      ExitTimeOut: 75,
      StandardOutPath: join(state, "sent.log"),
      StandardErrorPath: join(state, "errors.log"),
      EnvironmentVariables: {
        HOME: home,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        ALCHEMY_OWNER: owner,
        ALCHEMY_VERSION: await version(config),
        ALCHEMY_FILES: await digest(files.map((name) => join(stage, name))),
      },
    };
    await writeFile(join(stage, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
    await run("/usr/bin/plutil", [
      "-convert",
      "xml1",
      "-o",
      join(stage, "job.plist"),
      join(stage, "manifest.json"),
    ]);
    if (current) await stop();
    const backup = stage + ".previous";
    if (current) await rename(base, backup);
    try {
      await rename(stage, base);
      await rename(join(base, "job.plist"), plist);
      await start();
      const installed = await read();
      if (!installed?.running || !installed.version)
        throw new InstallError("Watcher failed verification");
      if (current) await rm(backup, { recursive: true, force: true });
      return installed;
    } catch (error) {
      await stop();
      await rm(base, { recursive: true, force: true });
      if (current) {
        await rename(backup, base);
        await run("/usr/bin/plutil", [
          "-convert",
          "xml1",
          "-o",
          plist,
          join(base, "manifest.json"),
        ]);
        await start();
      } else await rm(plist, { force: true });
      throw error;
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function remove(owner: string) {
  const current = await read();
  if (!current) return;
  if (current.owner !== owner) throw new InstallError("Refusing to remove another stack's watcher");
  await stop();
  // Reinstalling must never import requests made while tracing was off.
  await rm(join(state, "state.json"), { force: true });
  await rm(base, { recursive: true, force: true });
  await rm(plist, { force: true });
}
