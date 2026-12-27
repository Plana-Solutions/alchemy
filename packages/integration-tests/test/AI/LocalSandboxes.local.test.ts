import { LocalSandboxes } from "@alchemy.run/ai/LocalSandboxes";
import { sandboxOf, Sandboxes } from "@alchemy.run/ai/Sandbox";
import { DirectoryWorkspaces } from "@alchemy.run/ai/Workspaces";
import { expect, test } from "@alchemy.run/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

test.effect(
  "local sandbox files cross the injected spawner once per transfer",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      let commands = 0;
      const counted = ChildProcessSpawner.make((command) => {
        commands++;
        return spawner.spawn(command);
      });
      const local = LocalSandboxes().pipe(
        Layer.provide(DirectoryWorkspaces(root, { lasting: false })),
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, counted)),
      );
      const sandboxes = yield* Sandboxes.pipe(Effect.provide(local));
      const sandbox = sandboxOf(yield* sandboxes.open("files"));
      const path = "nested dir/it's $binary";
      const absolute = `${root}/files/${path}`;
      const bytes = new Uint8Array(256 * 1024 + 2).subarray(1, -1);
      for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
      commands = 0;
      yield* sandbox.writeFile(path, bytes);
      expect(commands).toBe(1);
      expect(yield* sandbox.readFile(absolute)).toEqual(bytes);
      expect(commands).toBe(2);

      yield* sandbox.writeFile(absolute, "héllo 🌎");
      expect(yield* sandbox.readTextFile(path)).toBe("héllo 🌎");
      yield* sandbox.writeFile(path, new Uint8Array());
      expect(yield* fs.readFile(absolute)).toHaveLength(0);

      yield* fs.makeDirectory(`${root}/files/nested dir/child`);
      yield* fs.symlink("nested dir/child", `${root}/files/link`);
      yield* sandbox.writeFile("link/../sibling", "physical");
      expect(yield* fs.readFileString(`${root}/files/nested dir/sibling`)).toBe("physical");
      expect(yield* Effect.flip(sandbox.readFile("missing"))).toMatchObject({
        operation: "readFile",
        path: "missing",
        message: "cannot read missing",
      });
      expect(yield* Effect.flip(sandbox.writeFile(path + "/child", bytes))).toMatchObject({
        operation: "writeFile",
        path: path + "/child",
      });
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, RuntimeContext.phantom))),
  { tags: ["local"], timeout: 10000 },
);
