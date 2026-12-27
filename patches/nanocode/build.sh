#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C
patches=$(cd "$(dirname "$0")" && pwd)
out=$(realpath -m "${1:-nanocode-ts.tgz}")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

prepare() (
  local repo=$1 upstream=$2 base=$3 expected=$4
  git init -q "$work/$repo"
  cd "$work/$repo"
  git fetch -q --depth=1 "https://github.com/nanocodexyz/$upstream.git" "$base"
  git checkout -q --detach "$base"
  for patch in "$patches/$repo/"*.patch; do
    git apply --index --whitespace=nowarn "$patch"
  done
  tree=$(git write-tree)
  echo "$repo $base -> $tree"
  if [[ "$tree" != "$expected" ]]; then
    echo "Expected patched tree $expected for $repo" >&2
    exit 1
  fi
)

prepare nanocodex nanocode \
  5bfbc0e87ba0d6c3ff497194c800f8f28afd32bd 233ecaa8fb5ac2b9aa5589b1872f1d368f3b2bdd
prepare nanocode-ts nanocode-ts \
  405c3b6aeb13fb8c1dd52e491658afc4cf56a8ad 87f5edf6344eb108de8c2e9dec339d771fb20d15

cd "$work/nanocodex"
date=$(git show -s --format=%cI HEAD)
GIT_AUTHOR_DATE="$date" GIT_COMMITTER_DATE="$date" \
  git -c user.name=Plana -c user.email=build@plana.invalid commit -q --no-gpg-sign -m 'Apply Nanocode source patches'
cd "$work/nanocode-ts"
printf '{\n  "revision": "%s"\n}\n' "$(git -C ../nanocodex rev-parse HEAD)" > sdk-revision.json
cat sdk-revision.json
node scripts/wasm.mjs

npm ci --ignore-scripts --no-audit --no-fund
if [[ ${NANOCODE_REUSE_WASM:-0} == 1 ]]; then
  curl -fsSL --retry 3 -o ../seed.tgz \
    https://github.com/Plana-Solutions/alchemy/releases/download/nanocode-sdk-7dd66a935e74/nanocode-ts-7dd66a935e74.tgz
  echo 'd4878e64456ff3c1b3b5600df7ffd7247480eb85ff62c4c046dec3da2825b577  ../seed.tgz' | sha256sum -c -
  mkdir ../seed
  tar xzf ../seed.tgz -C ../seed --strip-components=1 package/dist
  node --input-type=module <<'JS'
import { copyFileSync, mkdirSync } from 'node:fs';
import { current, fingerprint, manifestName, outputs } from './scripts/wasm.mjs';
if (!current('../seed/dist', fingerprint())) throw Error('WASM inputs changed. Run a full build.');
mkdirSync('dist', { recursive: true });
for (const name of [...outputs, manifestName]) copyFileSync('../seed/dist/' + name, 'dist/' + name);
JS
else
  NANOCODE_BUILD_STD=0 NANOCODE_CC="${NANOCODE_CC:-clang-22}" node scripts/build.mjs
fi
npm run build:ts
npm run check:types
node --test test/cloudflare-{mcp-warm,crash-loop-and-deadlocks}.test.ts
archive=$(npm pack --silent --ignore-scripts --pack-destination "$work")
mkdir "$work/packed"
tar xzf "$work/$archive" --strip-components=1 -C "$work/packed"
node --input-type=module <<'JS'
import { current, fingerprint } from "./scripts/wasm.mjs";
if (!current("../packed/dist", fingerprint())) throw Error("Packed WASM failed verification");
JS
if [[ ${NANOCODE_SKIP_PACKED_TESTS:-0} != 1 ]]; then
  cp -r "$patches/tests" "$work/packed/"
  ln -s "$PWD/node_modules" "$work/node_modules"
  node --test "$work/packed/tests/"*.ts
fi
cp "$work/$archive" "$out"
sha256sum "$out"
