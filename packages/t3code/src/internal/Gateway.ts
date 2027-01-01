/**
 * The HTTP server in front of T3 Code when a product has a server program.
 *
 * `/_x/api/*` goes to the program once T3 has confirmed the browser's session,
 * `/_x/app` says the product's name, and everything else goes to T3 unchanged. It runs on Node: Bun's `node:http`
 * drops writes on an upgraded socket, which breaks T3's WebSocket.
 */

import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { API_PATH, GATEWAY_TOKEN_HEADER, SESSION_HEADER } from "./AppDirectory.ts";
import { IDENTITY_PATH, type Identity } from "./Protocol.ts";

export interface GatewayOptions {
  /** The product's name, if it has one of its own. */
  readonly name: string | undefined;
  readonly host: string;
  readonly port: number;
  readonly t3Port: number;
  readonly programPort: number;
  /** Proves to the program that a request came through here. */
  readonly token: string;
}

type Headers = Array<[name: string, value: string]>;

const LOOPBACK = "127.0.0.1";
/** The page's address in T3 Code's desktop app, and in a development build of it. */
const DESKTOP_ORIGINS = ["t3code://app", "t3code-dev://app"];
/** How long a request waits for the program to start, or to restart after a rebuild. */
const PROGRAM_WAIT_MS = 10_000;

/** Headers that belong to one connection, not to the message. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const pairs = (raw: ReadonlyArray<string>): Headers =>
  Array.from({ length: raw.length / 2 }, (_, i) => [raw[i * 2]!, raw[i * 2 + 1]!]);

const isLoopback = (address: string) => /^(?:::ffff:)?127\.|^::1$/.test(address);

const forwarded = (request: http.IncomingMessage): Headers => {
  const peer = request.socket.remoteAddress ?? "";
  const chain = [request.headers["x-forwarded-for"] ?? []].flat();
  // T3 believes the last address its own machine reports, so a proxy here
  // must not hide the one it was given.
  const last = chain.length > 0 && isLoopback(peer) ? [] : [peer];
  // HTTP/1.0 allows a request without one, which T3 answers when asked directly.
  const host: Headers = request.headers.host === undefined ? [["Host", LOOPBACK]] : [];
  return [
    ...pairs(request.rawHeaders).filter(([name]) => {
      const key = name.toLowerCase();
      return !HOP_BY_HOP.has(key) && key !== "x-forwarded-for" && key !== "x-forwarded-proto";
    }),
    ...host,
    ["X-Forwarded-For", [...chain, ...last].join(", ")],
    ["X-Forwarded-Proto", String(request.headers["x-forwarded-proto"] ?? "http")],
  ];
};

/** What the program sees: who is asking, and none of T3's credentials. */
const forProgram = (request: http.IncomingMessage, session: string, token: string): Headers => {
  const headers = forwarded(request).flatMap(([name, value]): Headers => {
    const key = name.toLowerCase();
    if (key === "authorization" || key === "dpop" || key.startsWith("x-t3code-")) return [];
    if (key !== "cookie") return [[name, value]];
    const cookies = value.split(/;\s*/).filter((cookie) => !cookie.startsWith("t3_"));
    return cookies.length === 0 ? [] : [[name, cookies.join("; ")]];
  });
  return [...headers, [GATEWAY_TOKEN_HEADER, token], [SESSION_HEADER, session]];
};

const isDesktop = ({ headers }: http.IncomingMessage) =>
  headers.origin !== undefined && DESKTOP_ORIGINS.includes(headers.origin);

/**
 * The desktop app sends no `Origin` as of T3 Code 0.1.17, where a browser names every other site
 * that asks. So one without it may read the answer, and a site can't pretend to be the app.
 */
const mayRead = (request: http.IncomingMessage) =>
  request.headers.origin === undefined || isDesktop(request);

/** Nothing that this lets a page read depends on a cookie. */
const cors = (request: http.IncomingMessage): Headers =>
  mayRead(request)
    ? [
        ["Access-Control-Allow-Origin", request.headers.origin ?? "*"],
        ["Access-Control-Expose-Headers", "*"],
        ["Vary", "Origin"],
      ]
    : [];

const isPreflight = (request: http.IncomingMessage) =>
  request.method === "OPTIONS" &&
  mayRead(request) &&
  request.headers["access-control-request-method"] !== undefined;

const allowRequest = (request: http.IncomingMessage, response: http.ServerResponse) => {
  const headers: Headers = [
    ...cors(request),
    ["Access-Control-Allow-Methods", String(request.headers["access-control-request-method"])],
    ["Access-Control-Allow-Headers", request.headers["access-control-request-headers"] ?? ""],
    ["Access-Control-Max-Age", "600"],
  ];
  response.writeHead(204, headers.flat());
  response.end();
};

const isApi = (url: string) =>
  url === API_PATH || url.startsWith(`${API_PATH}/`) || url.startsWith(`${API_PATH}?`);

const programUrl = (url: string) => {
  const rest = url.slice(API_PATH.length);
  return rest.startsWith("/") ? rest : `/${rest}`;
};

const SessionPayload = Schema.fromJsonString(
  Schema.Struct({
    authenticated: Schema.Boolean,
    sessionId: Schema.optional(Schema.String),
    permissions: Schema.String.pipe(Schema.Array, Schema.optional),
  }),
);

const sessionOf = (body: string): string | null | undefined =>
  Option.match(Schema.decodeOption(SessionPayload)(body), {
    onNone: () => undefined,
    onSome: (state) =>
      state.authenticated
        ? JSON.stringify({ id: state.sessionId, permissions: state.permissions ?? [] })
        : null,
  });

/**
 * T3's record of the browser's session as JSON, `null` when it has none, or
 * `undefined` when T3 doesn't answer with one. Interrupting it drops the request to T3.
 */
const readSession = (request: http.IncomingMessage, t3Port: number) =>
  Effect.callback<string | null | undefined>((resume) => {
    const answer = (session: string | null | undefined) => resume(Effect.succeed(session));
    // T3 leaves requests without an `Origin` to the cookie's SameSite rule.
    const site = request.headers["sec-fetch-site"];
    const foreign = site !== undefined && site !== "same-origin" && site !== "none";
    // Another site has to bring credentials of its own, and be the desktop app. A cookie never counts.
    if (foreign && !(isDesktop(request) && request.headers.authorization)) return answer(null);
    const headers = Object.fromEntries(
      [
        "authorization",
        "dpop",
        "host",
        "x-forwarded-host",
        "x-forwarded-proto",
        ...(foreign ? [] : ["cookie", "origin", "sec-fetch-site"]),
      ].flatMap((name) => {
        const value = request.headers[name];
        return value === undefined ? [] : [[name, value]];
      }),
    );
    const lookup = http
      .get({ host: LOOPBACK, port: t3Port, path: "/api/auth/session", headers }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("error", () => answer(undefined));
        response.on("end", () => answer(response.statusCode === 200 ? sessionOf(body) : undefined));
      })
      .setTimeout(10_000, function (this: http.ClientRequest) {
        this.destroy(new Error("T3 Code did not answer"));
      })
      .on("error", () => answer(undefined));
    return Effect.sync(() => void lookup.destroy());
  });

const isPortOpen = (port: number) =>
  Effect.callback<boolean>((resume) => {
    const socket = net.connect(port, LOOPBACK);
    socket.on("connect", () => {
      socket.destroy();
      resume(Effect.succeed(true));
    });
    socket.on("error", () => resume(Effect.succeed(false)));
    // With a full accept queue, connecting takes far longer than the client may stay.
    return Effect.sync(() => void socket.destroy());
  });

const waitForPort = (port: number) =>
  isPortOpen(port).pipe(
    Effect.repeat({ until: (open) => open, schedule: Schedule.spaced("100 millis") }),
    Effect.timeoutOption(PROGRAM_WAIT_MS),
    Effect.map(Option.isSome),
  );

/** Closes a WebSocket whose client has stopped sending, because it needs both directions. */
const closeOnEnd = (socket: Duplex) =>
  Effect.callback<false>((resume) => {
    const close = () => {
      socket.destroy();
      resume(Effect.succeed(false));
    };
    if (socket.readableEnded) return close();
    socket.once("end", close);
    return Effect.sync(() => void socket.off("end", close));
  });

interface Target {
  readonly port: number;
  readonly path: string;
  readonly headers: Headers;
}
interface Refusal {
  readonly status: 401 | 502 | 503;
  readonly message: string;
}

const route = Effect.fnUntraced(function* (
  request: http.IncomingMessage,
  options: GatewayOptions,
  upgrade?: Duplex,
): Effect.fn.Return<Target | Refusal> {
  const url = request.url ?? "/";
  if (!isApi(url)) return { port: options.t3Port, path: url, headers: forwarded(request) };
  const session = yield* readSession(request, options.t3Port);
  if (session === undefined) return { status: 502, message: "T3 Code is not running" };
  if (session === null) return { status: 401, message: "Sign in to T3 Code first" };
  const running = waitForPort(options.programPort);
  // Any other upgrade can still get its answer after the client's half of the connection ends.
  const webSocket = upgrade !== undefined && request.headers.upgrade?.toLowerCase() === "websocket";
  if (!(yield* webSocket ? Effect.raceFirst(closeOnEnd(upgrade), running) : running)) {
    return { status: 503, message: "The product's server program is not running" };
  }
  return {
    port: options.programPort,
    path: programUrl(url),
    headers: forProgram(request, session, options.token),
  };
});

const refuse = (
  response: http.ServerResponse,
  { status, message }: Refusal,
  extra: Headers = [],
) => {
  if (response.headersSent) return void response.destroy();
  response.writeHead(status, {
    "Content-Type": "application/json",
    ...(status === 401 ? {} : { "Retry-After": "1" }),
    ...Object.fromEntries(extra),
  });
  response.end(JSON.stringify({ error: message }));
};

const onRequest = (options: GatewayOptions, agent: http.Agent) =>
  Effect.fnUntraced(function* (request: http.IncomingMessage, response: http.ServerResponse) {
    const url = request.url ?? "/";
    if (url === IDENTITY_PATH && options.name !== undefined) {
      response.writeHead(200, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      });
      return void response.end(JSON.stringify({ name: options.name } satisfies Identity));
    }
    const allowed = isApi(url) ? cors(request) : [];
    if (isApi(url) && isPreflight(request)) return allowRequest(request, response);
    const target = yield* route(request, options);
    // The socket is destroyed before it closes, and only closing it interrupts this.
    if (response.destroyed || request.socket.destroyed) return;
    if ("status" in target) return refuse(response, target, allowed);
    // Without this, Node sends a chunked body of a GET or DELETE unframed, and
    // its bytes become the next request on the connection.
    const chunked = request.headers["transfer-encoding"] !== undefined;
    const upstream = http.request(
      {
        host: LOOPBACK,
        port: target.port,
        path: target.path,
        method: request.method,
        // Node accepts a flat [name, value, ...] array for rawHeaders at runtime,
        // but @types/node's OutgoingHttpHeaders omits string[] from its union.
        headers: [
          ...target.headers.flat(),
          ...(chunked ? ["Transfer-Encoding", "chunked"] : []),
        ] as unknown as http.OutgoingHttpHeaders,
        agent,
        setHost: false,
      },
      (answer) => {
        const headers = pairs(answer.rawHeaders).filter(
          ([name]) =>
            !HOP_BY_HOP.has(name.toLowerCase()) &&
            // The program doesn't know the desktop app, so its own answer would be another one.
            !(allowed.length > 0 && /^access-control-/i.test(name)),
        );
        headers.push(...allowed);
        response.writeHead(answer.statusCode ?? 502, answer.statusMessage, headers.flat());
        answer.on("error", () => response.destroy());
        answer.pipe(response);
      },
    );
    upstream.on("error", () =>
      refuse(response, { status: 502, message: "Lost the connection" }, allowed),
    );
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  });

const onUpgrade = (options: GatewayOptions) =>
  Effect.fnUntraced(function* (request: http.IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => socket.destroy());
    const target = yield* route(request, options, socket);
    if (socket.destroyed) return;
    if ("status" in target) {
      socket.end(
        `HTTP/1.1 ${target.status} ${http.STATUS_CODES[target.status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      return;
    }
    const upstream = net.connect(target.port, LOOPBACK, () => {
      if (socket.destroyed) return void upstream.destroy();
      const headers: Headers = [
        ...target.headers,
        ["Connection", "Upgrade"],
        ["Upgrade", request.headers.upgrade ?? "websocket"],
      ];
      upstream.write(
        `${request.method} ${target.path} HTTP/1.1\r\n${headers
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join("")}\r\n`,
      );
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    upstream.on("close", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  });

/** Serves until the scope closes. */
export const serveGateway = (options: GatewayOptions) =>
  Effect.acquireRelease(
    Effect.callback<Effect.Effect<void>, Error>((resume) => {
      const agent = new http.Agent({ keepAlive: true });
      const server = http.createServer({
        // Uploads and streams outlast Node's default five minutes per request.
        requestTimeout: 0,
        // Node takes this limit from the one above unless it is given.
        headersTimeout: 60_000,
        keepAliveTimeout: 95_000,
      });
      // A connection's scope holds the work its requests wait on, and closes with it. One listener
      // serves all of its pipelined requests. `closeAllConnections` would leave upgraded sockets open.
      const connections = new Map<Duplex, Scope.Closeable>();
      server.on("connection", (socket) => {
        const scope = Scope.makeUnsafe("parallel");
        connections.set(socket, scope);
        socket.on("close", () => {
          connections.delete(socket);
          Effect.runFork(Scope.close(scope, Exit.void));
        });
      });
      const run = (socket: Duplex, handler: Effect.Effect<void>) => {
        const scope = connections.get(socket);
        if (scope === undefined) return void socket.destroy();
        // One bad request must not end the process that T3 and its agents run under.
        const safe = Effect.catchDefect(handler, (defect) =>
          Effect.logError("Gateway request handler crashed", defect).pipe(
            Effect.andThen(Effect.sync(() => void socket.destroy())),
          ),
        );
        Fiber.runIn(Effect.runFork(safe), scope);
      };
      const [handle, upgrade] = [onRequest(options, agent), onUpgrade(options)];
      server.on("request", (request, response) => run(request.socket, handle(request, response)));
      server.on("upgrade", (request, socket, head) => run(socket, upgrade(request, socket, head)));
      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen(options.port, options.host, () =>
        resume(
          Effect.succeed(
            Effect.suspend(() => {
              server.close();
              agent.destroy();
              const open = [...connections];
              for (const [socket] of open) socket.destroy();
              return Effect.forEach(open, ([, scope]) => Scope.close(scope, Exit.void), {
                concurrency: "unbounded",
                discard: true,
              });
            }),
          ),
        ),
      );
    }),
    (stop) => stop,
  ).pipe(Effect.asVoid);
