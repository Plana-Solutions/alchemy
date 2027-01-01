import assert from "node:assert/strict";
import { once } from "node:events";
import * as http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { describe, test, type TestContext } from "node:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { serveGateway } from "../../src/internal/Gateway.ts";

const HOST = "127.0.0.1";
const LIMIT = { timeout: 10_000 };
const SIGNED_IN = JSON.stringify({ authenticated: true, sessionId: "test", permissions: [] });

const listen = async (t: TestContext, server: net.Server, port = 0) => {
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

const freePort = async () => {
  const server = net.createServer().listen(0, HOST);
  await once(server, "listening");
  const { port } = server.address() as net.AddressInfo;
  server.close();
  await once(server, "close");
  return port;
};

const startGateway = async (t: TestContext, t3Port: number, programPort: number) => {
  const port = await freePort();
  const scope = Scope.makeUnsafe();
  const stop = () => Effect.runPromise(Scope.close(scope, Exit.void));
  t.after(stop);
  await Effect.runPromise(
    Scope.provide(
      serveGateway({ name: undefined, host: HOST, port, t3Port, programPort, token: "secret" }),
      scope,
    ),
  );
  return { port, stop };
};

/** A client that may close only its own half of the connection. */
const connect = async (t: TestContext, port: number, request: string) => {
  const socket = net.connect({ port, host: HOST, allowHalfOpen: true });
  socket.on("error", () => {});
  t.after(() => socket.destroy());
  await once(socket, "connect");
  socket.write(request);
  return socket;
};

const received = async (socket: net.Socket) => {
  let text = "";
  for await (const chunk of socket) text += String(chunk);
  return text;
};

const GET = "GET /_x/api/ping HTTP/1.1\r\nHost: test\r\n\r\n";
const upgradeTo = (protocol: string) =>
  `GET /_x/api/socket HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\n\r\n`;

/** T3 with a session endpoint that answers when told to. */
const stalledT3 = async (t: TestContext) => {
  const asked = Promise.withResolvers<{
    readonly closed: Promise<unknown>;
    readonly answer: () => void;
  }>();
  const server = http.createServer((request, response) => {
    asked.resolve({
      closed: new Promise((resolve) => request.socket.once("close", resolve)),
      answer: () => void response.end(SIGNED_IN),
    });
  });
  return { port: await listen(t, server), asked: asked.promise };
};

/** Accepts an upgrade, says "hi" and hangs up. */
const upgradingProgram = () =>
  http.createServer().on("upgrade", (_, socket) => {
    const head = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test";
    socket.end(`${head}\r\n\r\nhi`);
  });

const signedInT3 = (t: TestContext) =>
  listen(
    t,
    http.createServer((_, response) => void response.end(SIGNED_IN)),
  );

/** Leaves every connection to `port` pending, without depending on the listen backlog. */
const stallProbes = (t: TestContext, port: number, count = 1) => {
  const probes: Array<net.Socket> = [];
  const started = Promise.withResolvers<void>();
  const original = net.connect;
  const stalled = (...args: Array<unknown>) => {
    if (args[0] !== port) return Reflect.apply(original, net, args) as net.Socket;
    const probe = new net.Socket();
    probes.push(probe);
    if (probes.length === count) started.resolve();
    return probe;
  };
  t.mock.method(net, "connect", stalled as typeof net.connect);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    for (const probe of probes) probe.destroy();
  });
  return { probes, started: started.promise };
};

const closed = (probes: ReadonlyArray<net.Socket>) =>
  Promise.all(probes.map((probe) => (probe.closed ? undefined : once(probe, "close"))));

describe("a client that leaves during the session check", () => {
  for (const [name, request] of [
    ["an HTTP request", GET],
    // Its body is complete, so only the reply is outstanding.
    ["a POST", "POST /_x/api/ping HTTP/1.1\r\nHost: test\r\nContent-Length: 2\r\n\r\nok"],
    ["a WebSocket", upgradeTo("websocket")],
  ] as const) {
    test(`${name} drops the pending check`, LIMIT, async (t) => {
      const t3 = await stalledT3(t);
      const gateway = await startGateway(t, t3.port, await freePort());
      const client = await connect(t, gateway.port, request);
      const check = await t3.asked;
      client.resetAndDestroy();
      await check.closed;
    });
  }

  test("a half-closed upgrade still gets its reply", LIMIT, async (t) => {
    const t3 = await stalledT3(t);
    const gateway = await startGateway(t, t3.port, await listen(t, upgradingProgram()));
    const client = await connect(t, gateway.port, upgradeTo("test"));
    const check = await t3.asked;
    client.end();
    await once(client, "finish");
    check.answer();
    assert.match(await received(client), /^HTTP\/1\.1 101 [\s\S]*hi$/);
  });
});

describe("a client that leaves while the program is starting", () => {
  for (const [name, request] of [
    ["an HTTP request", GET],
    ["a WebSocket", upgradeTo("websocket")],
    ["another upgrade", upgradeTo("test")],
  ] as const) {
    test(`${name} closes its pending probe`, LIMIT, async (t) => {
      const programPort = await freePort();
      const { probes, started } = stallProbes(t, programPort);
      const gateway = await startGateway(t, await signedInT3(t), programPort);
      const client = await connect(t, gateway.port, request);
      await started;
      assert.equal(probes[0]!.destroyed, false);
      client.resetAndDestroy();
      await closed(probes);
      assert.equal(probes.length, 1);
    });
  }

  test("a half-closed WebSocket closes its pending probe", LIMIT, async (t) => {
    const programPort = await freePort();
    const { probes, started } = stallProbes(t, programPort);
    const gateway = await startGateway(t, await signedInT3(t), programPort);
    const client = await connect(t, gateway.port, upgradeTo("websocket"));
    await started;
    client.end();
    await closed(probes);
    assert.equal(await received(client), "");
  });

  test("a half-closed upgrade of another kind waits for the program", LIMIT, async (t) => {
    const programPort = await freePort();
    const gateway = await startGateway(t, await signedInT3(t), programPort);
    const client = await connect(t, gateway.port, upgradeTo("test"));
    client.end();
    await once(client, "finish");
    await listen(t, upgradingProgram(), programPort);
    assert.match(await received(client), /^HTTP\/1\.1 101 [\s\S]*hi$/);
  });

  test("pipelined requests all close their probes and share one listener", LIMIT, async (t) => {
    const warnings: Array<Error> = [];
    const warn = (warning: Error) => void warnings.push(warning);
    process.on("warning", warn);
    t.after(() => process.off("warning", warn));
    const programPort = await freePort();
    const { probes, started } = stallProbes(t, programPort, 20);
    const gateway = await startGateway(t, await signedInT3(t), programPort);
    const client = await connect(t, gateway.port, GET.repeat(20));
    await started;
    client.resetAndDestroy();
    await closed(probes);
    assert.equal(probes.length, 20);
    assert.deepEqual(
      warnings.filter(({ name }) => name === "MaxListenersExceededWarning"),
      [],
    );
  });
});

test("stopping the gateway closes pending probes", LIMIT, async (t) => {
  const programPort = await freePort();
  const { probes, started } = stallProbes(t, programPort);
  const gateway = await startGateway(t, await signedInT3(t), programPort);
  await connect(t, gateway.port, GET);
  await started;
  await gateway.stop();
  assert.equal(probes[0]!.destroyed, true);
});

test("a request waits for the program to start, then reaches it", LIMIT, async (t) => {
  const programPort = await freePort();
  const gateway = await startGateway(t, await signedInT3(t), programPort);
  const reply = fetch(`http://${HOST}:${gateway.port}/_x/api/ping`, {
    headers: { connection: "close" },
  });
  const program = http.createServer((request, response) => void response.end(request.url));
  await listen(t, program, programPort);
  const response = await reply;
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "/ping");
});
