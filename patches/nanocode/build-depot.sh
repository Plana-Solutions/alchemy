#!/usr/bin/env bash
set -euo pipefail
dir=$(cd "$(dirname "$0")" && pwd)
out="${1:-/tmp/nanocode-sdk-out}"
project="${DEPOT_PROJECT_ID:-5884x6f4tn}"
depot_bin="${DEPOT_BIN:-depot}"

mkdir -p "$out"
"$depot_bin" build \
  --project "$project" \
  --platform linux/amd64 \
  --target export \
  --build-arg "NANOCODE_REUSE_WASM=${NANOCODE_REUSE_WASM:-0}" \
  --output "type=local,dest=$out" \
  -f "$dir/Dockerfile" \
  "$dir"

cat "$out/nanocode-ts.tgz.sha256"
ls -lh "$out/nanocode-ts.tgz"
