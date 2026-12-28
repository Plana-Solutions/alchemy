# T3 Code 0.1.17 review checks

These checks cover the work following [Reference B](https://github.com/Plana-Solutions/alchemy/tree/7e0b257187b36dab228be6b93f09cebd2e531fe5). The published reference keeps its original SDK and runtime. The reviewed SDK builds its own 0.1.17 runtime. The 0.1.16 client is an upgrade control.

## Verification on Linux x64

Use the [source-built runtime instructions](../../CONTRIBUTING.md#source-built-runtime-checks). Run the unit tests with `T3_SOURCE` pointing to a checkout containing the v0.1.17 tag. The SDK test count below includes `packages/t3code/scripts/scenario-shards.test.ts`.

| Check | Result |
| --- | --- |
| SDK, patch anchors, gateway, frontend and scenario shards | 71 passed |
| App, client and theme integration | 42 passed |
| Foreman (`cd examples/t3code-product && bun test`) | 20 passed |
| Packed SDK installed into independent stock and Foreman npm projects | Both started. Foreman reported the source-built server's startup. |
| Chromium chat, custom frontend, products and themes | 14 passed initially. The nested CSS test caught an externalized local import. The corrected upgrade scenario passed, including a stalled module import and fallback to stock screens. |
| Released desktop app | Recovered from an HTML identity response and a dropped request. Saved preferences, chatted, picked up a UI rebuild and retained the chat across restart. |
| ACP and Nanocode | The CPU Qwen run passed, including replay and interrupted tool recovery. The test uses the same public model and SDK pins as Reference B. |
| Docker | Four container tests passed, including deployed JSON and absent environment values. The separate image probe retained the same project, worktree and chat across two containers. |
| Alchemy replacement | The first attempt timed out during image creation on a fresh builder. With the base image present the isolated test passed in 81 seconds, including volume reuse and teardown. |

Pre-pull `node:24-bookworm` on a fresh machine before running the 120-second replacement test. The browser and Docker checks use disposable homes. Keep the desktop profile separate from a real user's account.

## Client assembly

On the same eight-vCPU Linux builder, compare `prepare` using the previous and current implementations of `internal/Runtime.ts` and `internal/Client.ts`. The previous source is [6f42a7e4](https://github.com/Plana-Solutions/alchemy/tree/6f42a7e4d33e0b7b75d6838a20c0102f0f11f1b7/packages/t3code/src/internal). Both use the same newly built patch archive, cached official 0.1.17 release, Foreman name and icon, empty launcher and no UI entry. Delete the assembled runtime before each measurement. Alternate the order, discard the first pair and compare SHA-256 lists of every regular client file.

| Implementation | Five runs in milliseconds | Median |
| --- | --- | --- |
| Previous | 881, 870, 873, 871, 880 | 873 ms |
| Reviewed | 356, 338, 353, 343, 338 | 343 ms |

The file digests matched. This measures patch extraction, verification and branded assembly on warm storage. Downloads, agent execution and browser startup are outside the measurement.

## Downstream work

The integration drew on 37 of the 42 drafts targeting PR #1. Several changes were combined or adapted, so their original patches should not be applied again.

| Area | Drafts incorporated in whole or part |
| --- | --- |
| Frontend and gateway lifetimes | #17, #43, #50 |
| Desktop discovery and UI | #49, #84, #93 |
| Packaging, startup and rebuilds | #15, #41, #42, #51, #61, #70, #71, #75, #79, #81, #89, #99 |
| SDK client and MCP | #7, #13, #14, #19, #44, #60, #62, #63, #105 |
| Foreman | #6, #12, #16, #18, #20, #60, #64, #74, #80, #86, #102 |

The project listing in #73 can trigger server-side folder discovery. The SDK keeps the existing read path. Foreman keeps its existing subscription lifetime because #72 assumes the previous report format. The snapshot changes in #76, #85 and #96 need separate verification against the updated host and regenerated clients. The Linux x64 results above do not establish that the ARM64 checks on the original drafts now pass.
