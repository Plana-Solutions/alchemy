import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { HYDRATION_FILE, OVERLAY_FILE } from "../src/internal/ProviderPatches.ts";
import {
  releases,
  RUNTIME_TARGET,
  RUNTIME_VERSION,
  versions,
  type Version,
} from "../src/internal/Releases.ts";
import { serverPatchesFor } from "../src/internal/WorkspacePatches.ts";
import { isolated, shared } from "../src/Workspace.ts";
import { officialMessages, patches, type Patch } from "./patches.ts";

/** One edit as a diff: the anchor is context, unless the edit replaces it. */
const diff = ({ find, replace }: Patch["edits"][number]) => {
  const at = replace.indexOf(find);
  const lines = (mark: string, text: string) =>
    text
      .replace(/^\n|\n$/g, "")
      .split("\n")
      .map((line) => `${mark}${line}`);
  if (at === -1) return [...lines("-", find), ...lines("+", replace)];
  const [added, rest] = [replace.slice(0, at), replace.slice(at + find.length)];
  return [
    ...(added ? lines("+", added) : []),
    ...lines(" ", find),
    ...(rest ? lines("+", rest) : []),
  ];
};

const purposes: Record<string, string> = {
  "alchemy/about.tsx": "The notice in Settings that the product is unofficial.",
  "alchemy/brand.tsx": "The product's icon and name where T3 Code draws its wordmark.",
  "alchemy/chat.tsx": "The product's part of a chat's title bar, and its tabs beside the chat.",
  "alchemy/commands.tsx": "The product's commands, as rows of T3 Code's command palette.",
  "alchemy/components.tsx": "T3 Code's own controls, handed to the product's UI.",
  "alchemy/host.tsx": "Projects, chats, connection and actions, handed to the product's UI.",
  "alchemy/icons.tsx": "The product's own icons, whose errors stay theirs.",
  "alchemy/program.ts":
    "Finds the product's server among the desktop app's connections, and T3 Code's credentials for it.",
  "alchemy/react.ts": "T3 Code's React, so the product's bundle doesn't bring a second one.",
  "alchemy/runtime.ts": "Loads the product's UI and answers T3 Code's questions about it.",
  "alchemy/slots.tsx": "Draws the product's components and contains their errors.",
  "alchemy/theme.ts": "Keeps the product's colors in the desktop app.",
  "routes/_chat.settings.x.$.tsx": "The product's settings pages, at `/settings/x/<id>`.",
  "routes/_chat.x.$.tsx": "The product's pages, at `/x/<id>`.",
};

const filesIn = (directory: string) =>
  fs
    .readdirSync(directory, { recursive: true, encoding: "utf8" })
    .filter((file) => fs.statSync(path.join(directory, file)).isFile())
    .sort();

/** Identifies everything of ours that goes into a client, so a committed one can be seen to be stale. */
export const clientInputs = (root: string, version: Version): string => {
  const overlay = path.join(root, "upstream", "overlay");
  const hash = crypto.createHash("sha256");
  hash.update(
    JSON.stringify([releases[version].commit, officialMessages, patches.map(({ edits }) => edits)]),
  );
  for (const file of filesIn(overlay))
    hash.update(file).update(fs.readFileSync(path.join(overlay, file)));
  hash.update(fs.readFileSync(path.join(root, "src", "internal", "Protocol.ts")));
  hash.update(fs.readFileSync(path.join(root, "scripts", "build-client.ts")));
  hash.update(fs.readFileSync(path.join(root, "src", "internal", "PatchClient.ts")));
  return hash.digest("hex");
};

/** The committed clients that were built from other inputs than today's. */
export const staleClients = (root: string) =>
  versions.filter((version) => {
    const file = path.join(root, "clients", version, "client.json");
    return JSON.parse(fs.readFileSync(file, "utf8")).inputs !== clientInputs(root, version);
  });

/** The files of the committed clients that aren't what `client.json` says. */
export const damagedClients = (root: string) =>
  versions.flatMap((version) => {
    const client = path.join(root, "clients", version);
    const { files } = JSON.parse(fs.readFileSync(path.join(client, "client.json"), "utf8")) as {
      files: Record<string, string>;
    };
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "t3code-client-"));
    try {
      const archive = fs.readFileSync(path.join(client, "client.tar.br"));
      execFileSync("tar", ["-xf", "-", "-C", work], { input: zlib.brotliDecompressSync(archive) });
      const digest = (file: string) =>
        crypto
          .createHash("sha256")
          .update(fs.readFileSync(path.join(work, file)))
          .digest("hex");
      return [...new Set([...Object.keys(files), ...filesIn(work)])]
        .filter((file) => !fs.existsSync(path.join(work, file)) || digest(file) !== files[file])
        .map((file) => `clients/${version}/client.tar.br: ${file} is not what client.json says`);
    } finally {
      fs.rmSync(work, { recursive: true });
    }
  });

/** The text of `PATCHES.md`. */
export const patchRecord = (root: string): string => {
  const overlay = path.join(root, "upstream", "overlay", "src");
  const added = filesIn(overlay);
  const built = versions.map((version) => {
    const file = path.join(root, "clients", version, "client.json");
    const { files } = JSON.parse(fs.readFileSync(file, "utf8")) as { files: object };
    return `| ${version} | [\`${releases[version].commit.slice(0, 10)}\`](https://github.com/pingdotgg/t3code/tree/${releases[version].commit}) | ${Object.keys(files).length} |`;
  });
  return `${[
    "<!-- Written by scripts/patch-record.ts. Edit src/internal/ClientPatches.ts or upstream/record.ts instead. -->",
    "",
    "# Changes to T3 Code",
    "",
    "Every change this package makes to T3 Code's source.",
    "",
    "- **Official server (default):** The server is the official release. An app without a `brand` runs the official web client too; a branded app applies the web client edits and overlay under `apps/web/src` below.",
    `- **Custom runtime (\`buildRuntime\`, ${RUNTIME_VERSION} ${RUNTIME_TARGET}):** Applies the web client changes plus optional server, driver, provider, and workspace patches listed under [Custom runtime edits](#custom-runtime-edits).`,
    "",
    "| T3 Code | Built from | Files in the package |",
    "| --- | --- | --- |",
    ...built,
    "",
    "Most of those files hold the official code. Our edits move shared modules to other chunks, which changes the minified names a file imports and nothing else. One is T3 Code's `third-party-licenses.json`, unchanged: the licences of the code in the others.",
    "",
    `A product's name replaces "T3 Code" in the client's text when the app starts. ${officialMessages.length} messages keep it, because they are about T3 Code itself: the usage data it collects, its phone and desktop apps, and its team. T3 Code's icon stays where the settings show its GitHub app.`,
    "",
    "## Web client edits",
    "",
    ...patches.flatMap(({ id, why, edits }) => [
      `### ${id}`,
      "",
      why,
      "",
      ...edits.flatMap((edit, index) => [
        ...(edits[index - 1]?.file === edit.file ? [] : [`\`${edit.file}\``, ""]),
        "```diff",
        ...diff(edit),
        "```",
        "",
      ]),
    ]),
    "## Web client files we add",
    "",
    "| File | What it is for |",
    "| --- | --- |",
    ...added.map((file) => {
      if (!purposes[file]) throw new Error(`Say what ${file} is for in upstream/record.ts`);
      return `| \`${file}\` | ${purposes[file]} |`;
    }),
    "| `alchemy/protocol.ts` | A copy of `src/internal/Protocol.ts`, the contract between T3 Code's page and the product's UI. |",
    "",
    "## Custom runtime edits",
    "",
    "Applied only when building a custom server with `buildRuntime` (shared with `scripts/check-upstream.ts` via `src/internal/ApplyPatches.ts`).",
    "",
    "### exclude-drivers (`src/internal/BuiltIns.ts`)",
    "",
    "Filter excluded built-in drivers out of the server, usage, client, and persisted-hydration registries and update default enabled instances without deleting saved settings. Remove when T3 Code supports disabling built-in drivers via server configuration.",
    "",
    "- `packages/contracts/src/settings.ts`",
    "- `apps/server/src/provider/builtInDrivers.ts`",
    "- `packages/client-runtime/src/providerClients.ts`",
    "- `apps/server/src/provider/ProviderInstanceRegistryHydration.ts`",
    "",
    "### acp-providers (`src/internal/ProviderPatches.ts`)",
    "",
    "Seed named ACP registry/local provider instances on startup while letting persisted user overrides win. Remove when T3 Code supports declaring pre-seeded ACP provider instances via server configuration.",
    "",
    `- \`${HYDRATION_FILE}\` (edited)`,
    `- \`${OVERLAY_FILE}\` (added)`,
    "",
    ...[isolated("<baseRef>"), shared("<path>")].flatMap((policy) =>
      serverPatchesFor(policy).flatMap(({ id, why, edits }) => [
        `### ${id} (\`src/internal/WorkspacePatches.ts\`)`,
        "",
        why,
        "",
        ...edits.map((edit) => `- \`apps/server/src/${edit.file}\``),
        "",
      ]),
    ),
    "### server-extension (`src/internal/ApplyPatches.ts`)",
    "",
    "Bundle a product `ServerExtension` module and acquire/release its lifecycle hook inside T3's server Effect scope after acquiring home. Remove when T3 Code supports external server startup/shutdown hooks natively.",
    "",
    "- `apps/server/src/server.ts` (edited)",
    "- `apps/server/src/alchemy-extension.mjs` (added)",
  ].join("\n")}\n`;
};
