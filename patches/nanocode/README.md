# Build the Plana Nanocode SDK

Run `patches/nanocode/build.sh` on Linux with Git, Node 24, npm, Rust 1.97.1,
the wasm32-unknown-unknown target and clang-22. The script creates
`nanocode-ts.tgz` in the current directory. It fetches both official source
revisions, applies the numbered patches in order and checks both Git trees.
A local commit with the upstream timestamp identifies the patched Rust
checkout in the SDK fingerprint. By default the script builds WASM from source.

For a TypeScript change, set `NANOCODE_REUSE_WASM=1` to use the previous
release's generated files. The script checks the archive SHA-256, computes
the WASM fingerprint from the patched sources and checks every generated
file against the manifest. A mismatch fails the build.
The workflow variable is `"0"` until a release has the current WASM inputs.
Set it to `"0"` when changing any WASM input. After a
full build, update the archive URL and digest before enabling reuse again.

## Ownership and removal

The series applies to nanocode-ts `6c7052a` and Nanocode `0ab9e0929`, the Rust revision that
SDK was written against. Nanocode `31ed725` and later number logged events differently, so moving
Rust there breaks every saved cursor and needs its own migration. Patch numbers keep their gaps
after a drop.

The Rust patches add native PDF input and page reads.
Patch 08 makes the WebAssembly `Read` bound images with the code the native
build uses. Upstream caps only the pixel size there, not the file size. The limits
match Claude Code 2.1.341 as measured: a longest side of 2000 pixels and about 500 KB,
keeping the source format when it already fits and JPEG otherwise.
Patch 09 keeps Claude images as references to the session's blob store, as Nanocode
does outside its gate log, and loads only the images a request sends. Without it a
conversation held about 4 MB for each image and outgrew the isolate near 30.
PDF pages are unchanged. Images that need over 40 MiB to decode are refused.
A workspace with `shell` set shrinks images in its Linux sandbox first, where
that limit does not apply.
The workspace keeps the originals for downloads and detail crops.
Longer histories can still grow beyond the tested workload.

Patch 12 sends a request that carries a PDF on a new WebSocket when the ChatGPT
login's socket has already carried one. ChatGPT accepts `input_file` only in the
first request on a connection and rejects a later one with `unsupported_parameter`.
The next text turn stays incremental on the new socket.
It touches only ChatGPT logins. No packed test covers it: `nanocode-sim`
`prompt_cache` does, on Plana-Solutions/nanocode.

The TypeScript patches apply in order. When upgrading, drop the patches covered by the new SDK,
then rebase the remaining patches and run their regression tests.

| TypeScript patches | What the SDK owns |
| --- | --- |
| 02, 04 | Per-type limits and the PDF host operation |
| 05–08 | The shared filesystem, R2, remote commands and Poppler page reads |
| 09 | SQLite session isolation and PostgreSQL GateLog storage |
| 10 | Interrupted tool calls and the boundary between parent and child events |
| 11 | Per-session MCP discovery and recovery of stale event reads |
| 12 | Workspace upload concurrency, prompt paths and shell guidance |
| 13 | Cloudflare warm session tests, stored reports beside a stuck runner, and the simulator's memory reading |
| 16 | Persist a Stop until recovery consumes it |
| 17 | Hand an admitted turn to the session alarm at once, and drop the admitting runner's copy of the session |
| 18 | Bound a recovery slice so it yields before Cloudflare’s 15-minute limit |
| 19 | Give the model each MCP server’s `initialize` instructions after the workspace’s own |
| 20 | Settle a Stop that lands during a tool call instead of retrying it into a crash loop |
| 21 | Expose Nanocode’s `message_threads`, so Claude requests carry only new messages. Off by default |
| 22 | Move a long drive to a fresh runner between model calls from 9 minutes on, and resume at once instead of after 30 s. Its workerd test fails without either half |
| 23 | Let a host describe its own shell, and check files outside the workspace in the sandbox |
| 24 | Save every model reply, and hand a drive over when its memory passes the runtime budget |
| 25 | Add `defaultOrchestration` and `directCodeTools` (`direct_code_tools`) for direct/hybrid native Code Mode |
| 26 | Stop a turn’s background commands with the turn, and tell the sandbox when a session closed without a Stop, so they can outlive a finished turn |
| 27 | Give host cells IDs that no other agent, saved cell or earlier process has used |
| 28 | Interrupt a stopped turn’s children, so opening the session again does not start them |

### Tracked SDK Patch Registry (10, 11, 25, 27, 28)

| Patch | Upstream deficiency | Consumer workaround eliminated | Regression test | Upstream shedding target |
| --- | --- | --- | --- | --- |
| [Rust 10](nanocodex/10-structured-result-blobs.patch) | `Fact::EffectResult.structured_result` & nested Code Mode call records kept raw inline image base64 in SQLite `mws_gate` | Caps on consumer screenshot size (`192 KB` / `1.5 MiB`) to stay under `eventPageDefaultBytes` | [hybrid-and-blobs.ts](tests/hybrid-and-blobs.ts) (`mws_gate < 16 KB`) | `nanocodexyz/nanocode` |
| [Rust 11](nanocodex/11-wasm-direct-code-tools.patch) | WASM `HostCells` returned `CodeOnly`, ignoring `also_direct`, and Claude `runtime.rs` set `code_only(true)` when `HostServices::direct_code_tools()` was empty | Blocking mixed direct + `AI.CodeMode(...)` tools under `Nanocode.CodeModeNative` | [hybrid-and-blobs.ts](tests/hybrid-and-blobs.ts) | `nanocodexyz/nanocode` |
| [TS 25](nanocode-ts/25-default-orchestration-and-hybrid.patch) | `App.create` / `Split.create` hardcoded `'code_mode'` default orchestration and did not forward `direct_code_tools` to `wasm.rs` | ~170 lines of HTTP/RPC `/turns` + `/warm` request-body rewriting in `AgentRunner.ts` | [hybrid-and-blobs.ts](tests/hybrid-and-blobs.ts) | `nanocodexyz/nanocode-ts` |
| [TS 27](nanocode-ts/27-host-cell-ids.patch) | `src/wasm/host_cells.rs` counted cell IDs from 1 in each process, gave a recovered cell its saved ID back, and let `wait` read any agent's cell. After a crash a parent and its resumed child could run each other's code, and `wait` or `terminate` with an old ID could reach another agent's cell | None | [recovery.ts](tests/recovery.ts) | `nanocodexyz/nanocode-ts` |
| [TS 28](nanocode-ts/28-stopped-children.patch) | On a Stop, `abandon_children` in the Rust `turn_inbox.rs` calls `close_all`, which saves working children the way a session shutdown does, to be resumed. `cancel` now interrupts them first | None | [stopped-turn.ts](tests/stopped-turn.ts) | `nanocodexyz/nanocode` |

### Dropped patches

Upstream has these at `6c7052a` / `0ab9e0929`. "Checked by" ran on the tree without the patch.
`nanocode-sim` is upstream's simulator in the Rust repository. `build.sh` does not run it.

| Patch | Upstream | Checked by |
| --- | --- | --- |
| Rust 01 | nanocode #1580 | `nanocode-sim` `prompt_cache`, with and without `--codex-input-files`, and the patch's mutations |
| Rust 02 | nanocode #1581 | `nanocode-sim` `antigravity_durable`, `workspace_host`, `prompt_cache` and the patch's mutations |
| Rust 03 | nanocode #1582 | `nanocode-sim` `prompt_cache` and the patch's `pi_*` mutations |
| Rust 04 | nanocode #1586, then `2956f6aab` | `nanocode-sim` `inbox_stress` and `codex_rejected_retried` |
| Rust 07 | nanocode #1603 | It had no test. Every line it added is upstream. The [replay](replay/README.md) pins older sources and keeps a copy |
| Rust 09, the image cache hunk | nanocode #1609 | The same 2 MiB constant |
| TS 01 | nanocode-ts #333 | [media.ts](tests/media.ts). Patch 12 keeps sorting files by content, not by the field a turn lists them under |
| TS 03 | nanocode-ts `3b9d016` | The three `Cargo.lock` lines are upstream, and the build uses `--locked` |
| TS 14 | nanocode-ts #343 | Its crash-loop test, which is upstream |
| TS 15 | nanocode-ts #338, `7781bc1`, `6c7052a` | Its test, now in patch 13 without the check on how the report is read |

### Results by baseline

Each row names the SDK it was compared with. The current downstream SDK is
`nanocode-sdk-425b9ee3290c`. `da3f9c3057f7` is the one before it.

Measured against `425b9ee3290c`, by running the same test files on both archives:

| Test | `425b9ee3290c` | These pins |
| --- | --- | --- |
| [nested-call-ids.ts](tests/nested-call-ids.ts): each host tool call in a host cell has its own `call_id`, so a journal that refuses a repeated ID still runs all of them | Fails, 0 of 2 | Passes |
| [recovery.ts](tests/recovery.ts): a child spawned by a direct call is lost in a crash during `wait_agent` | The same | The same |
| [recovery.ts](tests/recovery.ts): a child spawned in a host cell resumes once and its parent gets the result | Fails | Passes |
| [recovery.ts](tests/recovery.ts): `wait` or `terminate` with the ID of a cell from before the crash fails with `exec cell N is not running`, and leaves the agent's new cell and a child's cells alone | Fails beside another cell, 4 of 6 | Passes, with patch 27 |
| [saved-sessions.ts](tests/saved-sessions.ts): sessions that `425b9ee3290c` wrote open with their history and resume at each cursor read from a newly opened session | Passes | Passes |
| [saved-sessions.ts](tests/saved-sessions.ts): a rollback, where `425b9ee3290c` opens sessions that these pins wrote | Passes | Not applicable |
| [saved-sessions.ts](tests/saved-sessions.ts): the two cursors of nanocode #1589, below | Fails | Fails |
| [background-shell.ts](tests/background-shell.ts): what a Stop and a closed session do to a command | Passes, 16 of 16 | Passes |
| [stopped-turn.ts](tests/stopped-turn.ts): a Stop ends its turn's commands, cells and children, also after a crash, and no other turn's | Passes | Passes |
| [stopped-turn.ts](tests/stopped-turn.ts): a stopped child stays stopped once the session is opened again | Passes in Code Mode, which never resumed children. Fails with direct calls | Passes, with patch 28 |
| [stopped-turn.ts](tests/stopped-turn.ts): the next turn in the same open session can start a child | Fails | Fails |

Measured only against `da3f9c3057f7`, and not repeated: the package's exports and types as a
consumer sees them.

Two defects are upstream's and are pinned as `todo`, not fixed.

- The runtime that ran a turn numbers its log differently from the one that opens it next, and a
  compaction numbers the log from the start again (nanocode #1589). A cursor saved in either case
  can skip events. Nanocode `31ed725` fixes them.
- After a Stop, `spawn_agent` fails with `subagent scope is closing and cannot spawn children` until
  the session is opened again.

Alchemy binds Workers and buckets, scopes access to each session, manages
sandbox lifetimes and supplies the durable journal. The application owns
the MCP gateway, approvals and credentials. It can pass the private gateway
to `Agent` as `mcpResolver`.

The build runs the warm session and recovery tests on the patched SDK source, then the split
Worker tests in workerd, and tests the unpacked archive with Node. Set `DATABASE_URL` to a disposable PostgreSQL
database to include the four gate storage tests. CI supplies PostgreSQL 17.

## Update the preview

1. Start a new `build/nanocode-sdk-*` branch from `preview/nanocode`.
2. Update the two upstream pins in [build.sh](build.sh). Remove patches
   included in those revisions. Keep the Plana Codex switch separate.
3. Review the patched trees before updating the expected tree IDs.
   Check the Rust version in the SDK against the workflow.
4. Push the changes to Plana. Download the `nanocode-sdk` artifact from
   [Actions](../../.github/workflows/nanocode-sdk.yml). Verify its SHA-256
   against the build log. Compare its unpacked files with the previous
   release and test the provider with the candidate.
5. Publish the verified archive on Plana-Solutions/alchemy under a new
   `nanocode-sdk-<commit>` tag. Use `--latest=false`. Never replace an asset.
6. Update the provider dependency, the file list check in `scripts/pack.ts`,
   the Python asset directory and the lockfile. Test the packed provider in
   a fresh project before pushing to `preview/nanocode`. Repeat the check
   with the published preview.

## Replay and recovery patches

- [TypeScript 17](nanocode-ts/17-alarm-admission.patch) lets a trusted caller set `x-nanocode-drive: alarm` on a JSON turn. After durable admission, the session alarm runs the first step. This avoids interrupting a nested tool when the initial background request reaches its 24-second cap. The admitting runner evicts its copy before the handoff, as upstream's own handoffs do. Otherwise `/events` on that runner keeps returning the log from before the turn ran. The default path is unchanged.
- [TypeScript 18](nanocode-ts/18-runner-deadline.patch) passes the recovery deadline into the split Worker. The default 14 minutes leaves one minute of the Cloudflare alarm budget for cancellation, eviction and handoff. A tool interrupted mid-call can still return an unknown outcome.

At each repin, drop the hunks covered by upstream. Run the
[synthetic replay](replay/README.md), the SDK crash-loop simulator and
the provider consumer checks. Verify the hosted client with an attached
subscriber, reconnect, eviction, Stop and a new turn before deployment to users.
