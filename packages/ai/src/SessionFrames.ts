import type { SessionEntry, SessionEvent } from "./Session.ts";

// Only the two plain objects we create here are safe to inspect. A replacement
// item, or an arbitrary harness event, could be a Proxy.
const originals = new WeakMap<SessionEvent, WeakSet<object>>();

/** Publish a plain transcript entry to multiple live followers. */
export function itemEvent(entry: SessionEntry): SessionEvent {
  const event = { type: "item" as const, ...entry };
  const { item } = event;
  if (item.type === "tool" && typeof item.output === "string" && item.output.length >= 64 * 1024) {
    event.item = { ...item };
    originals.set(event, new WeakSet([event.item]));
  }
  return event;
}

// Snapshot only ordered keys and primitive values. Never run getters. Strings
// (including output) are referenced directly, without another encoded copy.
function snapshot(event: SessionEvent, original: WeakSet<object>) {
  const item = Object.getOwnPropertyDescriptor(event, "item");
  if (!item || !Object.hasOwn(item, "value") || !original.has(item.value)) return;
  if (!item.enumerable) return;
  const fields: unknown[] = [];
  for (const record of [event, item.value]) {
    if (Object.getPrototypeOf(record) !== Object.prototype || "toJSON" in record) return;
    for (const key of Object.keys(record)) {
      const field = Object.getOwnPropertyDescriptor(record, key)!;
      if (!Object.hasOwn(field, "value")) return;
      if (record === event && key === "item") {
        fields.push(key, null);
      } else {
        const value = field.value;
        if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
          return;
        fields.push(key, value);
      }
    }
    fields.push(null);
  }
  return fields;
}

// Keep room for several results delivered in one batch. A single-entry cache
// thrashes when each follower reads the same batch in turn.
const MAX_FRAME_CHARS = 2 * 1024 * 1024;

/** One encoder per host instance. */
export function sessionFrames(encode: (event: SessionEvent) => string) {
  let used = 0;
  let frames = new WeakMap<SessionEvent, { key: string; fields: unknown[]; text: string }>();
  return (key: string, event: SessionEvent) => {
    const original = originals.get(event);
    if (!original) return encode(event);
    const fields = snapshot(event, original);
    if (!fields) {
      frames.delete(event);
      return encode(event);
    }
    const cached = frames.get(event);
    if (
      cached?.key === key &&
      cached.fields.length === fields.length &&
      fields.every((value, i) => value === cached.fields[i])
    )
      return cached.text;
    const text = encode(event);
    // A subscriber may retain every event. Rotate the weak map instead of
    // retaining every encoding with it. Count writes conservatively, even if
    // the old event was collected, replaced or invalidated.
    if (used + text.length > MAX_FRAME_CHARS) {
      frames = new WeakMap();
      used = 0;
    }
    if (text.length <= MAX_FRAME_CHARS) {
      frames.set(event, { key, fields, text });
      used += text.length;
    }
    return text;
  };
}
