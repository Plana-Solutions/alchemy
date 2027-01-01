import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as http from "node:http";
import type * as net from "node:net";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { THREAD_HEADER, TOOLS_TOKEN_ENV, TOOLS_URL_ENV } from "../../src/internal/AppDirectory.ts";

const HOST = "127.0.0.1";
const RELAY_PATH = fileURLToPath(new URL("../../src/internal/Relay.ts", import.meta.url));
const LIMIT = { timeout: 15_000 };

const listen = async (t: TestContext, server: http.Server, port = 0) => {
  server.listen(port, HOST);
  await once(server, "listening");
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  t.after(() => {
    server.close();
    for (const socket of sockets) socket.destroy();
  });
  return (server.address() as net.AddressInfo).port;
};

const readBody = async (req: http.IncomingMessage) => {
  let text = "";
  req.setEncoding("utf8");
  for await (const chunk of req) text += chunk;
  return JSON.parse(text) as { readonly id?: number | string; readonly method?: string };
};

const spawnRelay = (t: TestContext, port: number, extraEnv: Record<string, string> = {}) => {
  const child = spawn(process.execPath, [RELAY_PATH], {
    env: {
      ...process.env,
      [TOOLS_URL_ENV]: `http://${HOST}:${port}/mcp`,
      [TOOLS_TOKEN_ENV]: "test-token",
      T3CODE_THREAD_ID: "thread-42",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (stdout += chunk));
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  return {
    child,
    send: (line: string) => void child.stdin.write(`${line}\n`),
    end: () => void child.stdin.end(),
    done: async () => {
      const [code] = (await once(child, "exit")) as [number | null];
      return {
        code,
        stderr,
        messages: stdout
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      };
    },
  };
};

describe("Relay", () => {
  test(
    "forwards JSON-RPC with auth/session/thread headers, parses SSE, ignores malformed lines, and drains in-flight calls on EOF",
    LIMIT,
    async (t) => {
      const seenHeaders: Array<http.IncomingHttpHeaders> = [];
      const server = http.createServer(async (req, res) => {
        seenHeaders.push(req.headers);
        const body = await readBody(req);
        if (body.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: true } }));
          return;
        }
        if (body.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === "tools/call") {
          // Delay response slightly to prove stdin EOF waits for in-flight requests to drain.
          setTimeout(() => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: "done" } })}\n\n`,
            );
            res.end();
          }, 60);
          return;
        }
        res.writeHead(400);
        res.end();
      });
      const port = await listen(t, server);
      const relay = spawnRelay(t, port);

      relay.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }));
      relay.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
      relay.send("{not valid json");
      relay.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" }));
      relay.end();

      const { code, messages } = await relay.done();
      assert.equal(code, 0);
      assert.deepEqual(messages, [
        { jsonrpc: "2.0", id: 1, result: { ok: true } },
        { jsonrpc: "2.0", id: 2, result: { content: "done" } },
      ]);
      assert.equal(seenHeaders[0]!.authorization, "Bearer test-token");
      assert.equal(seenHeaders[0]![THREAD_HEADER], "thread-42");
      assert.equal(seenHeaders[2]!["mcp-session-id"], "sess-1");
    },
  );

  test(
    "renews session once on 404 after restart and emits tools/list_changed",
    LIMIT,
    async (t) => {
      let generation = 1;
      let initCount = 0;
      const server = http.createServer(async (req, res) => {
        const body = await readBody(req);
        if (body.method === "initialize") {
          initCount++;
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": `sess-${generation}`,
          });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { gen: generation } }));
          return;
        }
        if (body.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (body.method === "tools/list") {
          if (req.headers["mcp-session-id"] === "sess-1") {
            // Simulate server restart losing sess-1
            generation = 2;
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { session: req.headers["mcp-session-id"] },
            }),
          );
          return;
        }
        res.writeHead(400);
        res.end();
      });
      const port = await listen(t, server);
      const relay = spawnRelay(t, port);

      relay.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }));
      relay.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
      relay.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
      relay.end();

      const { code, messages } = await relay.done();
      assert.equal(code, 0);
      assert.equal(initCount, 2);
      assert.ok(messages.some((m) => m.method === "notifications/tools/list_changed"));
      assert.deepEqual(
        messages.find((m) => m.id === 2),
        { jsonrpc: "2.0", id: 2, result: { session: "sess-2" } },
      );
    },
  );

  test("does not retry a tools/call whose connection drops mid-flight", LIMIT, async (t) => {
    let toolAttempts = 0;
    const server = http.createServer(async (req, res) => {
      const body = await readBody(req);
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
        return;
      }
      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === "tools/call") {
        toolAttempts++;
        // Drop the socket after receiving the request body.
        req.socket.destroy();
        return;
      }
      res.writeHead(400);
      res.end();
    });
    const port = await listen(t, server);
    const relay = spawnRelay(t, port);

    relay.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }));
    relay.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    relay.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" }));
    relay.end();

    const { code, messages } = await relay.done();
    assert.equal(code, 0);
    assert.equal(toolAttempts, 1);
    const reply = messages.find((m) => m.id === 2) as { error?: { code: number; message: string } };
    assert.equal(reply?.error?.code, -32000);
    assert.match(reply?.error?.message ?? "", /Lost the connection/);
  });
});
