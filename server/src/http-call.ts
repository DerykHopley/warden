// One call to an outside service's JSON API, as the Scan Job starter and the GitHub client make it: one timeout covers
// the answer and its body, and the body is read whole before it's parsed, so a body lost mid-stream (a timeout, a
// connection reset) is told apart from one that isn't JSON. A call that throws names its step and what went wrong,
// never the request's headers or body, where the tokens and secrets are.

/** The part of `fetch` a client calls, so a test can hand it a fake. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** An answer: its status, whether it was 2xx, and its JSON body (undefined when it isn't JSON). */
export type Answer = { status: number; ok: boolean; body: unknown };

/** Whether `error` is the call's signal firing: its timeout, or an abort. */
export const timedOut = (error: unknown) =>
  error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

/**
 * Why a call threw, as a code safe to log: `stopped` for one its caller's signal stopped, `timeout` for a timeout, else
 * the first string `code` on the error or its causes (fetch puts a refused connection's ECONNREFUSED on its cause), else
 * undefined.
 */
export function failureCode(error: unknown): string | undefined {
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    if (at instanceof CallFailed && at.stopped) return "stopped";
    if (timedOut(at)) return "timeout";
    const code = (at as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

/**
 * A call, or its body's read, that threw: it timed out, or its connection was lost. `status` is the answer's when one
 * came before its body was lost, undefined when none came. `stopped` when the caller's signal stopped it, not its
 * timeout. Its cause is fetch's own error.
 */
export class CallFailed extends Error {
  override name = "CallFailed";
  readonly step: string;
  readonly status: number | undefined;
  readonly stopped: boolean;
  constructor(
    step: string,
    status: number | undefined,
    error: unknown,
    timeoutMs: number,
    stopped = false,
  ) {
    super(
      stopped
        ? `${step} was stopped by its caller`
        : timedOut(error)
          ? `${step} timed out after ${timeoutMs} ms`
          : `${step} failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
    this.step = step;
    this.status = status;
    this.stopped = stopped;
  }
}

/** A call whose body ran past the bytes its caller would read: the read stopped there. Names only its step. */
export class BodyTooLarge extends Error {
  override name = "BodyTooLarge";
  constructor(step: string, maxBytes: number) {
    super(`${step} answered more than ${maxBytes} bytes`);
  }
}

/** The body's text, read up to `maxBytes`; past that, the read is cancelled and it's undefined. */
async function textUpTo(response: Response, maxBytes: number): Promise<string | undefined> {
  if (response.body === null) return "";
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  // Leaving the loop early cancels the body, so the rest is never downloaded.
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) return undefined;
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Calls `url` as the named step and reads its JSON body, both within `timeoutMs`; throws CallFailed if either throws.
 * The caller's `signal`, when it fires first, stops the call and its body's read the same way, as a CallFailed that's
 * `stopped` (#908). With `maxBytes`, a body past it throws BodyTooLarge, its read stopped there.
 */
export async function callJson(
  fetch: Fetch,
  {
    step,
    url,
    init,
    timeoutMs,
    signal,
    maxBytes,
  }: {
    step: string;
    url: string;
    init: RequestInit;
    timeoutMs: number;
    signal?: AbortSignal;
    maxBytes?: number;
  },
): Promise<Answer> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const stopped = () => signal?.aborted === true && !timeout.aborted;
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
    });
  } catch (error) {
    throw new CallFailed(step, undefined, error, timeoutMs, stopped());
  }
  let text: string | undefined;
  try {
    text = maxBytes === undefined ? await response.text() : await textUpTo(response, maxBytes);
  } catch (error) {
    throw new CallFailed(step, response.status, error, timeoutMs, stopped());
  }
  if (text === undefined) throw new BodyTooLarge(step, maxBytes ?? 0);
  return { status: response.status, ok: response.ok, body: parseJson(text) };
}
