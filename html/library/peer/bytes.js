// Bytes of the protocols of peer connections, and what the engine does with them
// (dom_peer.h). All numbers in packets have their high byte first.
const peer = (...args) => host("peer", ...args);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const randomBytes = (count) => crypto.getRandomValues(new Uint8Array(count));

const shorts = (...values) =>
  Uint8Array.from(values.flatMap((value) => [(value >> 8) & 255, value & 255]));
const words = (...values) =>
  Uint8Array.from(
    values.flatMap((value) => [
      (value >>> 24) & 255,
      (value >>> 16) & 255,
      (value >>> 8) & 255,
      value & 255
    ])
  );
const short = (bytes, at) => (bytes[at] << 8) | bytes[at + 1];
const word = (bytes, at) =>
  ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>>
  0;

function join(...parts) {
  let size = 0;
  for (const { length } of parts) {
    size += length;
  }
  const result = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    result.set(part, at);
    at += part.length;
  }
  return result;
}

const same = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);
const hex = (bytes) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const randomWord = () => word(randomBytes(4), 0);

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const randomText = (count) =>
  Array.from(randomBytes(count), (byte) => LETTERS[byte & 63]).join("");

/** Which of the numbers that end in the 16 bits LOW is next to LAST. */
function unwrap(low, last) {
  if (last === undefined) {
    return low;
  }
  const near = last - (last % 65536) + low;
  return near - last > 32768 && near >= 65536
    ? near - 65536
    : last - near > 32768
      ? near + 65536
      : near;
}
