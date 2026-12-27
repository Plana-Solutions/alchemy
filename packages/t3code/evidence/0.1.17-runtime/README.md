# Linux x64 custom runtime probe

The [reproduction steps](../../CONTRIBUTING.md#source-built-runtime-checks) use a clean T3 v0.1.17 source checkout. The SDK built the executable and web client. The official archive supplied the native dependencies, monitor and license notices. The [manifest](manifest.json) identifies the tested bytes. It describes a probe build, separate from the published reference.

| Check | Observation |
| --- | --- |
| Unmodified server source with the release version stamped | The executable printed `t3 v0.1.17`. |
| SDK typecheck and source tests | `pnpm exec tsrs -b packages/t3code` passed. All 55 tests passed, including digest rejection, provider and workspace patches. |
| Upstream ACP Registry adapter contract | 9 tests passed against T3's attached test runtime. |
| Custom archive | Upstream verified bundled libatomic, version, service launcher and an HTTP response. |
| Independent npm consumers | Two fresh projects installed the packed SDK (SHA-256 `0458df0354fe2ebd4b24eb226ef326bceab4ce22fb54c107682f95564be10e4b`), Alchemy 2.0.0-beta.88 and T3 0.1.17. Both typechecked and launched with `alchemy dev`. Stock served T3 Code. Foreman served its branded page, rejected an unauthenticated API request with 401 and logged the custom extension startup. |
| Chromium | The browser disconnected during a reply, caught up on reconnect, sent another message and showed three replies total. |
| Desktop | The official 0.1.17 Linux x64 AppImage loaded Foreman, saved preferences, chatted, picked up a board edit and retained the board through a desktop restart. Restoring the bundled frontend retained the chat. |
| Server extension | The branded page loaded. The extension logged one start and one graceful shutdown. |
| Remote workspace | Five concurrent opens acquired one Docker container. Each client read projects using an authenticated connection. The last release stopped and removed the container. |
| Provider and isolation | The build excluded the Codex and Claude drivers, registered a local ACP echo fixture and selected isolated worktrees from main. The fixture returned a random marker. Git listed two worktrees including the project root. |
| Wake and persistence | Five more opens shared a replacement container attached to the same volume. The project and exactly one assistant reply containing the marker were present. |

The Chromium and desktop tests set the local fixture path in the disposable user profile. The Docker test uses the compiled provider defaults. The probe executes the deterministic agent in `packages/integration-tests/test/T3Code/fixtures/agent.mjs`. Its command path is supplied by the test image. This run covers completed-turn persistence. It does not establish model inference, mid-turn recovery, native steering, Cloudflare deployment or bit-identical rebuilds.

The first archive loaded the builder's libatomic. The build now sets the same RUNPATH as upstream. The first container could not read dependencies packaged under umask 077. The archive and Docker preparation now ensure read and traversal permission. The first chat launch failed because provider registration and project authorization read different defaults. The SDK now updates the shared defaults used to authorize unconfigured instances.

## Nanocode process

[Reproduce the Nanocode check](../../CONTRIBUTING.md#nanocode-process-check) with the Alchemy AI and Nanocode packages at `9d703bf589894222c2b65bdf12a1d89eed381c6c`. They pin nanocode-ts build `6c7052a`. The test adds a local ACP instance to the disposable profile and disables Echo. No Nanocode dependency is bundled in the runtime archive.

Chromium sent two distinct messages through Foreman on the source-built server. T3 ran the Bun ACP fixture with Nanocode HarnessLive, WASM, SQLite and the deterministic Notes model. Each turn reopened the harness and replayed its request before sending the answer back. Both replays preserved the reply and transcript length with one model invocation per original request. The browser saw one matching assistant message per turn.

The first test sent a bare marker. The model's word-boundary matcher on serialized prompts returned its fallback response. Including the marker inside a sentence made the test exercise the expected match. That first run also showed a worktree branch naming warning. The fixture does not produce structured branch names. Automatic naming remains unverified. These results cover a test process, with no live model inference or interrupted tool execution.
