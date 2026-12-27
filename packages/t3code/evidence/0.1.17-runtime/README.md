# Linux x64 custom runtime probe

The [reproduction steps](../../CONTRIBUTING.md#source-built-runtime-checks) use a clean T3 v0.1.17 source checkout. The SDK built the executable and web client. The official archive supplied the native dependencies, monitor and license notices. The [manifest](manifest.json) identifies the tested bytes. It describes a probe build, separate from the published reference.

| Check | Observation |
| --- | --- |
| Unmodified server source with the release version stamped | The executable printed `t3 v0.1.17`. |
| SDK typecheck and source tests | `pnpm exec tsrs -b packages/t3code` passed. All 55 tests passed, including digest rejection, provider and workspace patches. |
| Upstream ACP Registry adapter contract | 9 tests passed against T3's attached test runtime. |
| Custom archive | Upstream verified bundled libatomic, version, service launcher and an HTTP response. |
| Server extension | The branded page loaded. The extension logged one start and one graceful shutdown. |
| Remote workspace | Five concurrent opens acquired one Docker container. Each client read projects using an authenticated connection. The last release stopped and removed the container. |
| Provider and isolation | The build excluded the Codex and Claude drivers, registered a local ACP echo fixture and selected isolated worktrees from main. The fixture returned a random marker. Git listed two worktrees including the project root. |
| Wake and persistence | Five more opens shared a replacement container attached to the same volume. The project and exactly one assistant reply containing the marker were present. |

The probe executes the deterministic agent in `packages/integration-tests/test/T3Code/fixtures/agent.mjs`. Its command path is supplied by the test image. This run covers completed-turn persistence. It does not establish model inference, mid-turn recovery, native steering, Cloudflare deployment or bit-identical rebuilds.

The first archive loaded the builder's libatomic. The build now sets the same RUNPATH as upstream. The first container could not read dependencies packaged under umask 077. The archive and Docker preparation now ensure read and traversal permission. The first chat launch failed because provider registration and project authorization read different defaults. The SDK now updates the shared defaults used to authorize unconfigured instances.
