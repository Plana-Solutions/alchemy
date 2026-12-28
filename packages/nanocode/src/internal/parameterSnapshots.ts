import type * as Schema from "effect/Schema";

export const maxSnapshotChars = 8 * 1024;

// Count writes because WeakMap collection isn't observable. Charge a minimum
// for every entry, including null markers for successful first bindings.
// Two generations hold at most 8,388,608 UTF-16 code units and 65,536 entries.
const generationBudget = 4 * 1024 * 1024;
type Entry = { readonly shape: string; readonly json: string } | "bypass" | null;
// A number replaces a pending marker with its last deferred request.
type StoredEntry = Entry | number;
const retryWindow = generationBudget / maxSnapshotChars;

export const makeParameterSnapshots = () => {
  let remaining = generationBudget;
  let admissionBudget = generationBudget;
  let deferred = 0;
  let recent = new WeakMap<Schema.Top, StoredEntry>();
  let previous = new WeakMap<Schema.Top, StoredEntry>();
  const remove = (schema: Schema.Top) => {
    recent.delete(schema);
    previous.delete(schema);
  };
  return {
    get(schema: Schema.Top): Entry | undefined {
      const entry = recent.get(schema);
      const cached = entry === undefined ? previous.get(schema) : entry;
      if (cached !== null && typeof cached !== "number") return cached;
      if (admissionBudget >= maxSnapshotChars) return null;
      // Retry a pending schema seen within one generation's worth of
      // maximum-size requests. Longer scans stay deferred.
      const request = ++deferred;
      if (cached !== null && request - cached <= retryWindow) return null;
      const generation = entry === undefined ? previous : recent;
      generation.set(schema, request);
      return "bypass";
    },
    set(schema: Schema.Top, entry: Entry) {
      let chars = entry && entry !== "bypass" ? entry.shape.length + entry.json.length : 0;
      if (chars > maxSnapshotChars) {
        entry = "bypass";
        chars = 0;
      }
      if (entry === "bypass") remove(schema);
      // Each fresh tool restores room for one maximum-size entry.
      admissionBudget =
        entry === null
          ? Math.min(generationBudget, admissionBudget + maxSnapshotChars)
          : Math.max(0, admissionBudget - chars);
      const cost = 128 + chars;
      // Retain the previous generation so crossing the budget mid-catalog
      // doesn't immediately discard its earlier entries.
      if (cost > remaining) {
        previous = recent;
        recent = new WeakMap();
        remaining = generationBudget;
      }
      remaining -= cost;
      recent.set(schema, entry);
    },
    delete: remove,
  };
};
