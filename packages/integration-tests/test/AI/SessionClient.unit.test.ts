import { connect } from "@alchemy.run/ai/SessionClient";
import { expect, test } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

test.effect(
  "a live session drops interrupted requests and throwing sends without waiting for replies",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const sent: string[] = [];
        const offline = new Error("offline");
        let socket!: Socket;
        class Socket {
          constructor() {
            socket = this;
          }
          readyState = 1;
          set onopen(open: () => void) {
            open();
          }
          onmessage!: (message: { data: string }) => void;
          onclose!: (event: { code: number; reason: string }) => void;
          send(data: string) {
            sent.push(JSON.parse(data).id);
            if (sent.length === 2) throw offline;
          }
          close() {
            this.readyState = 3;
            this.onclose({ code: 1000, reason: "closed" });
          }
          reply(id: string) {
            this.onmessage({ data: JSON.stringify({ type: "reply", id }) });
          }
        }

        // Observe the private request map during the first synchronous send.
        // Restore both globals before yielding to any other fiber.
        let pending!: Map<unknown, unknown>;
        const original = globalThis.WebSocket;
        const set = Map.prototype.set;
        const start = () => {
          try {
            globalThis.WebSocket = Socket as unknown as typeof WebSocket;
            const connection = Effect.runSync(Scope.provide(connect("ws://example.test"), scope));
            Map.prototype.set = function (key, value) {
              if (key === "1") pending = this;
              return set.call(this, key, value);
            };
            return { connection, first: Effect.runFork(connection.send("first")) };
          } finally {
            Map.prototype.set = set;
            globalThis.WebSocket = original;
          }
        };
        const { connection, first } = start();
        expect(pending.size).toBe(1);
        yield* Fiber.interrupt(first);
        expect(pending.size).toBe(0);
        const failed = yield* Effect.exit(connection.steer("second"));
        expect(Exit.hasDies(failed)).toBe(true);
        expect(pending.size).toBe(0);

        const third = yield* Effect.forkChild(connection.interrupt, { startImmediately: true });
        expect(sent).toEqual(["1", "2", "3"]);
        socket.reply("1");
        socket.reply("2");
        expect(pending.size).toBe(1);
        socket.reply("3");
        yield* Fiber.join(third);
        expect(pending.size).toBe(0);
      }),
    ),
  { tags: ["unit"] },
);
