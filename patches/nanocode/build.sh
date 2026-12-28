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
  0ab9e0929ae710ddd7cbffcd43801d2ecb319955 8ac4c1ec4502393bdb5fc0f986ad29e2587ef6d7
prepare nanocode-ts nanocode-ts \
  6c7052afcde6b83c63ca5120838db9a599571964 f6ff016000d08f0a75bc16e71633ae0045cb9c92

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
  # TODO: put the release commit in this URL once the archive with the digest below is published.
  # Rebuilding gives different WASM bytes, so publish that archive or replace the digest.
  curl -fsSL --retry 3 -o ../seed.tgz \
    https://github.com/Plana-Solutions/alchemy/releases/download/nanocode-sdk-TODO/nanocode-ts-TODO.tgz
  echo '3fe14a8405ce22d422d57457a8fc3ee437f7dd8924038f553cfe9c6caa5733b1  ../seed.tgz' | sha256sum -c -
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
# Patches 16, 18 and 22, in workerd.
node --test --test-name-pattern 'in their own script' test/cloudflare-objects.test.ts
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
