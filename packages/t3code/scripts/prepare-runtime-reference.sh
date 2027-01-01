#!/usr/bin/env bash
# Assemble a new snapshot without changing the existing reference or either checkout.
set -euo pipefail
sdk=${1:?pass the tested SDK tgz}
manifest=${2:?pass the runtime manifest}
out=${3:?pass a new output directory}
mkdir "$out"
git archive dc487ca439d077f6043b3573286e0bdc16c44d3b LICENSE stock product | tar -xf - -C "$out"
cp "$sdk" "$out/sdk.tgz"
cp "$manifest" "$out/runtime.json"
node --input-type=module - "$out" "$manifest" <<'JS'
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, createReadStream } from "node:fs";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import { readRuntime } from "./packages/t3code/src/Runtime.ts";
const [out, manifest] = process.argv.slice(2);
const runtime = await Effect.runPromise(
  readRuntime(manifest).pipe(Effect.provide(NodeServices.layer)),
);
const hash = createHash("sha256");
for await (const chunk of createReadStream(runtime.archive)) hash.update(chunk);
if (hash.digest("hex") !== runtime.sha256) throw Error("Unexpected runtime digest");
const sdk = readFileSync(join(out,"sdk.tgz"));
for (const name of ["stock","product"]) {
  const file = join(out,name,"package-lock.json");
  const lock = JSON.parse(readFileSync(file,"utf8"));
  const entry = lock.packages["node_modules/@alchemy.run/t3code"];
  if (entry.resolved !== "file:../sdk.tgz") throw Error("Expected a sibling SDK");
  entry.integrity = "sha512-"+createHash("sha512").update(sdk).digest("base64");
  writeFileSync(file, JSON.stringify(lock,null,2)+"\n");
}
const file = join(out,"product/src/Foreman.ts");
const source = readFileSync(file,"utf8");
const anchor = "    brand:";
if (source.split(anchor).length !== 2) throw Error("Unexpected Foreman source");
writeFileSync(
  file,
  'import * as NodeServices from "@effect/platform-node/NodeServices";\n' +
    source.replace(
      anchor,
      '    runtime: await Effect.runPromise(T3Code.readRuntime("../runtime.json").pipe(Effect.provide(NodeServices.layer))),\n' +
        anchor,
    ),
);
JS
tar -xOf "$sdk" package/NOTICE > "$out/NOTICE"
tar -xOf "$sdk" package/THIRD_PARTY_LICENSES.md > "$out/THIRD_PARTY_LICENSES.md"
cp packages/t3code/scripts/runtime-reference.md "$out/README.md"
cp packages/t3code/clients/LICENSE "$out/T3-LICENSE"
cp -r packages/t3code/evidence/0.1.17-runtime "$out/evidence"
git rev-parse HEAD > "$out/source.commit"
sed -i "s|../../CONTRIBUTING.md|https://github.com/Plana-Solutions/alchemy/blob/$(git rev-parse HEAD)/packages/t3code/CONTRIBUTING.md|g" "$out/evidence/README.md"
(cd "$out" && find . -type f ! -name SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS)
