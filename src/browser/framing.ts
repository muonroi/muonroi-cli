import { endianness } from "node:os";

const little = endianness() === "LE";
const limit = 128 * 1024;

export function frame(value: unknown): Buffer {
  const data = Buffer.from(JSON.stringify(value));
  if (data.length > limit) throw new Error("Browser frame too large.");
  const prefix = Buffer.alloc(4);
  if (little) prefix.writeUInt32LE(data.length);
  else prefix.writeUInt32BE(data.length);
  return Buffer.concat([prefix, data]);
}

/** Both the browser stdio and local pipe use native-endian length-prefixed UTF-8. */
export function decoder(accept: (value: unknown) => void, fail: (error: unknown) => void) {
  let rest: Buffer = Buffer.alloc(0);
  let closed = false;
  return (chunk: Buffer) => {
    if (closed) return;
    try {
      rest = Buffer.concat([rest, chunk]);
      while (rest.length >= 4) {
        const n = little ? rest.readUInt32LE() : rest.readUInt32BE();
        if (n === 0 || n > limit) throw new Error("Invalid browser frame length.");
        if (rest.length < n + 4) return;
        const body = rest.subarray(4, n + 4);
        rest = rest.subarray(n + 4);
        accept(JSON.parse(body.toString("utf8")));
      }
    } catch (err) {
      closed = true;
      console.error("[browser] frame decode failed", err instanceof SyntaxError ? "Invalid JSON" : String(err));
      fail(err);
    }
  };
}
