# Maintaining @alchemy.run/t3code

## What is kept from upstream

- `src/internal/Releases.ts` pins every supported release: the tag's commit and the SHA-256 of each server archive.
- `src/internal/ClientPatches.ts` holds the edits to T3 Code's web client, and `upstream/overlay/` the files added to it. The current pins share these patches. Check each release independently and keep any release-specific adaptations here so consumers can upgrade on their own schedule.
- `clients/<version>/` is the result: the client files that differ from the official ones. An app downloads the official release and lays these over it. `clients/LICENSE` is T3 Code's license, which goes along into the app.
- `PATCHES.md` is generated from all of the above.

Nothing else depends on T3 Code's internals, except the parts of its API that `src/Client.ts`, `src/internal/Connection.ts`, `src/internal/Gateway.ts` and `src/internal/Launch.ts` name, the theme file and browser storage in `src/internal/Theme.ts`, and the layout of a release, with the names of its icons, in `src/internal/Client.ts` and `src/internal/Runtime.ts`.

## Reproduce the T3 Code 0.1.17 reference release

This baseline targets the official T3 Code 0.1.17 server and desktop app. The 0.1.16 fixtures remain as upgrade controls. A consumer pins a tested pair of SDK and T3 versions. A future SDK release can have a different peer range. Keep all adaptations in this package.

The reference bundle is a Git snapshot under `refs/tags/t3code-reference-0.1.17`. The PR records its exact commit and the SHA-256 of the SDK tarball. Use that commit to extract the bundle, verify its files, and install each example in its own directory outside the monorepo. The lockfiles resolve the SDK from the sibling tarball and Alchemy from npm. Use Linux x64 and Node 24.24.

```sh
git fetch origin tag t3code-reference-0.1.17
bundle=$(mktemp -d)
git archive t3code-reference-0.1.17 | tar -x -C "$bundle"
(cd "$bundle" && sha256sum -c SHA256SUMS)
(cd "$bundle/stock" && npm ci)
(cd "$bundle/product" && npm ci)
```

Run `npm run dev` in either project and open its one-time sign-in link. Each project has its own local state. Use fresh copies when repeating the tests. Keep sign-in links, server logs, and session data private.

### Verify with a signed-in agent

The optional check below uses the machine's authenticated Claude Code CLI, browser pairing and real provider quota. Run it on a disposable test machine, from the source checkout identified in the bundle. It creates a temporary Git project and app home for each example. It asks Claude to read a random value, checks the answer in Chromium, restarts the server, reopens the chat with the same browser session and sends a second request from the browser. Foreman's report must show the new answer. The agent sees only the test project as its working directory. Use a test account and keep unrelated credentials out of the environment.

```sh
pnpm -C packages/integration-tests exec playwright install --with-deps chromium
node packages/integration-tests/test/T3Code/live.ts "$bundle/stock" "$bundle/product" claude-sonnet-5-6
```

### Verify without provider credentials

With the locked workspace installed, run the following from the root. Each client check clones the pinned T3 source, builds it and compares the output with the committed files. The packed consumer check uses fresh npm installations. It changes only the T3 dependency on upgrade. The integration suite uses a deterministic agent for disconnects, tool calls and failure injection. Docker is required for deployment, volume replacement and teardown. Follow the desktop setup below to include the released desktop binary.

```sh
node packages/t3code/scripts/patch-record.ts --check
node packages/t3code/scripts/build-client.ts 0.1.16 --check
node packages/t3code/scripts/build-client.ts 0.1.17 --check
node scripts/test-t3code-consumer.ts "$bundle/sdk.tgz" alchemy@2.0.0-beta.88
node --test packages/t3code/scripts/scenario-shards.test.ts
pnpm test:integration test/T3Code --retry 0 --sequential
```

The bundle's evidence directory includes per-scenario results and screenshots. Keep strict results separate from fixture adaptations. A failure on both Foreman and the official binary establishes a shared failure in this setup. It does not by itself identify an upstream bug.

For the separate [0.1.17 development comparison](evidence/0.1.17-dev/README.md), both clients use upstream’s TypeScript server and Vite. The archived workflows, original outcomes and fresh reruns are independent of the release bundle.

## See a release coming

T3 Code's main branch is far ahead of its latest release. This tells in under a minute whether our changes still fit it, or any other branch, tag or full commit hash, without building anything:

```sh
node packages/t3code/scripts/check-upstream.ts main
```

It applies every patch, for the client and for source-built runtimes, and names each one that no longer fits. It also names the imports of our added files that nothing answers, and the files we patch that no graft watches. It says nothing about the T3 Code API the package uses, which step 4 below covers.

What changed upstream around the patches is recorded with [Graft](https://github.com/brandonroberts/graft). `.grafts/<id>/graft.md` says which files of T3 Code we depend on, why, and what has to keep working:

```sh
pnpm -C packages/t3code graft outdated
pnpm -C packages/t3code graft sync --version 0.1.18 --dry-run
```

`sync` exits with 1 when a watched file changed, which most releases do. It writes the commits and the diffs to `.grafts/.report/`. The first run downloads T3 Code's history and takes a minute or two.

## Run T3 Code's own tests

Run these from the repository root on Linux with Node 24.24 or newer, Git, GNU tar and Chromium's system libraries. The runner installs the browser from the release's Playwright package. On Ubuntu, run `t3 browser setup` on the test host for scenarios that open T3’s own browser. Follow its instructions to allow Chrome’s sandbox. The manual T3 Code compatibility workflow on Depot takes care of this on its runner. Each command checks out the pinned tag in a temporary directory, verifies its commit and removes the checkout afterwards. Set `T3_TEST_REPOSITORY` to a local clone to avoid downloading the tag.

```sh
node packages/t3code/scripts/test-upstream.ts 0.1.17 list
node packages/t3code/scripts/test-upstream.ts 0.1.17 smoke
node packages/t3code/scripts/test-upstream.ts 0.1.17 web
node packages/t3code/scripts/test-upstream.ts 0.1.17 scenarios product 1/20
```

- `list` checks the fixture and client patch anchors and lists the release's web scenarios and test files without installing upstream dependencies.
- `smoke` runs ten scenarios on each of three fresh installations. On 0.1.17 it uses the palette Escape sequence described under `scenario-fixtures`. Use `scenarios` for the original inputs. `official` runs T3's verified binary directly. `stock` runs it through the Alchemy launcher. `product` runs Foreman, including its theme, UI bundle, server program and gateway. Pass one of those names after `smoke` to run a single target.
- `web` runs T3's unit and Chromium projects against the patched source, using the same overlay and edits as the release build.
- `web-fixtures` runs the same projects with two extra fixture setup steps in the temporary checkout. It links the overlay into the four-file bootstrap project and stubs the product host alongside the app services that the lazy-chunk reload test already stubs. No assertion changes. Use `web` to see the result with the original fixtures.
- `container` is an opt-in target for `smoke` and `scenarios`. It builds Foreman with the package's Dockerfile and requires a local Linux Docker daemon. The container shares the host network for loopback RPC and mounts the disposable T3 home and the server source for replay. The runner removes the container and image afterwards.
- `scenarios` discovers every web scenario in the release. Omit the fraction for a full run, or run each shard from `1/20` through `20/20`. Omit the target or specify `all` for all three installations. To rerun specific failures, replace the fraction with comma-separated names, for example `scenarios official adding-folder-keeps-current-thread,chat-link-modifiers`. When running shards concurrently on one machine, set `T3_TEST_LINEAR_PORT` to a different free port (1024–65535) for each process. Otherwise the fake Linear servers share port 13997.
- `scenario-fixtures` takes one explicit target and the same selections as `scenarios`. This supplemental run adjusts inputs in the disposable checkout. It uses the product’s home link, walks back through 0.1.17’s palette submenus, waits for the fake agent’s model inventory, supplies ACP v2 prompt acceptance and lets the fake Codex command answer the MCP inventory check before failing title generation. Keep the original result alongside it.

T3's development server accepts a reusable credential. Release servers use one-time pairing, so the adapter changes where the shared fixture gets that credential and what command starts the app. It preserves upstream's cookie exchange and runs the original scenario files. Each server uses T3's disposable home with paid providers disabled and the release's recorded replay agent registered.

Look under `packages/t3code/.alchemy/upstream/<version>/` for the selection, per-file outcomes in `results.json` and each target's e2e report. Scenarios run once. Set `T3_TEST_VIDEO=1` for video on failure when rerunning a small selection. Treat traces and videos as private because they can contain session data. Compare a failure with the same shard on `official` before attributing it to a patch. Skips, missing results and flaky passes fail the run.

Each file starts with a fresh server and home so a failed clone’s notification cannot block clicks in later tests. Set `T3_TEST_ISOLATE=0` only to reproduce state shared across cases. To retry just the cases that did not pass, set `T3_TEST_RERUN` to a previous run directory containing `selection.json` and `results.json`. Use the same release, suite and a single target, without a shard. Keep the first report so a successful retry remains visible.

```sh
T3_TEST_ISOLATE=1 T3_TEST_RERUN="$previous" node packages/t3code/scripts/test-upstream.ts 0.1.17 scenarios product
```

For a full run, dispatch the Depot workflow with `scenarios` and `parallel` as the shard. It distributes one release across eight jobs, running at most eight at once. Each job runs fresh tests. Setup reuses the dependency store, Chromium and the release archive, which is checked against the pinned digest before extraction. Each runner extracts its own copy so concurrent installs never write the same pnpm index. The Depot disk `plana-alchemy-t3-upstream` holds only public inputs under a platform, version and source hash. Keep credentials, sign-in state, traces and results off that disk. The Alchemy workspace uses the pnpm setup action’s separate cache. Local runs can supply the archive through `T3_TEST_ARCHIVE` and a dedicated pnpm store parent through `T3_TEST_CACHE`. Use a disk-backed `TMPDIR` with room for a checkout and its dependencies per job.

The shard planner assigns the longest scenarios first to the lightest group. `scripts/scenario-seconds.json` records slow Linux cases per release, rounded to seconds for one attempt. Cases below 16 seconds and new cases get a 10-second estimate. Compare `timings.json` across shards and check Depot's elapsed time and billed minutes before raising concurrency. Use the same revision of the timing file for all shards in a run. The workflow retains selections, outcomes and timings. It leaves private traces on the runner.

These scenarios create Git repositories and invoke the T3 CLI against a local home. They require a disposable machine with a shared filesystem. Pointing them at a live user account would be unsafe. Keep the existing Alchemy deployment and desktop tests for behavior the upstream web suite does not exercise.

## Add a T3 Code release

1. Pin it in `src/internal/Releases.ts`. The commit and the checksums come from GitHub:

   ```sh
   git ls-remote https://github.com/pingdotgg/t3code 'refs/tags/v0.1.18^{}' refs/tags/v0.1.18
   gh api repos/pingdotgg/t3code/releases/tags/v0.1.18 --jq '.assets[] | .name + " " + .digest'
   ```

2. Add it to the `t3` range in `peerDependencies`, and set `devDependencies` and both examples to it.

3. Build its client. This takes GNU tar, about 9 GB of memory and a few minutes:

   ```sh
   pnpm --filter @alchemy.run/t3code build:client 0.1.18
   ```

   The build also type-checks T3 Code's client with the overlay in it. An edit whose anchor is gone or ambiguous stops the build and names the edit. Change its anchor to text that is unique in every supported release, then build the others again.

4. Read what `graft sync` reports for the release and port what applies. Then record the review for each graft:

   ```sh
   pnpm -C packages/t3code graft mark t3-client --verified 0.1.18 --history "What changed, and how you checked it"
   ```

   Also read what changed in the API the package uses:

   ```sh
   git diff v0.1.17 v0.1.18 -- packages/contracts/src apps/server/src/auth apps/server/src/cli
   ```

   A field that `src/internal/Connection.ts` reads as optional can go missing without an error. Check these:

   - The fields of `Shell` against `OrchestrationV2ThreadShell`, `latestRunCompletedAt` and `lastError` among them, and the statuses against `threadStatus.ts` and `threadShell.ts` in `packages/client-runtime/src/state`.
   - The kinds of `orchestration.subscribeShell`, and `resolvedRepositoryIdentityRoots`, which marks a snapshot without chats.
   - The history at `/api/orchestration/threads/:id/bounded`.
   - `mcpServers` in the settings, how T3 Code fills in `${NAME}` there, the scopes that `server.getSettings` and `server.updateSettings` ask for, and `T3CODE_THREAD_ID`, which names the chat to a tool.
   - The theme file and what the page reads of it before it loads:

     ```sh
     git diff v0.1.17 v0.1.18 -- apps/web/index.html apps/web/src/hooks/useTheme.ts \
       apps/web/src/hooks/useDefaultTheme.ts apps/server/src/environmentTheme.ts
     ```

   - The page's address in the desktop app and how T3 Code signs a request, which `src/internal/Gateway.ts` and `upstream/overlay/src/alchemy/program.ts` rely on. In 0.1.17 the desktop app sends no `Origin`, so look at a real one:

     ```sh
     git diff v0.1.17 v0.1.18 -- apps/server/src/httpCors.ts apps/desktop/src/electron \
       packages/client-runtime/src/state/environmentHttpAuth.ts packages/shared/src/devProxy.ts
     ```

   - The icons, because a product's replaces them by name:

     ```sh
     git diff --stat v0.1.17 v0.1.18 -- apps/web/public
     ```

   Read the new messages that name T3 Code too. A product's name takes its place, so add the ID of each one that would be false then, such as one about T3 Code's phone app, to `officialMessages` in `src/internal/ClientPatches.ts`. Build the clients again if you did. The build prints the IDs a release doesn't have. One that no release has is a message T3 Code reworded.

   ```sh
   git diff v0.1.17 v0.1.18 -- apps/web/src/i18n/translations/en.json | grep '^+.*T3 Code'
   ```

5. Run [the upstream suites](#run-t3-codes-own-tests) for the new release. Add a `t3-0.1.18` alias to `packages/integration-tests/package.json`, point `OLD` and `NEW` in `test/T3Code/Products.spec.ts` and the lists of releases in `Chat.spec.ts`, `Theme.spec.ts`, `Container.test.ts` and `fixtures/Probe.ts` at the releases under test, and set `RELEASE` in `fixtures/Probe.ts` and `VERSION` in `Desktop.spec.ts` to the latest. Then run the suite and look at its screenshots in `packages/integration-tests/.alchemy/t3code-evidence`:

   ```sh
   pnpm --filter @alchemy.run/integration-tests exec playwright install chromium
   pnpm test:integration test/T3Code
   ```

   The suite compares an app without options to `npx t3`, file by file and picture by picture, and takes the product example through an upgrade, a lost connection and its removal.

   One test runs the example in T3 Code's desktop app, and skips without it. Point the download in `.depot/workflows/check.yml` at the release, which takes the tag, the Mac file's name and the three digests from step 1. To run it yourself, unpack the app and name the program inside. On Linux this takes a display and an unlocked keyring, as that workflow sets up. On a Mac it takes an account that hasn't used T3 Code's desktop app, because the app keeps its profile in the real home:

   ```sh
   cd packages/integration-tests/test/T3Code
   T3CODE_DESKTOP_APP="$HOME/Downloads/T3 Code (Beta).app/Contents/MacOS/T3 Code (Beta)" \
     pnpm exec playwright test Desktop.spec.ts
   ```

6. Write the record again. Name the release in `README.md`, `THIRD_PARTY_LICENSES.md` and `website/src/content/docs/t3code/`, whose install commands pin the newest one:

   ```sh
   node packages/t3code/scripts/patch-record.ts
   ```

7. Pack the package and install it outside the repository, with the `alchemy` it belongs to. The script runs both examples on every release, and changes nothing but `t3` between them:

   ```sh
   pnpm --filter @alchemy.run/t3code build
   pnpm --filter @alchemy.run/t3code pack --out /tmp/t3code.tgz
   node scripts/test-t3code-consumer.ts /tmp/t3code.tgz \
     alchemy@$(node -p 'require("./packages/alchemy/package.json").version')
   ```

## Change a patch

Prefer a file in `upstream/overlay/` over an edit, and an edit that adds a line over one that replaces it. Give each patch a `why`. Rebuild every client and write the record again afterwards. `node packages/t3code/scripts/patch-record.ts --check` fails until you have, or when an archive isn't what its `client.json` says, and `build:client <version> --check` tells whether a committed client is what its sources give.

## Drop a release

Remove it from `Releases.ts`, `clients/`, the peer range, the tests, and the pages step 6 names. An app that still has it installed gets an error that names the supported releases.

## Publish the package for the first time

The release workflow publishes with npm's trusted publishing, which npm only lets you set up for a package that exists. Before the first release with this package in it, an owner of the `@alchemy.run` organization has to publish one version by hand:

```sh
pnpm install
pnpm build:pkg
pnpm --filter @alchemy.run/t3code publish --access public --no-git-checks
```

`pnpm publish` swaps in `publishConfig` and the versions behind `workspace:` and `catalog:`. `npm publish` does not. Then add the release workflow as the package's trusted publisher on npm, and remove this section.

## Source-built runtime checks

Use a Linux x64 builder with the Node.js version required by the pinned T3 Code release's `engines.node` (for example `26.14.0` on `0.1.17`), pnpm, GNU tar, Git, curl, patchelf and Docker. Set `T3_SOURCE` to a T3 Git checkout containing the v0.1.17 tag. The source checks read the tag directly. The runtime build uses a fresh clone and verifies its commit.

```sh
node --test packages/t3code/test/*.test.ts packages/t3code/test/internal/*.test.ts
output=$(mktemp -d)
node packages/t3code/scripts/test-runtime.ts "$output"
node packages/t3code/scripts/test-runtime-image.ts "$output"/*.json
```

The first probe builds the server and matching client, runs upstream's archive smoke test, then checks the branded page and extension lifecycle. The Docker probe supplies a local ACP fixture. Its test messages require no model account. Run T3's own adapter contract from the pinned T3 checkout with `vp test run --config vite.config.ts packages/provider-acp-registry/src/server/adapterContract.test.ts`. That contract uses an attached test runtime. A real model run needs separate evidence.

To exercise the probe through the public SDK, keep the output directory from the build. The following commands run from the repository root. The consumer check installs a packed SDK in two fresh npm projects. Stock uses the official 0.1.17 server. Foreman loads the probe manifest and checks the extension's startup log.

```sh
pnpm -C packages/t3code build:package
pnpm --filter @alchemy.run/t3code pack --out "$output/sdk.tgz"
export T3_RUNTIME_MANIFEST=$(echo "$output"/*.tar.gz.json)
node scripts/test-t3code-consumer.ts "$output/sdk.tgz" alchemy@2.0.0-beta.88
```

With the same variable set, run the browser and desktop checks from the T3 Code test directory. Install Chromium and set up `T3CODE_DESKTOP_APP`, the display and the keyring as described above. These checks configure the local echo fixture in the test profile so its executable resolves outside Docker.

```sh
cd packages/integration-tests/test/T3Code
pnpm exec playwright test Products.spec.ts -g 'a chat on 0.1.17 catches up'
test -x "$T3CODE_DESKTOP_APP" && pnpm exec playwright test Desktop.spec.ts
```

### Nanocode process check

Use a separate installation of the pinned Alchemy AI and Nanocode packages. This keeps the two SDK dependency graphs independent. The Nanocode test runs a Bun ACP process from the test profile with the upstream Notes fixture, its deterministic model and a real Nanocode WASM engine. Keep `T3_RUNTIME_MANIFEST` set to the absolute path from the previous step. Run from this repository's root with Chromium installed.

```sh
export T3_NANOCODE_SDK=$(mktemp -d)
git -C "$T3_NANOCODE_SDK" init
git -C "$T3_NANOCODE_SDK" fetch --depth=1 https://github.com/alchemy-run/alchemy.git 9d703bf589894222c2b65bdf12a1d89eed381c6c
git -C "$T3_NANOCODE_SDK" checkout --detach FETCH_HEAD
git -C "$T3_NANOCODE_SDK" submodule update --init --depth=1 submodules/distilled
pnpm -C "$T3_NANOCODE_SDK" install --frozen-lockfile
cd packages/integration-tests/test/T3Code
pnpm exec playwright test Nanocode.spec.ts
```

The default test sends two marker messages through Foreman. Before returning each answer, the fixture closes the harness, reopens SQLite and repeats the request with its original ID. It checks that the transcript length and answer are unchanged and counts one model call across both attempts. The fixture accepts text only.

To run real inference on CPU, start from the repository root with the same two variables exported. The setup downloads the pinned Qwen2.5-0.5B-Instruct ONNX model and verifies its weights. Set the directory outside the checkout. The ACP process runs the model on the same host, with remote model loading disabled.

```sh
export T3_QWEN_DIR="$(mktemp -d)/qwen"
bash packages/t3code/scripts/prepare-qwen.sh "$T3_QWEN_DIR"
(cd packages/integration-tests/test/T3Code && pnpm exec playwright test Nanocode.spec.ts)
```

Both modes also send a test command through T3. The ACP fixture starts the pinned Nanocode SDK's Crash process with a simulated charge, waits for it to exit after writing a receipt, then starts a new process on the same database. The test instruments a disposable copy of the tool to count attempts before its exclusive write. It requires one attempt, one receipt and the recovered result in the chat. The tool uses a deterministic model in both modes. Keep these fixtures out of deployed products.

### Isolated deployment

On a disposable Linux x64 host with Docker, use the same absolute manifest path. This exercises the Alchemy App, Image, Volume and Container providers. The app binds to a random loopback port. The test replaces the container using a second hostname, checks the startup records on the shared volume and verifies teardown.

```sh
pnpm test:integration test/T3Code/RuntimeDeployment.test.ts --retry 0 --sequential
```

### Assemble reference B

Run this from a clean source checkout with the original snapshot tag fetched. The script reuses the two locked consumer projects, updates their SDK integrity fields and selects the custom runtime in Foreman. Keep the archive beside the resulting `runtime.json` when running the product. The archived reference keeps the large runtime as a separately downloadable, SHA-256 verified asset.

```sh
git fetch origin tag t3code-reference-0.1.17
bash packages/t3code/scripts/prepare-runtime-reference.sh "$output/sdk.tgz" "$T3_RUNTIME_MANIFEST" "$output/reference"
```
