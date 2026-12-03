// Clerk's Backend API lookup of a pending session's current task (#939), over a fake `fetch`: the call it makes, and
// what it answers for each of Clerk's answers.
import { describe, expect, it } from "vitest";
import { clerkSessionTasks } from "./clerk-sessions.ts";
import type { Fetch } from "./http-call.ts";
import { ClerkSessionEnded } from "./team-creation.ts";

// Built at run time, so no secret-shaped literal sits in the repo.
const secretKey = ["sk", "test", "notARealKey"].join("_");

/** A fake fetch answering `status` with `body` (JSON unless it's a string), keeping each call. */
function answering(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fetch, calls };
}

/** Clerk's Session object, as `GET /v1/sessions/<id>` answers it, with `tasks`. */
const session = (tasks: unknown) => ({
  object: "session",
  id: "sess_1",
  user_id: "user_1",
  client_id: "client_1",
  status: "pending",
  tasks,
});

describe("clerkSessionTasks", () => {
  it("asks Clerk's Backend API for the session with the secret key and the SDK's API version", async () => {
    const { fetch, calls } = answering(200, session([{ key: "choose-organization" }]));

    await clerkSessionTasks({ secretKey, fetch }).currentTask("sess_1");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.clerk.com/v1/sessions/sess_1");
    expect(calls[0]!.init.method).toBe("GET");
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${secretKey}`);
    expect(headers.get("Clerk-API-Version")).toBe("2026-05-12");
  });

  it("escapes the session id in the path", async () => {
    const { fetch, calls } = answering(200, session(null));

    await clerkSessionTasks({ secretKey, fetch }).currentTask("sess_1/../users");

    expect(calls[0]!.url).toBe("https://api.clerk.com/v1/sessions/sess_1%2F..%2Fusers");
  });

  it("answers the first task's key, as clerk-js reads the current task", async () => {
    const { fetch } = answering(
      200,
      session([{ key: "setup-mfa" }, { key: "choose-organization" }]),
    );

    expect(await clerkSessionTasks({ secretKey, fetch }).currentTask("sess_1")).toBe("setup-mfa");
  });

  it.each([
    ["no tasks", session(null)],
    ["an empty task list", session([])],
    ["a task with no key", session([{}])],
    ["a task whose key isn't text", session([{ key: 7 }])],
    ["no tasks field", { object: "session", id: "sess_1" }],
    ["a body that isn't JSON", "not json"],
  ])("answers no task for %s", async (_name, body) => {
    const { fetch } = answering(200, body);

    expect(await clerkSessionTasks({ secretKey, fetch }).currentTask("sess_1")).toBeUndefined();
  });

  it("throws ClerkSessionEnded when Clerk holds no such session (its 404), so the route answers not signed in", async () => {
    const { fetch } = answering(404, { errors: [{ code: "resource_not_found" }] });

    await expect(
      clerkSessionTasks({ secretKey, fetch }).currentTask("sess_1"),
    ).rejects.toBeInstanceOf(ClerkSessionEnded);
  });

  it.each([[401], [429], [500]])(
    "throws ClerkRefusedLookup with Clerk's %i, so the route counts the try",
    async (status) => {
      const { fetch } = answering(status, { errors: [{ code: "x" }] });

      await expect(
        clerkSessionTasks({ secretKey, fetch }).currentTask("sess_1"),
      ).rejects.toMatchObject({ name: "ClerkRefusedLookup", status });
    },
  );

  it("stops the call when the caller's signal fires", async () => {
    let sent: AbortSignal | undefined;
    const fetch: Fetch = (_url, init) => {
      sent = init.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    };
    const stop = new AbortController();

    const call = clerkSessionTasks({ secretKey, fetch }).currentTask("sess_1", stop.signal);
    stop.abort();

    await expect(call).rejects.toThrow("stopped by its caller");
    expect(sent?.aborted).toBe(true);
  });

  it.each([[401], [429], [500]])(
    "throws on Clerk's %i, naming the status but never the secret key",
    async (status) => {
      const { fetch } = answering(status, { errors: [{ code: "x" }] });

      const thrown = await clerkSessionTasks({ secretKey, fetch })
        .currentTask("sess_1")
        .then(
          () => undefined,
          (error: unknown) => error,
        );

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain(String(status));
      expect((thrown as Error).message).not.toContain(secretKey);
    },
  );

  it("throws when the call itself fails", async () => {
    const fetch: Fetch = () => Promise.reject(new TypeError("fetch failed"));

    await expect(clerkSessionTasks({ secretKey, fetch }).currentTask("sess_1")).rejects.toThrow(
      "fetch failed",
    );
  });
});
