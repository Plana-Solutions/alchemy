import { describe, expect, test } from "@alchemy.run/test";
import * as Schema from "effect/Schema";
import {
  makeParameterSnapshots,
  maxSnapshotChars,
} from "../../../nanocode/src/internal/parameterSnapshots.ts";

describe("Nanocode parameter snapshots", { tags: ["unit", "provider:nanocode"] }, () => {
  test("a large catalog evicts old snapshots even while their schemas stay live", () => {
    const cache = makeParameterSnapshots();
    const keys = Array.from({ length: 1200 }, (_, i) => Schema.Literal(i));
    const entry = { shape: "x".repeat(maxSnapshotChars - 2), json: "{}" };
    for (const key of keys.slice(0, 600)) cache.set(key, entry);
    expect(cache.get(keys[0])).toBe(entry);
    cache.set(keys[1], null);
    expect(cache.get(keys[1])).toBe(null);
    cache.delete(keys[1]);
    expect(cache.get(keys[1])).toBe(undefined);

    for (const key of keys.slice(600)) cache.set(key, entry);
    expect(cache.get(keys[0])).toBe(undefined);
    expect(cache.get(keys[599])).toBe(entry);
    expect(cache.get(keys[1199])).toBe(entry);
  });

  test("an oversized replacement keeps only a bypass marker until eviction", () => {
    const cache = makeParameterSnapshots();
    cache.set(Schema.String, { shape: "String", json: "{}" });
    cache.set(Schema.String, { shape: "x".repeat(maxSnapshotChars), json: "{}" });
    expect(cache.get(Schema.String)).toBe("bypass");
    const entry = { shape: "x".repeat(maxSnapshotChars - 2), json: "{}" };
    for (let i = 0; i < 1200; i++) cache.set(Schema.Literal(i), entry);
    expect(cache.get(Schema.String)).toBe(undefined);
  });
});
