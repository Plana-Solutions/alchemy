# Linux x64 custom runtime probe

The [reproduction steps](https://github.com/Plana-Solutions/alchemy/blob/6f42a7e4d33e0b7b75d6838a20c0102f0f11f1b7/packages/t3code/CONTRIBUTING.md#source-built-runtime-checks) use a clean T3 v0.1.17 source checkout. The SDK built the executable and web client. The official archive supplied the native dependencies, monitor and license notices. The [manifest](manifest.json) identifies the tested bytes. This is the probe used for reference B. The original reference A remains unchanged.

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

[Reproduce the Nanocode check](https://github.com/Plana-Solutions/alchemy/blob/6f42a7e4d33e0b7b75d6838a20c0102f0f11f1b7/packages/t3code/CONTRIBUTING.md#nanocode-process-check) with the Alchemy AI and Nanocode packages at `9d703bf589894222c2b65bdf12a1d89eed381c6c`. They pin nanocode-ts build `6c7052a`. The test adds a local ACP instance to the disposable profile and disables Echo. No Nanocode dependency is bundled in the runtime archive.

Chromium sent two distinct messages through Foreman on the source-built server. T3 ran the Bun ACP fixture with Nanocode HarnessLive, WASM, SQLite and the deterministic Notes model. Each turn reopened the harness and replayed its request before sending the answer back. Both replays preserved the reply and transcript length with one model invocation per original request. The browser saw one matching assistant message per turn.

The first test sent a bare marker. The model's word-boundary matcher on serialized prompts returned its fallback response. Including the marker inside a sentence made the test exercise the expected match. That first run also showed a worktree branch naming warning. The fixture does not produce structured branch names. Automatic naming remains unverified. The following checks extend the original marker test.

## Reference B verification on 2026-12-28

[Selected test output](verification.txt) omits service URLs, session state, and machine identifiers.

- **Inference.** The browser asked for the capital of France. The custom T3 server launched a local ACP process with Nanocode HarnessLive. Its Effect language model ran Qwen2.5-0.5B-Instruct on CPU using ONNX and returned Paris. The model revision was `22942cb7d7ba4cc81bb4673549ca4d4614469b5e`. The q4 weights matched SHA-256 `09235a3b1c135cd04ef570e5053b5c079e028078a2cc5f76ba6a251e91bf3296`. The replay returned the same answer with no additional inference. This checks one prompt through a test adapter, not general coding performance.
- **Interrupted tool.** Both the Qwen and marker runs sent a separate ACP test command. The pinned SDK's Cashier process used its deterministic model and recorded a simulated external charge, then exited with code 23 before returning the result. A new process opened the same SQLite file with the same request ID and recovered the original receipt. Instrumentation before the exclusive write counted exactly one attempt. The test required one receipt file and one matching browser response. This covers a worker crash with a recoverable receipt. The T3 server and ACP parent remained alive. It does not guarantee exactly-once behavior for arbitrary external tools.
- **Deployment.** On a disposable AWS Linux x64 host in eu-north-1, Alchemy deployed the custom app through its Docker image, volume and container providers. The branded service was reachable on a random loopback port. A changed hostname yielded a distinct container and the same volume with two extension startup records. Teardown removed the replacement container and volume. This was an isolated deployment on EC2. There was no public ingress, production change or Cloudflare deployment.
- **Standalone consumers.** On the fresh host, both snapshot lockfiles installed with npm ci. Both projects passed npm run typecheck and served the expected title and version. The custom extension logged startup only for the Foreman check.

The first deployment assertion read the server's migration response before startup finished. The check now waits for HTML. The first combined model runs delivered the natural-language recovery instruction to the model after a model switch. The fixture now recognizes an explicit test marker within the wrapped prompt. This is a test-only command. No private ACP implementation, credentials, or model weights are distributed.
