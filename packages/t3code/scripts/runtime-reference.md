# Alchemy T3 SDK reference B for Linux x64

This is an unofficial development reference for T3 Code 0.1.17. The source commit is in `source.commit`. The two standalone npm projects use the same SDK tarball, Alchemy 2.0.0-beta.88 and T3 0.1.17. Stock uses the official T3 server. Foreman loads the source-built server and matching client from the archive next to `runtime.json`.

## Start the examples

Use Linux x64 with Node 24.24, npm, Git, curl and GNU tar. Extract the Git snapshot in a clean directory outside any repository. Verify the Git commit against the published commit ID before trusting its checksums.

```sh
sha256sum -c SHA256SUMS
file=$(node -p 'require("./runtime.json").archive')
curl -fL --retry 3 -o "$file" "https://github.com/Plana-Solutions/alchemy/releases/download/t3code-reference-b-0.1.17/$file"
echo "$(node -p 'require("./runtime.json").sha256')  $file" | sha256sum -c -
(cd stock && npm ci && npm run typecheck && npm run dev)
# After stopping stock, start the customized app.
(cd product && npm ci && npm run typecheck && npm run dev)
```

Open the local sign-in URL printed by each app. Keep it private. The SDK applies the Foreman branding when it prepares the runtime. Use the archive through the SDK. It is an intermediate build input and does not include a model or credentials.

The reference runtime excludes Codex and Claude, uses isolated worktrees from `main` and registers a test ACP command at `/app/agent.mjs` for the Docker probe. For local chat, configure a local ACP executable in T3 settings or supply an executable in your own image. The test executable and the Nanocode test process stay in the source checkout. Never give the test agents production access.

## Reproduce the checks

From the Alchemy repository, check out the commit in `source.commit` and follow the source-built runtime and Nanocode sections in `packages/t3code/CONTRIBUTING.md`. The evidence directory describes the tested bytes and what each check establishes. The archive digest identifies a single build. Rebuilding does not guarantee byte-for-byte equality.
