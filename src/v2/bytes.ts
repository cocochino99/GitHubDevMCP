import { ToolError } from "./errors";

const encoder = new TextEncoder();
export const utf8 = { encode: (value: string) => new Uint8Array(encoder.encode(value)) };

export function textOf(bytes: Uint8Array): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!text.includes("\0")) return text;
  } catch {
    // Invalid UTF-8 is handled with the same binary-file error.
  }
  throw new ToolError("not_text", "This operation requires UTF-8 text without NUL bytes.");
}

/** Portable hex encoding: `Uint8Array#toHex` is absent on Node 22.x. */
export function hexOf(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index++) {
    out += bytes[index].toString(16).padStart(2, "0");
  }
  return out;
}

export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  try {
    if (typeof Uint8Array.fromBase64 === "function") {
      return Uint8Array.fromBase64(value, { lastChunkHandling: "strict" });
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) throw new Error("invalid base64");
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    throw new ToolError("invalid_base64", "Use padded standard base64.");
  }
}

export async function digest(algorithm: "SHA-1" | "SHA-256", bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return hexOf(new Uint8Array(await crypto.subtle.digest(algorithm, bytes)));
}

export function gitBlobSha(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const header = utf8.encode(`blob ${bytes.length}\0`);
  const data = new Uint8Array(header.length + bytes.length);
  data.set(header);
  data.set(bytes, header.length);
  return digest("SHA-1", data);
}
