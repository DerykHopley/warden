// The Discord adapter (spec #845, stories 4, 5 and 6) against a stub server on 127.0.0.1: a fetch hands it every call
// Discord's guilds list would get, so each test counts the requests and reads their URLs and headers, and a timeout or
// a lost connection is a real one. No test reaches Discord.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { Fetch } from "./http-call.ts";
import { discordServers, DiscordUnavailable } from "./discord.ts";

const TOKEN = "discord-token-never-in-an-error";
const SERVER_ID = "1180000000000000001";

type Request = { url: URL; authorization: string | undefined };
type Handler = (request: Request, res: ServerResponse, req: IncomingMessage) => unknown;

const stubs: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(stubs.splice(0).map((stub) => stub.close()));
});

/**
 * A stub Discord on 127.0.0.1 answering each request with `handler`, and a fetch that sends Discord's address there.
 * `requests` holds each request it was sent, in order.
 */
async function stubDiscord(handler: Handler) {
  const requests: Request[] = [];
  const server = createServer((req, res) => {
    const request = {
      url: new URL(req.url ?? "/", "https://discord.com"),
      authorization: req.headers.authorization,
    };
    requests.push(request);
    handler(request, res, req);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  stubs.push({
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  const fetch: Fetch = (url, init) => {
    const at = new URL(url);
    if (at.origin !== "https://discord.com") throw new Error(`not Discord's address: ${url}`);
    return globalThis.fetch(`http://127.0.0.1:${port}${at.pathname}${at.search}`, init);
  };
  return { fetch, requests };
}

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

/** `count` servers, none of them SERVER_ID, with ids counting up from `from`. */
const servers = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: String(1000 + from + i),
    name: `Server ${from + i}`,
  }));

/** The adapter's rejection, checked to be a DiscordUnavailable that holds the token nowhere: message, stack, fields. */
async function unavailable(call: Promise<unknown>): Promise<DiscordUnavailable> {
  const error = await call.then(
    () => {
      throw new Error("it answered");
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DiscordUnavailable);
  expect(inspect(error, { showHidden: true, depth: Infinity })).not.toContain(TOKEN);
  expect(JSON.stringify(error)).not.toContain(TOKEN);
  return error as DiscordUnavailable;
}

describe("discordServers", () => {
  it("answers in_server from the second page, read after the first page's last id, with no third request (story 4)", async () => {
    const first = servers(0, 200);
    const { fetch, requests } = await stubDiscord(({ url }, res) => {
      if (url.searchParams.get("after") === null) return send(res, 200, first);
      send(res, 200, [
        ...servers(200, 5),
        { id: SERVER_ID, name: "Turing College" },
        ...servers(205, 194),
      ]);
    });
    await expect(discordServers({ fetch }).includes(TOKEN, SERVER_ID)).resolves.toBe("in_server");

    expect(requests).toHaveLength(2);
    for (const { url, authorization } of requests) {
      expect(url.pathname).toBe("/api/v10/users/@me/guilds");
      expect(url.searchParams.get("limit")).toBe("200");
      expect(authorization).toBe(`Bearer ${TOKEN}`);
    }
    expect(requests[0]!.url.searchParams.has("after")).toBe(false);
    expect(requests[1]!.url.searchParams.get("after")).toBe(first.at(-1)!.id);
  });

  it("answers not_in_server after a short page that doesn't hold the id (story 5)", async () => {
    const { fetch, requests } = await stubDiscord(({ url }, res) =>
      send(res, 200, url.searchParams.has("after") ? servers(200, 3) : servers(0, 200)),
    );
    await expect(discordServers({ fetch }).includes(TOKEN, SERVER_ID)).resolves.toBe(
      "not_in_server",
    );
    expect(requests).toHaveLength(2);
  });

  it("answers not_in_server for a person in no server at all", async () => {
    const { fetch } = await stubDiscord((_request, res) => send(res, 200, []));
    await expect(discordServers({ fetch }).includes(TOKEN, SERVER_ID)).resolves.toBe(
      "not_in_server",
    );
  });

  it.each([
    [401, { message: "401: Unauthorized", code: 0 }],
    [403, { message: "Missing Access", code: 50001 }],
  ])("answers token_refused for Discord's %i (story 6)", async (status, body) => {
    const { fetch } = await stubDiscord((_request, res) => send(res, status, body));
    await expect(discordServers({ fetch }).includes(TOKEN, SERVER_ID)).resolves.toBe(
      "token_refused",
    );
  });

  it("throws DiscordUnavailable for a timeout, naming the step (story 6)", async () => {
    const { fetch } = await stubDiscord(() => {
      // Never answers.
    });
    const error = await unavailable(
      discordServers({ fetch, timeoutMs: 50 }).includes(TOKEN, SERVER_ID),
    );
    expect(error).toMatchObject({ step: "Discord's server list, page 1", status: undefined });
    expect(error.message).toContain("timed out after 50 ms");
  });

  it("stops the page it's waiting on when the caller's signal fires, naming it stopped rather than timed out (#908)", async () => {
    const stop = new AbortController();
    let closed: Promise<void> | undefined;
    const { fetch } = await stubDiscord((_request, res) => {
      // Never answers: the caller stops it once it's asked.
      closed = new Promise((resolve) => res.on("close", () => resolve()));
      stop.abort();
    });
    const error = await unavailable(
      discordServers({ fetch, timeoutMs: 2_000 }).includes(TOKEN, SERVER_ID, stop.signal),
    );
    expect(error).toMatchObject({
      step: "Discord's server list, page 1",
      status: undefined,
      code: "stopped",
    });
    expect(error.message).toBe("Discord's server list, page 1 was stopped by its caller");
    // The call itself ended: Discord's side sees its connection closed.
    await closed;
  });

  it("reads no further page once the caller's signal fired (#908)", async () => {
    const stop = new AbortController();
    const { fetch: toStub, requests } = await stubDiscord((_request, res) =>
      send(res, 200, servers(0, 200)),
    );
    // A full first page, read whole, and the caller stops the check as it comes in.
    const fetch: Fetch = async (url, init) => {
      const page = new Response(await (await toStub(url, init)).text(), { status: 200 });
      stop.abort();
      return page;
    };
    const error = await unavailable(
      discordServers({ fetch }).includes(TOKEN, SERVER_ID, stop.signal),
    );
    expect(error).toMatchObject({ step: "Discord's server list, page 2", code: "stopped" });
    expect(requests).toHaveLength(1);
  });

  it("throws DiscordUnavailable for a lost connection (story 6)", async () => {
    const { fetch } = await stubDiscord((_request, _res, req) => req.socket.destroy());
    const error = await unavailable(
      discordServers({ fetch, timeoutMs: 1000 }).includes(TOKEN, SERVER_ID),
    );
    expect(error).toMatchObject({ step: "Discord's server list, page 1", status: undefined });
    expect(error.message).toContain("failed");
  });

  it.each([429, 503])(
    "throws DiscordUnavailable for Discord's %i, naming it (story 6)",
    async (status) => {
      const { fetch } = await stubDiscord((_request, res) =>
        send(res, status, { message: "You are being rate limited.", retry_after: 1 }),
      );
      const error = await unavailable(discordServers({ fetch }).includes(TOKEN, SERVER_ID));
      expect(error).toMatchObject({ step: "Discord's server list, page 1", status });
      expect(error.message).toContain(`HTTP ${status}`);
    },
  );

  it.each([
    ["a body that isn't a list", { guilds: [] }],
    ["a body that isn't JSON", "<html>"],
    ["an id that isn't a string", [{ id: 1180, name: "Turing College" }]],
    ["a server with no id", [{ name: "Turing College" }]],
    ["an id that isn't a snowflake", [{ id: "turing-college", name: "Turing College" }]],
  ])("throws DiscordUnavailable for %s (story 6)", async (_case, body) => {
    const { fetch } = await stubDiscord((_request, res) => {
      if (typeof body === "string") {
        res.writeHead(200, { "Content-Type": "text/html" });
        return res.end(body);
      }
      send(res, 200, body);
    });
    const error = await unavailable(discordServers({ fetch }).includes(TOKEN, SERVER_ID));
    expect(error).toMatchObject({ step: "Discord's server list, page 1", status: 200 });
  });

  it("throws DiscordUnavailable for a page that repeats its after, and asks for no further page (story 6)", async () => {
    const first = servers(0, 200);
    const { fetch, requests } = await stubDiscord(({ url }, res) => {
      const after = url.searchParams.get("after");
      // Its second page ends on the id it was asked after: paging on would loop.
      send(res, 200, after === null ? first : [...servers(200, 199), { id: after, name: "Again" }]);
    });
    const error = await unavailable(discordServers({ fetch }).includes(TOKEN, SERVER_ID));
    expect(error).toMatchObject({ step: "Discord's server list, page 2", status: 200 });
    expect(requests).toHaveLength(2);
  });

  it("throws DiscordUnavailable for a page that ends below its after, and asks for no further page", async () => {
    const first = servers(0, 200);
    const { fetch, requests } = await stubDiscord(({ url }, res) =>
      // Its second page ends one id below the first page's last: paging on would never end.
      send(res, 200, url.searchParams.has("after") ? servers(-1, 200) : first),
    );
    const error = await unavailable(discordServers({ fetch }).includes(TOKEN, SERVER_ID));
    expect(error).toMatchObject({ step: "Discord's server list, page 2", status: 200 });
    expect(requests).toHaveLength(2);
  });

  it("throws DiscordUnavailable rather than read a 26th page (story 6)", async () => {
    let next = 0;
    const { fetch, requests } = await stubDiscord((_request, res) => {
      send(res, 200, servers(next, 200));
      next += 200;
    });
    const error = await unavailable(discordServers({ fetch }).includes(TOKEN, SERVER_ID));
    expect(error.message).toContain("25 pages");
    expect(requests).toHaveLength(25);
  });

  it("throws DiscordUnavailable without the token for a token fetch won't send", async () => {
    const { fetch, requests } = await stubDiscord((_request, res) => send(res, 200, []));
    // fetch refuses a header value with a newline inside it, and its error quotes the value.
    const token = `${TOKEN}\nX-Other: 1`;
    const error = await discordServers({ fetch })
      .includes(token, SERVER_ID)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DiscordUnavailable);
    expect(inspect(error, { showHidden: true, depth: Infinity })).not.toContain(TOKEN);
    expect(requests).toHaveLength(0);
    // Nothing was sent, so no connection was lost: a failure with no code says only that.
    expect((error as DiscordUnavailable).message).toBe(
      "Discord's server list, page 1 failed (no code)",
    );
  });
});
