/**
 * Prefer native `toBase64`/`fromBase64`. A global Buffer can encode the
 * byte view directly, avoiding the intermediate binary string for `btoa`.
 */
export const bytesToBase64 = (bytes: Uint8Array): string => {
  const encode = (bytes as Uint8Array & { toBase64?: () => string }).toBase64;
  if (typeof encode === "function") return encode.call(bytes);
  // Read the intrinsic bounds even if a subclass shadows the view properties.
  const length = Reflect.get(Uint8Array.prototype, "byteLength", bytes);
  // Detached and out-of-bounds views also report zero, but iteration rejects them.
  if (length === 0) Uint8Array.prototype.values.call(bytes);
  try {
    const Buffer = globalThis.Buffer;
    if (typeof Buffer?.from === "function") {
      const buffer = Reflect.get(Uint8Array.prototype, "buffer", bytes);
      const offset = Reflect.get(Uint8Array.prototype, "byteOffset", bytes);
      const view = Buffer.from(buffer, offset, length);
      // Some shims return a plain Uint8Array or ignore the requested range.
      const type = view.constructor as typeof Buffer;
      if (
        type.isBuffer?.(view) &&
        type.isEncoding?.("base64") &&
        view.buffer === buffer &&
        view.byteOffset === offset &&
        view.byteLength === length
      ) {
        const encoded = view.toString("base64");
        if (typeof encoded === "string" && encoded.length === Math.ceil(length / 3) * 4) {
          return encoded;
        }
      }
    }
  } catch {
    // Partial Buffer implementations can reject the ArrayBuffer overload.
  }
  if (typeof btoa !== "function") return encodePortable(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const encodePortable = (bytes: Uint8Array): string => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let result = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      result += alphabet[(value >>> bits) & 63];
    }
  }
  if (bits) result += alphabet[(value << (6 - bits)) & 63];
  return result.padEnd(Math.ceil(result.length / 4) * 4, "=");
};

export const base64ToBytes = (b64: string): Uint8Array => {
  const decode = (
    Uint8Array as Uint8ArrayConstructor & { fromBase64?: (value: string) => Uint8Array }
  ).fromBase64;
  if (typeof decode === "function") return decode.call(Uint8Array, b64);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
};
