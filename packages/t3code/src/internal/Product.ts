/** Checks an app's props and writes the app directory they describe. */
import { createRequire } from "node:module";
import { dotAlchemyDirectory } from "alchemy/AlchemyContext";
import * as Bundle from "alchemy/Bundle/Bundle";
import { resolveMainPath } from "alchemy/Bundle/TempRoot";
import { encodeFqn } from "alchemy/FQN";
import { envString } from "alchemy/RuntimeContext";
import { Stack } from "alchemy/Stack";
import { sha256 } from "alchemy/Util/sha256";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type { AppProps } from "../App.ts";
import {
  AGENT_ENV_PREFIX,
  APP_FILE,
  ARCHIVE,
  CLIENT_DIR,
  ICON,
  LAUNCHER,
  PROGRAM_DIR,
  RELAY,
  UI_DIR,
  type AppFile,
} from "./AppDirectory.ts";
import {
  launcherBundle,
  programBundle,
  relayBundle,
  uiBundle,
  type BundleOptions,
} from "./Bundles.ts";
import { readIconSize, validateName } from "./Client.ts";
import { isVersion, RUNTIME_TARGET, RUNTIME_VERSION, versions, type Version } from "./Releases.ts";
import { Theme } from "./Theme.ts";

export class AppError extends Data.TaggedError("T3Code.AppError")<{
  readonly message: string;
}> {}

/** Names the launcher sets itself. */
const RESERVED = /^(?:PORT|HOST|T3CODE_(?:HOME|HOST|PORT|APP_.*))$/;

/** A program may read these, but T3 Code and its agents need them as well. */
const SHARED = ["HOME", "PATH"];

const Manifest = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

/**
 * The T3 Code version to run: the one the consumer's `t3` dependency pins, so
 * upgrading T3 is a dependency change like any other.
 */
const resolveVersion = Effect.fn(function* (props: AppProps) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = props.main ?? props.ui;
  const from = source ? yield* resolveMainPath(source) : path.resolve("package.json");
  const version =
    props.version ??
    (yield* Effect.try(() => createRequire(from).resolve("t3/package.json")).pipe(
      Effect.flatMap((file) => fs.readFileString(file)),
      Effect.flatMap(Schema.decodeEffect(Manifest)),
      Effect.map(({ version }) => version),
      Effect.mapError(
        () =>
          new AppError({
            message: `Could not find the "t3" package from ${from}. Install it to choose a T3 Code version, for example "t3@${versions.at(-1)}".`,
          }),
      ),
    ));
  if (isVersion(version)) return version;
  return yield* new AppError({
    message: `T3 Code ${version} is not supported by this version of @alchemy.run/t3code, which supports ${versions.join(" and ")}. Upgrade the package, or install one of those.`,
  });
});

const ThemeFile = Schema.fromJsonString(Theme);

/** What T3 Code publishes of a theme file, or a failure that says what is wrong with it. */
const readTheme = Effect.fn(function* (file: string, productName: string) {
  const fs = yield* FileSystem.FileSystem;
  const resolved = yield* resolveMainPath(file);
  const text = yield* fs.readFileString(resolved);
  const theme = yield* Schema.decodeEffect(ThemeFile)(text).pipe(
    Effect.mapError(
      ({ message }) =>
        new AppError({
          message: `brand.theme ${file} must be a T3 Code theme with a light and a dark palette. ${message}`,
        }),
    ),
  );
  if (theme.name !== productName) return theme;
  return yield* new AppError({
    message: `brand.theme ${file} needs another "name" than ${productName}, which Settings > Appearance calls the default colors`,
  });
});

/** Everything about a product that decides what its app directory holds. */
export interface Product {
  readonly app: AppFile;
  readonly archive?: string | undefined;
  readonly icon: string | undefined;
  readonly ui: string | undefined;
  readonly main: string | undefined;
}

export const resolveProduct = Effect.fn(function* (props: AppProps & { isExternal?: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  const reserved = Object.keys({ ...props.env, ...props.agentEnv }).find((name) =>
    RESERVED.test(name),
  );
  if (reserved) {
    return yield* new AppError({ message: `T3Code.App sets ${reserved} itself` });
  }
  if (props.ui && !props.brand) {
    return yield* new AppError({
      message:
        "An app with a `ui` needs a `brand`: T3 Code's trademark policy asks modified builds to use their own name and icon.",
    });
  }
  if (props.isExternal && props.main) {
    return yield* new AppError({
      message: "`main` needs a server program as the third argument of T3Code.App",
    });
  }
  if (!props.isExternal && !props.main) {
    return yield* new AppError({
      message: "A server program needs `main: import.meta.url` in the options of T3Code.App",
    });
  }
  if (props.isExternal && Object.keys(props.env ?? {}).length > 0) {
    return yield* new AppError({
      message:
        "`env` is for a server program, and this app has none. T3 Code and its agents get `agentEnv`.",
    });
  }
  const runtime = props.runtime;
  const version: Version =
    runtime && !props.version ? runtime.version : yield* resolveVersion(props);
  if (
    runtime &&
    (runtime.version !== RUNTIME_VERSION ||
      runtime.version !== version ||
      runtime.target !== RUNTIME_TARGET ||
      !/^[a-f0-9]{64}$/.test(runtime.sha256))
  ) {
    return yield* new AppError({
      message: `Expected a matching T3 ${RUNTIME_VERSION} ${RUNTIME_TARGET} runtime with a SHA-256 digest`,
    });
  }
  if (runtime && !props.brand) {
    return yield* new AppError({ message: "A custom runtime needs its own brand name and icon" });
  }
  const icon = props.brand && (yield* resolveMainPath(props.brand.icon));
  if (props.brand && icon) {
    yield* validateName(props.brand.name);
    const iconBytes = yield* fs.readFile(icon);
    yield* readIconSize(iconBytes);
  }
  const theme = props.brand?.theme && (yield* readTheme(props.brand.theme, props.brand.name));
  return {
    ...(runtime && { archive: yield* resolveMainPath(runtime.archive) }),
    app: {
      ...(runtime && {
        runtime: { version: runtime.version, target: runtime.target, sha256: runtime.sha256 },
      }),
      version,
      brand: props.brand ? { name: props.brand.name, ...(theme && { theme }) } : null,
      ui: props.ui !== undefined,
      program: props.main !== undefined,
      programEnv: Object.keys(props.env ?? {})
        .filter((name) => !SHARED.includes(name))
        .sort(),
    },
    icon,
    // Paths, because a module that `alchemy dev` reloads gets a new `import.meta.url`.
    ui: props.ui && (yield* resolveMainPath(props.ui)),
    main: props.main && (yield* resolveMainPath(props.main)),
  } satisfies Product as Product;
});

/**
 * The variables the launcher needs: those of T3 and its agents, and the
 * program's. A name both have carries the agents' value under a prefix.
 */
export const environmentOf = Effect.fn(function* (props: AppProps) {
  const stack = yield* Stack;
  return {
    ...Object.fromEntries(
      Object.entries(props.agentEnv ?? {}).map(([name, value]) => [
        props.env && name in props.env ? `${AGENT_ENV_PREFIX}${name}` : name,
        value,
      ]),
    ),
    ...(props.main && {
      ALCHEMY_STACK_NAME: stack.name,
      ALCHEMY_STAGE: stack.stage,
      ALCHEMY_PHASE: "runtime",
      ...Object.fromEntries(
        Object.entries(props.env ?? {}).flatMap(([key, value]) => {
          const text = envString(value);
          return text === undefined
            ? []
            : [[key, Redacted.isRedacted(value) ? Redacted.make(text) : text]];
        }),
      ),
    }),
  } as Record<string, string | Redacted.Redacted<string>>;
});

/** Where one app's generated files and development data live, under `.alchemy`. */
export const appRoot = Effect.fn(function* (fqn: string) {
  const path = yield* Path.Path;
  const stack = yield* Stack;
  const dotAlchemy = yield* dotAlchemyDirectory;
  const name = `${stack.name}-${stack.stage}-${encodeFqn(fqn)}`;
  return path.join(path.resolve(dotAlchemy), "t3code", name);
});

/** Gives each bundle a directory of its own, because the default is one per resource. */
export const outputTo = (
  root: string,
  name: string,
  { input, output }: BundleOptions,
): [BundleOptions["input"], BundleOptions["output"]] => [
  input,
  { ...output, dir: `${root}/bundles/${name}`, cleanDir: true },
];

type Files = Map<string, string | Uint8Array>;

export const inDirectory = (directory: string, output: Bundle.BundleOutput) =>
  output.files.map(({ path, content }) => [`${directory}/${path}`, content] as const);

/** The files that don't come from the product's own code. */
export const baseFiles = Effect.fn(function* (root: string, { app, icon, archive }: Product) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const launcherOptions = yield* launcherBundle;
  const launcher = yield* Bundle.build(...outputTo(root, "launcher", launcherOptions));
  const files: Files = new Map([
    [APP_FILE, `${JSON.stringify(app, null, 2)}\n`],
    [LAUNCHER, launcher.files[0].content],
  ]);
  if (archive) {
    const bytes = yield* fs.readFile(archive);
    const digest = yield* sha256(bytes);
    if (digest !== app.runtime?.sha256) {
      return yield* new AppError({
        message: "Custom T3 runtime archive failed SHA-256 verification",
      });
    }
    files.set(ARCHIVE, bytes);
  }
  if (app.program) {
    const relayOptions = yield* relayBundle;
    const relay = yield* Bundle.build(...outputTo(root, "relay", relayOptions));
    files.set(RELAY, relay.files[0].content);
  }
  if (icon) {
    const iconBytes = yield* fs.readFile(icon);
    files.set(ICON, iconBytes);
    const clientsRoot = yield* path.fromFileUrl(new URL("../../clients/", import.meta.url));
    const client = path.join(clientsRoot, app.version);
    for (const file of app.runtime ? ["client.json"] : ["client.json", "client.tar.br"]) {
      const data = yield* fs.readFile(path.join(client, file));
      files.set(`${CLIENT_DIR}/${file}`, data);
    }
    // What MIT asks for with every copy, such as an image that is given away.
    const license = yield* fs.readFile(path.join(client, "..", "LICENSE"));
    files.set(`${CLIENT_DIR}/LICENSE`, license);
  }
  return files;
});

/** Every file of the app directory, with the product's code built once. */
export const buildFiles = Effect.fn(function* (root: string, product: Product) {
  const files = yield* baseFiles(root, product);
  if (product.ui) {
    const uiOptions = yield* uiBundle(product.ui);
    const ui = yield* Bundle.build(...outputTo(root, "ui", uiOptions));
    for (const [file, content] of inDirectory(UI_DIR, ui)) files.set(file, content);
  }
  if (product.main) {
    const programOptions = yield* programBundle(product.main);
    const program = yield* Bundle.build(...outputTo(root, "program", programOptions));
    for (const [file, content] of inDirectory(PROGRAM_DIR, program)) files.set(file, content);
  }
  return files;
});

export const writeFiles = Effect.fn(function* (
  directory: string,
  files: Iterable<readonly [string, string | Uint8Array]>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [file, content] of files) {
    const target = path.join(directory, file);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* typeof content === "string"
      ? fs.writeFileString(target, content)
      : fs.writeFile(target, content);
  }
});

/** Only for a fresh build context that won't be visible until the rename. */
export const stageFiles = Effect.fn(function* (directory: string, files: Files) {
  // Keep the sequential writer for paths with possible aliases, including
  // dot segments, alternate separators and Unicode normalization.
  for (const file of files.keys()) {
    if (file.split("/").some((part) => !/^[\w.-]+$/.test(part) || part.endsWith("."))) {
      return yield* writeFiles(directory, files);
    }
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const created = new Set<string>();
  const batch = new Map<string, ReturnType<typeof fs.writeFile>>();
  let textLength = 0;
  const flush = Effect.fnUntraced(function* () {
    // Let every started write settle, then report the first failure in input order.
    const exits = yield* Effect.forEach(batch.values(), (write) => Effect.exit(write), {
      concurrency: batch.size,
    });
    for (const exit of exits) yield* exit;
    batch.clear();
    textLength = 0;
  });

  let parent: string | undefined;
  for (const [file, content] of files) {
    const target = path.join(directory, file);
    const dir = path.dirname(target);
    const key = file.toLowerCase();
    const length = typeof content === "string" ? content.length : 0;
    // Only overlap distinct siblings, even on a case-insensitive filesystem.
    // Limit simultaneous UTF-8 encodings. Larger strings get a batch of their own.
    if (
      batch.size &&
      (batch.size === 12 ||
        dir !== parent ||
        batch.has(key) ||
        textLength + length > 2 * 1024 * 1024)
    ) {
      yield* flush();
    }
    if (!created.has(dir)) {
      yield* fs.makeDirectory(dir, { recursive: true });
      created.add(dir);
    }
    parent = dir;
    textLength += length;
    batch.set(
      key,
      typeof content === "string"
        ? fs.writeFileString(target, content)
        : fs.writeFile(target, content),
    );
  }
  if (batch.size) yield* flush();
});
