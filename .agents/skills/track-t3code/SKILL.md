---
name: track-t3code
description: Upgrade @alchemy.run/t3code to a new stable pingdotgg/t3code release
metadata:
  install: repo
  repos: Plana-Solutions/alchemy
---

# Track pingdotgg/t3code

Follow `track-upstream` in `vendor` mode (from the `upstream-tracking` Executor app if uninstalled, else report `Blocked`). Uncustomized apps must match official T3, and consumers must upgrade by changing pins only. Budget: 3 fix rounds.

- Status: `tools.alchemy.t3code.status` in the `alchemy` Executor app when installed (returns `pinned.release`); if unavailable, read `Releases.ts` and check `git ls-remote` directly. For a status-only check, report and stop.
- Target: newest stable `vX.Y.Z` descending from `pinned.release`. Git tags include `v`, while `Releases.ts` pins and scripts omit it.
- Sync tool: `node packages/t3code/scripts/build-client.ts <version>` (`--check` verifies every pin in `packages/t3code/src/internal/Releases.ts`).
- Before editing: run `node packages/t3code/scripts/check-upstream.ts v<target>` (do our patches fit) and `pnpm -C packages/t3code graft sync --version <target> --dry-run` (what changed around them), save both before outputs, then follow `packages/t3code/CONTRIBUTING.md` ("Add a T3 Code release"), keeping older pins in `Releases.ts`.

## Gotchas

- Fresh checkouts run a pnpm hook that clones the `distilled` submodule automatically. Let it finish instead of interrupting it.
- The guide misses runtime and test pins. Run `git grep -nF <old> -- packages/t3code packages/integration-tests scripts examples .depot` (`<old>` is `pinned.release` without `v`) and update each hit or note why it stays, or the gate silently tests `<old>`.
- `check-upstream.ts` exits `1` when any patch, added file, import, case-sensitive path, or `.grafts/` watch rule fails, but leaves named exports and types to `build-client.ts`. `graft sync` exits `1` whenever a watched file changed, which is normal: read `.grafts/.report/`, port what applies to `src/internal/*` or `upstream/overlay/`, then run `pnpm -C packages/t3code graft mark <id> --verified <target> --history "..."` once its invariants pass. (`PATCHES.md` still records web client patches only.)
- Anchor checks miss silent drift: new built-in drivers (`BuiltIns.ts`), new release layout or icon asset paths (`Client.ts` / `Runtime.ts` / `apps/web/public`), pages that crash when a built-in agent is excluded, mixed product-name strings, and new settings/cache rules. Check `CONTRIBUTING.md` step 4 diffs and exercise an excluded-agent runtime build when server patches change.
- `packages/t3code/tsconfig.json` covers `src/` only. Typecheck `scripts/` explicitly if you edit them.
- `Desktop.spec.ts`, `Nanocode.spec.ts`, and `RuntimeDeployment.test.ts` skip and exit `0` without `T3CODE_DESKTOP_APP`, `T3_NANOCODE_SDK`, and `T3_RUNTIME_MANIFEST`. A skip counts as failure even on exit `0`.
- Unset `T3_RUNTIME_MANIFEST` before the initial packed-consumer check (a stale manifest restricts `test-t3code-consumer.ts` to one release), then export the fresh manifest through the integration suite or product tests silently use the official runtime and pass.
- Compare failures against `official` in `test-upstream.ts` before blaming a patch, and keep first-run failures in the report even if a retry passes.
- Never edit consumer app source, move `t3code-reference-*` tags, or touch a live user home.

## Gate and PR

Run on a disposable Linux x64 host or Depot (not a constrained Mac) with Docker, Chromium, a display, the desktop app binary, and both Node versions (workspace and `BuildRuntime.ts`). Use `<old>` on clean `base` and `<target>` after integration:

- `check-upstream.ts v<version>` for every pin in `Releases.ts`, `pnpm -C packages/t3code graft sync --version <target> --dry-run` (all grafts green after `graft mark`), `patch-record.ts --check`, `build-client.ts <version> --check` for every pin in `Releases.ts`, the `Check` job steps in `.depot/workflows/check.yml`, `test-upstream.ts <version> smoke` then `web`, the guide's build/pack/consumer and "Source-built runtime checks" through "Isolated deployment", `pnpm test:integration test/T3Code --retry 0 --sequential` (with `FAST` unset this runs Playwright including `Desktop.spec.ts` and `Nanocode.spec.ts`, so only run Playwright directly for any missing spec), and `pnpm -C examples/t3code-docker test`.
- Push and verify `Check` plus all three `T3 Code` jobs in `.depot/workflows/check.yml`, and dispatch `.depot/workflows/t3code-upstream.yml` on the pushed branch with `version=<target>`, `suite=scenarios`, and `shard=parallel` (must pass too).

PR title: `chore(t3code): track pingdotgg/t3code v<target>`. `AGENTS.md` bans test results in PR bodies. This PR is an approved exception: include `Target: <target>`, the `track-upstream` §6 fields, `check-upstream.ts` and `graft sync` before and after, and the pins-only diff. Keep sign-in links, traces, and videos on the runner.
