import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { patches } from "./ClientPatches.ts";
import { adaptContractsImportsInDir } from "./ContractsCompat.ts";

export class ClientPatchError extends Data.TaggedError("T3Code.ClientPatchError")<{
  readonly message: string;
}> {}

/** Apply the same checked edits to the client we ship and the source we test. */
export const patchClient = Effect.fn(function* (web: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.resolve(import.meta.dirname, "../..");
  for (const patch of patches) {
    for (const edit of patch.edits) {
      const file = path.join(web, "src", edit.file);
      const text = yield* fs.readFileString(file);
      const count = text.split(edit.find).length - 1;
      if (count !== 1) {
        return yield* new ClientPatchError({
          message: `${patch.id}: ${edit.file} has the anchor ${count} times:\n${edit.find}`,
        });
      }
      yield* fs.writeFileString(
        file,
        text.replace(edit.find, () => edit.replace),
      );
    }
  }
  yield* fs.copy(path.join(root, "upstream", "overlay"), web, { overwrite: true });
  yield* fs.copyFile(
    path.join(root, "src", "internal", "Protocol.ts"),
    path.join(web, "src", "alchemy", "protocol.ts"),
  );
  yield* adaptContractsImportsInDir(path.resolve(web, "../.."), path.join(web, "src", "alchemy"));
});
