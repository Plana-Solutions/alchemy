import type * as Schema from "effect/Schema";

export const maxSnapshotChars = 8 * 1024;

// Count writes because WeakMap collection isn't observable. Charge a minimum
// for every entry, including null markers for successful first bindings.
// Two generations hold at most 8,388,608 UTF-16 code units and 65,536 entries.
const generationBudget = 4 * 1024 * 1024;
type Entry = { readonly shape: string; readonly json: string } | "bypass" | null;

export const makeParameterSnapshots = () => {
  let remaining = generationBudget;
  let recent = new WeakMap<Schema.Top, Entry>();
  let previous = new WeakMap<Schema.Top, Entry>();
  const remove = (schema: Schema.Top) => {
    recent.delete(schema);
    previous.delete(schema);
  };
  return {
    get(schema: Schema.Top) {
      const entry = recent.get(schema);
      return entry === undefined ? previous.get(schema) : entry;
    },
    set(schema: Schema.Top, entry: Entry) {
      let chars = entry && entry !== "bypass" ? entry.shape.length + entry.json.length : 0;
      if (chars > maxSnapshotChars) {
        entry = "bypass";
        chars = 0;
      }
      if (entry === "bypass") remove(schema);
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
