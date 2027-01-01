# T3 Code on Docker

Build a local T3 Code 0.1.18 image with Claude Code and Codex. [The stack](./alchemy.run.ts) builds [the agent image](./agents/Dockerfile), gives it to `T3Code.App` and builds the resulting Docker context. Change the agent versions or add tools in the Dockerfile and deploy again.

## Deploy

Use Node.js 24, pnpm and Bun from the repository setup. Install dependencies with `pnpm install` at the repository root. Start a local Docker daemon with Linux containers, then run these commands from this directory.

```sh
pnpm run deploy --stage studio
server=$(docker ps -q --filter label=t3-example.stage=studio)
docker logs "$server" 2>&1 | grep 'Sign in within an hour'
```

Open the one-time link privately. Anyone who can sign in can run commands in the container. Docker exposes the server only on `127.0.0.1`. Set `T3_PORT` before deploying to change the default port of 3000. Use a different stage and port for each instance.

The deployment prints the final image reference and volume name. Save the volume name for recovery. Keep projects under `/data/home` so they survive replacement. For example, create a directory and open it as a project in the browser.

```sh
docker exec --user node "$server" mkdir -p /data/home/project
```

## Connect an agent

Sign in to the agent you want to use. Its home directory lives on the same volume as T3's database. Recompute `server` after replacing the container.

```sh
docker exec -it --user node -e HOME=/data/home "$server" claude auth login
docker exec -it --user node -e HOME=/data/home "$server" codex login --device-auth
```

For API access, supply `ANTHROPIC_API_KEY` or `CODEX_API_KEY` in the deploy environment. The stack passes them at runtime. Docker administrators can inspect container variables. Protect the volume, local Alchemy state and logs. Keep credentials outside the build context.

For development, `pnpm dev` uses your machine's agent installations and local T3 data. It skips Docker.

## Recover after destroy

Record the current volume before destroying the stack. Destroy removes the server and retains the data.

```sh
volume=$(docker inspect "$server" --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}')
pnpm run destroy --stage studio
docker volume inspect "$volume"
export T3_DATA_VOLUME="$volume"
pnpm run deploy --stage studio
```

Keep `T3_DATA_VOLUME` set on subsequent deploys of the restored stack. Without it a fresh deployment creates a new volume. Only one server may use the database at a time. Back up the volume separately. To permanently erase it, destroy the stack, verify the volume name and run `docker volume rm "$volume"`.

## Test the lifecycle

```sh
pnpm exec playwright install chromium
pnpm test
```

Run from this checkout with Docker and Chromium's system libraries installed. The test deploys an isolated stage, checks both agent executables, pairs Chromium and chats with a local ACP agent. It checks the chat and project after a port change and after restoring the retained volume, then removes the test resources. No paid agent account is needed.
