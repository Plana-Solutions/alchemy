import type { SessionEntry, SessionEvent } from "./Session.ts";

// Only events built here can be shared. Inspecting arbitrary harness events
// in the host could itself trigger getters or proxy traps.
const shared = new WeakSet<SessionEvent>();

/** Make a live transcript event for a harness to publish to all its followers. */
export function itemEvent(entry: SessionEntry): SessionEvent {
  const event = { type: "item" as const, ...entry };
  const { item } = event;
  if (item.type === "tool" && typeof item.output === "string" && item.output.length >= 64 * 1024) {
    // Freeze fresh plain data only. Keep the producer's field order on the wire.
    const copy = { ...item };
    if (
      Object.entries(event).every(
        ([key, value]) => key === "item" || typeof value === "number" || typeof value === "string",
      ) &&
      Object.values(copy).every((value) => typeof value === "string" || typeof value === "boolean")
    ) {
      event.item = Object.freeze(copy);
      shared.add(Object.freeze(event));
    }
  }
  return event;
}

/** One encoder per host instance. A slow follower can reuse the same event
 * until its last reader releases it, without keeping any transcript alive. */
export function sessionFrames(encode: (event: SessionEvent) => string) {
  const frames = new WeakMap<SessionEvent, { key: string; text: string }>();
  return (key: string, event: SessionEvent) => {
    if (
      !shared.has(event) ||
      event.type !== "item" ||
      "toJSON" in event ||
      "toJSON" in event.item
    ) {
      return encode(event);
    }
    const cached = frames.get(event);
    if (cached?.key === key) return cached.text;
    const text = encode(event);
    frames.set(event, { key, text });
    return text;
  };
}
