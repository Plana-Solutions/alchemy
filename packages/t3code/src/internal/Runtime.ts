/** Downloads a T3 Code release and lays a product out beside it. */

import * as crypto from "node:crypto";
import * as zlib from "node:zlib";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { RuntimeError } from "../Runtime.ts";
import {
  APP_FILE,
  ARCHIVE,
  CLIENT_DIR,
  ICON,
  LAUNCHER,
  UI_DIR,
  UI_PATH,
  type AppFile,
} from "./AppDirectory.ts";
import { assembleClient } from "./Client.ts";
import { archiveUrl, releases, type Target, type Version } from "./Releases.ts";

export { RuntimeError };

const sha256 = (bytes: Uint8Array | string) =>
  Effect.sync(() => crypto.createHash("sha256").update(bytes).digest("hex"));

const currentPlatformTarget = Effect.sync(() => `${process.platform}-${process.arch}`);

const currentTarget = (version: Version) =>
  Effect.flatMap(currentPlatformTarget, (target) =>
    Object.hasOwn(releases[version].archives, target)
      ? Effect.succeed(target as Target)
      : Effect.fail(
          new RuntimeError({ message: `T3 Code ${version} has no release for ${target}` }),
        ),
  );

const tar = Effect.fn(function* (args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner;
  const windows = yield* Effect.sync(() => process.platform === "win32");
  // Git for Windows has a tar too, often first on the path, and it can't read a zip. Git's
  // shell also puts this name in capitals.
  const command = windows
    ? `${yield* Config.String("SystemRoot").pipe(
        Config.orElse(() => Config.String("SYSTEMROOT")),
        Config.withDefault("C:\\Windows"),
      )}\\System32\\tar.exe`
    : "tar";
  const code = yield* spawner.exitCode(
    ChildProcess.make(command, args, { stdout: "ignore", stderr: "inherit" }),
  );
  if (code !== 0) return yield* new RuntimeError({ message: `tar ${args[0]} exited with ${code}` });
});

/** The extracted official release, downloaded once and checked against its pinned SHA-256. */
const ensureRelease = Effect.fn(function* (version: Version, releasesDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = yield* currentTarget(version);
  const directory = path.join(releasesDir, `${version}-${target}`);
  if (yield* fs.exists(directory)) return directory;

  const url = archiveUrl(version, target);
  yield* Effect.logInfo(`Downloading T3 Code ${version} from ${url}`);
  yield* fs.makeDirectory(releasesDir, { recursive: true });
  // Beside the final directory, so the rename below stays on one file system.
  const work = yield* fs.makeTempDirectoryScoped({ directory: releasesDir, prefix: ".download-" });
  const archive = path.join(work, "archive");
  const download = HttpClient.HttpClient.pipe(
    Effect.map(HttpClient.filterStatusOk),
    Effect.flatMap((http) => http.get(url)),
    Effect.flatMap((response) =>
      Effect.suspend(() => {
        const hash = crypto.createHash("sha256");
        return response.stream.pipe(
          Stream.tap((chunk) => Effect.sync(() => hash.update(chunk))),
          Stream.run(fs.sink(archive)),
          Effect.map(() => hash.digest("hex")),
        );
      }),
    ),
  );
  const digest = yield* Effect.gen(function* () {
    const { attempt } = yield* Schedule.CurrentMetadata;
    if (attempt > 0) {
      // During backoff another launcher may rename its verified release into place.
      // Check once more at the retry deadline before starting another download.
      const published = fs.exists(directory).pipe(Effect.orElseSucceed(() => false));
      const ready = yield* published.pipe(
        Effect.repeat({
          schedule: Schedule.min([
            Schedule.exponential("25 millis"),
            Schedule.spaced("500 millis"),
          ]),
          until: (exists) => exists,
        }),
        Effect.timeoutOrElse({ duration: 1000 * 2 ** (attempt - 1), orElse: () => published }),
      );
      if (ready) return;
    }
    return yield* download;
  }).pipe(
    // About a minute: GitHub answers 5xx for that long now and then.
    Effect.retry({
      times: 6,
      // Not a full disk or a refusal. An answer that is cut short is a `DecodeError`.
      while: (error) =>
        error._tag === "HttpClientError" &&
        (error.reason._tag === "DecodeError" || HttpClient.isTransientError(error)),
    }),
    Effect.mapError(
      (cause) => new RuntimeError({ message: `Could not download ${url}: ${cause.message}` }),
    ),
  );
  if (digest === undefined) return directory;
  const expected = releases[version].archives[target];
  if (digest !== expected) {
    return yield* new RuntimeError({
      message: `${url} has SHA-256 ${digest}, not the pinned ${expected}`,
    });
  }
  return yield* install(work, archive, directory);
}, Effect.scoped);

const install = Effect.fn(function* (work: string, archive: string, directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const extracted = path.join(work, "release");
  yield* fs.makeDirectory(extracted);
  yield* tar(["-xf", archive, "-C", extracted, "--strip-components=1"]);
  const windows = yield* Effect.sync(() => process.platform === "win32");
  for (const name of [windows ? "t3.exe" : "t3", "client/index.html"]) {
    if (!(yield* fs.exists(path.join(extracted, name)))) {
      return yield* new RuntimeError({ message: `Missing ${name} in T3 runtime` });
    }
  }
  yield* fs.rename(extracted, directory).pipe(
    // Another process finished the same installation first.
    Effect.catchTag("PlatformError", (error) =>
      Effect.flatMap(fs.exists(directory), (exists) => (exists ? Effect.void : Effect.fail(error))),
    ),
  );
  return directory;
}, Effect.scoped);

const ensureCustom = Effect.fn(function* (
  app: string,
  releases: string,
  runtime: NonNullable<AppFile["runtime"]>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostTarget = yield* currentPlatformTarget;
  if (runtime.target !== hostTarget || !/^[a-f0-9]{64}$/.test(runtime.sha256)) {
    return yield* new RuntimeError({
      message: "Invalid digest or incompatible custom T3 runtime target",
    });
  }
  const directory = path.join(releases, `custom-${runtime.sha256}`);
  if (yield* fs.exists(directory)) return directory;
  yield* fs.makeDirectory(releases, { recursive: true });
  const work = yield* fs.makeTempDirectoryScoped({ directory: releases, prefix: ".install-" });
  const archive = path.join(work, ARCHIVE);
  const hash = yield* Effect.sync(() => crypto.createHash("sha256"));
  // A local runtime can span hundreds of MiB. Keep the copy bounded and
  // avoid a read and write for every 64 KiB of the archive.
  yield* fs.stream(path.join(app, ARCHIVE), { chunkSize: 1024 * 1024 }).pipe(
    Stream.tap((chunk) => Effect.sync(() => hash.update(chunk))),
    Stream.run(fs.sink(archive)),
  );
  const computedDigest = yield* Effect.sync(() => hash.digest("hex"));
  if (computedDigest !== runtime.sha256) {
    return yield* new RuntimeError({
      message: "Custom T3 runtime archive failed SHA-256 verification",
    });
  }
  return yield* install(work, archive, directory);
}, Effect.scoped);

/**
 * Links a directory through `FileSystem`. On Windows without symlink
 * privileges, falls back to an NTFS junction via `mklink /J`.
 */
const linkDirectory = Effect.fnUntraced(function* (target: string, link: string) {
  const fs = yield* FileSystem.FileSystem;
  const windows = yield* Effect.sync(() => process.platform === "win32");
  if (!windows) {
    yield* fs.symlink(target, link);
    return;
  }
  yield* fs.symlink(target, link).pipe(
    Effect.catchTag("PlatformError", (error) =>
      Effect.gen(function* () {
        if (error.reason._tag !== "PermissionDenied") return yield* error;
        const spawner = yield* ChildProcessSpawner;
        const comspec = yield* Config.String("ComSpec").pipe(
          Config.orElse(() => Config.String("COMSPEC")),
          Config.withDefault("cmd.exe"),
        );
        const code = yield* spawner.exitCode(
          ChildProcess.make(comspec, ["/d", "/c", "mklink", "/J", link, target], {
            stdout: "ignore",
            stderr: "inherit",
          }),
        );
        if (code !== 0) {
          return yield* new RuntimeError({
            message: `Could not link ${link}: mklink exited ${code}`,
          });
        }
      }),
    ),
  );
});

/**
 * Puts the product's UI in the client. T3 Code's desktop app serves a custom
 * frontend only from inside its folder, so it is a copy. An image is assembled
 * before the UI is there and can't change once it runs, so it gets a link.
 */
const placeUi = Effect.fn(function* (app: string, client: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [from, to] = [path.join(app, UI_DIR), path.join(client, UI_PATH)];
  if (Option.isSome(yield* Effect.option(fs.readLink(to)))) return;
  yield* fs.makeDirectory(path.dirname(to), { recursive: true });
  if (!(yield* fs.exists(from))) return yield* linkDirectory(from, to);
  yield* fs.remove(to, { recursive: true, force: true });
  yield* fs.copy(from, to);
});

/** What `client.json` says about the patched client beside it. */
interface ClientRecord {
  readonly version: string;
  readonly officialTexts: ReadonlyArray<string>;
  readonly files: Record<string, string>;
}

/** Unpacks the files our patches changed, checking each against its record. */
const extractPatched = Effect.fn(function* (
  record: ClientRecord,
  from: string,
  to: string,
  version: Version,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (record.version !== version) {
    return yield* new RuntimeError({
      message: `The patched client is for T3 Code ${record.version}, not ${version}`,
    });
  }
  const archive = `${to}.tar`;
  const compressed = yield* fs.readFile(path.join(from, "client.tar.br"));
  const unpacked = yield* Effect.try({
    try: () => zlib.brotliDecompressSync(compressed),
    catch: () => new RuntimeError({ message: "The patched client is damaged" }),
  });
  yield* fs.writeFile(archive, unpacked);
  yield* fs.makeDirectory(to, { recursive: true });
  yield* tar(["-xf", archive, "-C", to]);
  yield* fs.remove(archive);
  const verify = Effect.fnUntraced(function* (file: string, digest: string) {
    const content = yield* fs.readFile(path.join(to, file));
    if ((yield* sha256(content)) !== digest) {
      return yield* new RuntimeError({ message: `The patched client's ${file} is damaged` });
    }
  });
  // Read ahead, but report both read and checksum failures in manifest order.
  yield* Stream.fromIterable(Object.entries(record.files)).pipe(
    Stream.mapEffect(([file, digest]) => Effect.result(verify(file, digest)), { concurrency: 12 }),
    Stream.runForEach(Effect.fromResult),
  );
});

/**
 * The directory whose `t3` runs the product. Without a brand that is the
 * official release itself. With one it holds the same executable beside the
 * product's client, because T3 serves the `client` directory next to its own
 * executable and offers no setting for it.
 */
export const prepare = Effect.fn(function* (app: string, releasesDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const appFile = yield* fs.readFileString(path.join(app, APP_FILE));
  const { version, brand, ui, runtime: custom } = JSON.parse(appFile) as AppFile;
  const release = yield* custom
    ? ensureCustom(app, releasesDir, custom)
    : ensureRelease(version, releasesDir);
  if (brand === null) return release;

  const runtime = path.join(app, "runtime");
  const stamp = path.join(runtime, ".complete");
  const icon = yield* fs.readFile(path.join(app, ICON));
  const record = yield* fs.readFileString(path.join(app, CLIENT_DIR, "client.json"));
  // The launcher holds the code that assembles the client.
  const launcher = yield* fs.readFile(path.join(app, LAUNCHER));
  const iconHash = yield* sha256(icon);
  const launcherHash = yield* sha256(launcher);
  const key = yield* sha256(JSON.stringify([release, brand, ui, iconHash, record, launcherHash]));
  const current = yield* fs.readFileString(stamp).pipe(Effect.orElseSucceed(() => ""));
  if (current === key) {
    if (ui) yield* placeUi(app, path.join(runtime, "client"));
    return runtime;
  }

  yield* fs.remove(runtime, { recursive: true, force: true });
  yield* fs.makeDirectory(runtime, { recursive: true });
  for (const entry of yield* fs.readDirectory(release)) {
    if (entry === "client") continue;
    const [from, to] = [path.join(release, entry), path.join(runtime, entry)];
    if ((yield* fs.stat(from)).type === "Directory") {
      yield* linkDirectory(from, to);
    } else {
      // T3 finds its client through the executable's real path, so not a symlink.
      yield* fs.link(from, to).pipe(Effect.catchTag("PlatformError", () => fs.copyFile(from, to)));
    }
  }
  const patched = path.join(runtime, ".patched");
  const client = JSON.parse(record) as ClientRecord;
  // A custom runtime already includes the overlay and its provider-specific chunks.
  if (custom) yield* fs.makeDirectory(patched);
  else yield* extractPatched(client, path.join(app, CLIENT_DIR), patched, version);
  yield* assembleClient({
    official: path.join(release, "client"),
    patched,
    out: path.join(runtime, "client"),
    key: key.slice(0, 12),
    name: brand.name,
    icon,
    ui,
    theme: brand.theme,
    officialTexts: client.officialTexts,
  });
  yield* fs.remove(patched, { recursive: true });
  if (ui) yield* placeUi(app, path.join(runtime, "client"));
  yield* fs.writeFileString(stamp, key);
  return runtime;
});
