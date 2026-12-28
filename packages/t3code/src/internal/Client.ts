/** Turns a T3 Code release and a product's brand into the web client T3 serves. */

import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { UI_PATH, UI_ENTRY } from "./AppDirectory.ts";
import { APP_GLOBAL, PROTOCOL, type AppConfig } from "./Protocol.ts";
import { publishedTheme, themeScript, type Theme } from "./Theme.ts";

export class BrandError extends Data.TaggedError("T3Code.BrandError")<{
  readonly message: string;
}> {}

/** Every icon T3's pages and web manifest point at. */
const ICONS = [
  "apple-touch-icon.png",
  "favicon-16x16.png",
  "favicon-32x32.png",
  "favicon.ico",
  "icon-192x192.png",
  "icon-512x512.png",
];

const TEXT = /\.(?:m?js|css|html|webmanifest)$/;

/**
 * T3's strings sit in template literals, quoted strings and JSON in the built
 * files, so a name may only hold characters that mean nothing in any of them.
 */
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} .,&+!()_-]{0,38}[\p{L}\p{N}.+!)]$|^[\p{L}\p{N}]$/u;

export const validateName = (name: string) =>
  NAME.test(name)
    ? Effect.void
    : Effect.fail(
        new BrandError({
          message: `brand.name "${name}" must be 1 to 40 letters, digits, spaces or . , & + ! ( ) _ -`,
        }),
      );

/** The width and height in a PNG's header, or a failure when it isn't a square PNG. */
export const readIconSize = (icon: Uint8Array) =>
  Effect.suspend(() => {
    const view = new DataView(icon.buffer, icon.byteOffset, icon.byteLength);
    const isPng = icon.byteLength > 24 && view.getUint32(0) === 0x89504e47;
    if (!isPng) return Effect.fail(new BrandError({ message: "brand.icon must be a PNG file" }));
    const [width, height] = [view.getUint32(16), view.getUint32(20)];
    return width === height
      ? Effect.succeed(width)
      : Effect.fail(
          new BrandError({ message: `brand.icon must be square, not ${width}x${height}` }),
        );
  });

export const notice = (name: string): string =>
  `${name} is an unofficial product built on the T3 Code source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.`;

const escapeHtml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

/** Puts the product's name where T3 Code's is, except in `officialTexts`. */
const renamer = (name: string, officialTexts: ReadonlyArray<string> = []) => {
  const brand = /T3[ -]Code/g;
  const replace = (match: string) => {
    if (match === "T3 Code") return name;
    // German compounds hyphenate the name.
    return match === "T3-Code" ? name.replaceAll(" ", "-") : match;
  };
  if (officialTexts.length === 0) return (text: string) => text.replace(brand, replace);

  const escaped = officialTexts.map((text) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
  const pattern = new RegExp([...escaped, brand.source].join("|"), "g");

  // Skip to the earliest possible start of an official text around each brand.
  // A brandless alternative could consume part of a brand, so keep the full scan then.
  let prefix = 0;
  for (const text of officialTexts) {
    const index = text.search(brand);
    if (index < 0) return (text: string) => text.replace(pattern, replace);
    prefix = Math.max(prefix, index);
  }
  return (text: string) => {
    const parts: Array<string> = [];
    let end = 0;
    for (let i = text.indexOf("T3"); i !== -1; i = text.indexOf("T3", i + 2)) {
      // An earlier official text can cover several brands.
      if (i < end || (!text.startsWith("T3 Code", i) && !text.startsWith("T3-Code", i))) continue;
      pattern.lastIndex = Math.max(end, i - prefix);
      const match = pattern.exec(text)!;
      parts.push(text.slice(end, match.index), replace(match[0]));
      end = pattern.lastIndex;
    }
    if (end === 0) return text;
    parts.push(text.slice(end));
    return parts.join("");
  };
};

const indexHtml = (html: string, name: string, ui: boolean, theme: Theme | undefined) => {
  const config: AppConfig = {
    protocol: PROTOCOL,
    name,
    icon: "/icon-192x192.png",
    notice: notice(name),
    ui: ui ? `${UI_PATH}/${UI_ENTRY}` : null,
    theme: theme ? publishedTheme(theme) : null,
  };
  const scripts = [
    `globalThis.${APP_GLOBAL}=${JSON.stringify(config).replaceAll("<", "\\u003c")}`,
    ...(theme ? [themeScript] : []),
  ].map((script) => `\n    <script>${script}</script>`);
  // Fetch the UI while T3 loads React. Its import still waits for the bridge.
  if (config.ui) scripts.push(`\n    <link rel="modulepreload" href="${config.ui}">`);
  return renamer(escapeHtml(name))(html)
    .replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtml(name)}</title>`)
    .replace(/<head[^>]*>/, (head) => head + scripts.join(""));
};

const webManifest = (text: string, name: string, size: number) =>
  JSON.stringify({
    ...(JSON.parse(text) as Record<string, unknown>),
    name,
    short_name: name,
    icons: [{ src: "/icon-512x512.png", sizes: `${size}x${size}`, type: "image/png" }],
  });

const ASSETS = "assets/";

/** Points every mention of one of `files` in the assets directory at `directory`. */
const mover = (files: Iterable<string>, directory: string) => {
  const names = new Set(
    Array.from(files)
      .filter((file) => file.startsWith(ASSETS))
      .map((file) => file.split("/")[1]!),
  );
  return (text: string) =>
    text.replace(/\bassets\/([\w.~+@-]+)/g, (match, name: string) =>
      names.has(name) ? `${directory}${name}` : match,
    );
};

const listFiles = Effect.fn(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(root, { recursive: true });
  // Keep the recursive listing's order for the manifest. A typed listing lets
  // us recognize regular files in bulk, but doesn't follow symbolic links.
  const files = new Set<string>();
  yield* Effect.forEach(
    new Set(entries.map(path.dirname)),
    Effect.fnUntraced(function* (directory) {
      const children = yield* fs.readDirectoryEntries(path.join(root, directory)).pipe(
        // If the extra listing fails, use the original stat checks.
        Effect.orElseSucceed(() => []),
      );
      for (const { name, type } of children) {
        if (type === "File") files.add(path.join(directory, name));
      }
    }),
    { concurrency: 32, discard: true },
  );
  yield* Effect.forEach(
    entries.filter((entry) => !files.has(entry)),
    Effect.fnUntraced(function* (entry) {
      if ((yield* fs.stat(path.join(root, entry))).type === "File") files.add(entry);
    }),
    { concurrency: 32, discard: true },
  );
  return entries.filter((entry) => files.has(entry)).map((file) => file.replaceAll("\\", "/"));
});

/**
 * Writes the product's client to `out`: the official client, with the files
 * from `patched` in place of theirs, and the product's name and icon in place
 * of T3 Code's.
 *
 * Its assets get a directory named after `key`. T3 tells browsers to keep an
 * asset for a year, so one that has seen the official client, or this product
 * before a change, must not find another file at an address it knows.
 */
export const assembleClient = Effect.fn(function* (options: {
  readonly official: string;
  readonly patched: string;
  readonly out: string;
  /** Different for every client with other content. */
  readonly key: string;
  readonly name: string;
  readonly icon: Uint8Array;
  readonly ui: boolean;
  readonly theme: Theme | undefined;
  /** T3's sentences about itself, which keep its name. */
  readonly officialTexts: ReadonlyArray<string>;
}) {
  const { official, patched, out, key, name, icon, ui, theme, officialTexts } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* validateName(name);
  const size = yield* readIconSize(icon);
  const rename = renamer(name, officialTexts);
  yield* fs.remove(out, { recursive: true, force: true });
  yield* fs.makeDirectory(path.join(out, ".vite"), { recursive: true });

  const sources = new Map<string, string>();
  for (const root of [official, patched]) {
    for (const file of yield* listFiles(root)) {
      // The app-association files name T3's own mobile apps.
      if (/^(?:\.vite|\.well-known)\//.test(file)) continue;
      sources.set(file, path.join(root, file));
    }
  }

  const assets = `${ASSETS}${key}/`;
  const move = mover(sources.keys(), assets);
  const kept: Array<string> = [];
  const directories = new Set<string>();
  const targets = Array.from(sources, ([file, source]) => {
    const moved = file.startsWith(ASSETS) ? assets + file.slice(ASSETS.length) : file;
    if (moved !== file) kept.push(moved);
    const target = path.join(out, moved);
    directories.add(path.dirname(target));
    return { file, source, target };
  });
  yield* Effect.forEach(
    directories,
    (directory) => fs.makeDirectory(directory, { recursive: true }),
    { concurrency: 32, discard: true },
  );
  yield* Effect.forEach(
    targets,
    Effect.fnUntraced(function* ({ file, source, target }) {
      if (ICONS.includes(file)) return yield* fs.writeFile(target, icon);
      if (TEXT.test(file)) {
        const text = yield* fs.readFileString(source);
        const renamed =
          file === "index.html"
            ? indexHtml(text, name, ui, theme)
            : file === "manifest.webmanifest"
              ? webManifest(text, name, size)
              : rename(text);
        const next = move(renamed);
        if (next !== text) return yield* fs.writeFileString(target, next);
      }
      yield* fs.link(source, target).pipe(
        // Hard links can't cross file systems.
        Effect.catchTag("PlatformError", () => fs.copyFile(source, target)),
      );
    }),
    { concurrency: 32, discard: true },
  );

  yield* fs.writeFileString(
    path.join(out, ".vite", "manifest.json"),
    // T3 reads this for the assets that browsers may keep.
    JSON.stringify({ client: { file: "index.html", assets: kept } }),
  );
});
