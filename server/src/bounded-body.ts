// Reading a request body with no session in front of it (the hook endpoint, device-code login): never more than a
// route's limit is held in memory, whatever Content-Length says.
import type { Context } from "hono";
import type { AppEnv } from "./app.ts";

/** A body that couldn't be read whole within the limit. */
export const TOO_LARGE = Symbol("too large");

/** The request's body as text, reading no more than `limitBytes`; `TOO_LARGE` past it, whatever Content-Length says. */
export async function boundedBody(
  c: Context<AppEnv>,
  limitBytes: number,
): Promise<string | typeof TOO_LARGE> {
  const declared = Number(c.req.header("Content-Length"));
  if (Number.isFinite(declared) && declared > limitBytes) return TOO_LARGE;
  const stream = c.req.raw.body;
  if (stream === null) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limitBytes) {
      await reader.cancel();
      return TOO_LARGE;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
