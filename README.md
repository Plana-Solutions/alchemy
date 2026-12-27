# Alchemy T3 SDK reference for T3 Code 0.1.17

This snapshot contains the tested npm package and two independent npm projects. It is an unofficial reference distribution for Linux x64. No global T3 installation or SDK source tree is required to run the examples. Node 24.24, npm, Git and network access to the npm registry and the official T3 release are required. The browser sign-in link in the terminal gives access to the running app. Keep it private.

Verify the archive against the SDK digest on [PR #1](https://github.com/Plana-Solutions/alchemy/pull/1), then check the files and start one project at a time.

```sh
sha256sum sdk.tgz
sha256sum -c SHA256SUMS
(cd stock && npm ci && npm run typecheck && npm run dev)
(cd product && npm ci && npm run typecheck && npm run dev)
```

Each example has its own lockfile and references the sibling SDK tarball. For your own project, copy the example and tarball together or update the file dependency to point to the tarball. For a live agent, sign in with your provider's CLI on the machine that runs the app. Use a disposable account and a test repository.

## Verification

The exact [source checkout](https://github.com/Plana-Solutions/alchemy/tree/54176e70b6bb031fc0ce89f5c10a1a011b7a0f61) contains [reproduction instructions](https://github.com/Plana-Solutions/alchemy/blob/54176e70b6bb031fc0ce89f5c10a1a011b7a0f61/packages/t3code/CONTRIBUTING.md) and the [maintained patch record](https://github.com/Plana-Solutions/alchemy/blob/54176e70b6bb031fc0ce89f5c10a1a011b7a0f61/packages/t3code/PATCHES.md). See reference.json for the pinned inputs.

- The client matched a fresh build of the pinned upstream commit with the SDK patches. The stock and official home screenshots have identical SHA-256 digests.
- Both clean consumers typechecked and started with the packed SDK. An independent upgrade check changed only T3 from the 0.1.16 control to the 0.1.17 target.
- Each live check paired a new Chromium profile, asked Claude Sonnet 5.6 to read a random value from a disposable project, restarted the app and reopened the same conversation. A second request sent from Chromium read a new value. The Foreman Report panel showed the second answer. The images named live-stock and live-product capture these checks.
- The other screenshots and the integration suite use a deterministic test agent. They cover customization, tool calls, reconnection, the released Linux desktop app, and local Docker deployments. They do not establish hosted cloud availability or live provider execution on every platform.

## Interpreting compatibility results

The [strict scenario matrix](https://depot.dev/orgs/4z8l73c27s/workflows/89gm02f7l3) predates the final test infrastructure changes. It exercised the same committed client archives. It is intentionally preserved with failures. For 0.1.17, 343 of 386 passed, 38 failed and five timed out. Of the 43 nonpasses, 42 also failed or timed out on the matching official binary. The other scenario looked for the stock home link. It passed with the Foreman label. All 11 targeted supplemental checks passed. Shared failures include scenarios written for development-server imports, iframe embedding and outdated test-agent inputs. A failure in both configurations does not identify its cause by itself.

The strict web project run passed 5,663 of 5,665. The isolated development bootstrap and lazy-chunk reload tests lacked the product overlay and host mock. Supplying these test fixtures yielded 5,665 passes. The strict results remain separate. The [smoke run](https://depot.dev/orgs/4z8l73c27s/workflows/0n7cmfvb6f) passed 10 cases each on official, stock and Foreman. It uses the 0.1.17 Escape sequence to exit palette submenus. It overlaps the full matrix.

The evidence directory contains raw selection, outcome and timing JSON from all 16 shards in depot-shards.zip, comparisons in compatibility.csv, and the 0.1.16-only intermittent caret investigation in caret-0.1.16.csv. The 0.1.16 control had a spacing failure on Foreman once, and a menu failure on both official and Foreman. These observations do not establish a regression in the 0.1.17 target. Session data, browser traces, provider credentials and pairing links are excluded.
